import { createHash } from "node:crypto"

import { and, desc, eq, lte, sql } from "drizzle-orm"
import { z } from "zod"

import { type Actor, defineAction } from "@/lib/actions/define"
import { whileLocked } from "@/lib/actions/recording-facts"
import {
  canLinkCloud,
  CloudRefused,
  cloudUsage,
  exchangeCode,
  idleGuard,
  type NotKept,
  recordingsFolder,
  refreshToken,
  renewUpload,
  revokeToken,
  sendBytes,
  startUpload,
  tellOpener,
  TokenRevoked,
  uploadState,
} from "@/lib/cloud"
import { db } from "@/lib/db"
import {
  account,
  cloudToken,
  livekitEvent,
  recording,
  recordingCopy,
  user,
} from "@/lib/db/schema"
import { isOtherServiceRoom } from "@/lib/livekit"
import { folderFiles, nextcloudConfigured, openFile } from "@/lib/nextcloud"
import { emitErrorLog, RefusalError } from "@/lib/otel"
import {
  backoff,
  BYTES_PER_HOUR,
  cloudName,
  settled,
} from "@/lib/recording-copy"
import { seal, unseal } from "@/lib/seal"

// Each finished recording goes into its opener's own lab cloud, as the
// opener (portal issue 721): it counts on their space, is kept until they
// delete it, and a card tells the project's channel (shared with the
// project to read) or the opener alone. The Nextcloud copy stays, so
// nothing is lost when the cloud is full or the link is gone; the opener is
// told before the meeting (get_cloud_status) and after (a note and a mail).

// ---- the member's link ----

async function linkOf(userId: string) {
  const [row] = await db
    .select()
    .from(cloudToken)
    .where(eq(cloudToken.userId, userId))
  return row ?? null
}

/** A fresh access token from the member's offline token. Keycloak may hand
 * back a new offline token, which replaces the old one. Gone or refused:
 * the link is removed and null comes back. */
async function accessFor(userId: string): Promise<string | null> {
  const row = await linkOf(userId)
  if (!row) return null
  let refresh: string
  try {
    refresh = unseal(row.refreshToken)
  } catch {
    await unlink(userId)
    return null
  }
  let fresh
  try {
    fresh = await refreshToken(refresh)
  } catch (error) {
    if (!(error instanceof TokenRevoked)) throw error
    await unlink(userId)
    return null
  }
  if (fresh.sub !== row.sub) {
    await unlink(userId)
    return null
  }
  if (fresh.refreshToken !== refresh)
    await db
      .update(cloudToken)
      .set({ refreshToken: seal(fresh.refreshToken), updatedAt: new Date() })
      .where(eq(cloudToken.userId, userId))
  return fresh.accessToken
}

async function unlink(userId: string) {
  statusCache.delete(userId)
  await db.delete(cloudToken).where(eq(cloudToken.userId, userId))
}

// The room list asks on every live refresh: the answer is kept a minute.
const statusCache = new Map<string, { at: number; value: CloudStatus }>()
const STATUS_MS = 60_000

function member(actor: Actor) {
  if (!actor.userId || actor.service) throw new RefusalError("只給成員用")
  return actor.userId
}

export const linkCloud = defineAction({
  name: "link_cloud",
  title: "連結雲端",
  description:
    "Keeps the member's consent from the lab cloud's sign-in page (a code and its PKCE verifier) so their recordings are saved to their own cloud. Called by /cloud/callback.",
  kind: "mutation",
  mcpExcludedBecause:
    "it takes a one-time code from the member's own browser sign-in",
  input: z.object({
    code: z.string().min(1).max(4000),
    verifier: z.string().min(43).max(128),
  }),
  async run(actor, { code, verifier }) {
    const userId = member(actor)
    let token
    try {
      token = await exchangeCode(code, verifier)
    } catch (error) {
      if (error instanceof TokenRevoked) throw new RefusalError(error.message)
      throw error
    }
    // The browser may be signed in to Keycloak as someone else than to
    // meet (a shared one): only the member's own account is linked. The
    // refused token is dropped, not revoked, for the reason below.
    const [own] = await db
      .select({ id: account.id })
      .from(account)
      .where(
        and(
          eq(account.userId, userId),
          eq(account.providerId, "keycloak"),
          eq(account.accountId, token.sub)
        )
      )
    if (!own)
      throw new RefusalError(
        "沒有連結：這個瀏覽器登入的是另一個實驗室帳號。請先登出，用自己的帳號登入後再連結"
      )
    // Only the offline token is kept; the access token is made again for
    // each copy, so a revoked consent stops the next one. A link made again
    // replaces the old token without revoking it: Keycloak may end every
    // offline session of meet for the member at once, the new one too.
    statusCache.delete(userId)
    const row = {
      userId,
      sub: token.sub,
      refreshToken: seal(token.refreshToken),
      updatedAt: new Date(),
    }
    await db
      .insert(cloudToken)
      .values(row)
      .onConflictDoUpdate({ target: cloudToken.userId, set: row })
    return { linked: true }
  },
})

export const unlinkCloud = defineAction({
  name: "unlink_cloud",
  title: "取消連結雲端",
  description:
    "Stops saving the member's recordings to their lab cloud and ends meet's offline access at Keycloak. Recordings stay in the lab's recording folder as before.",
  kind: "mutation",
  input: z.object({}),
  async run(actor) {
    const userId = member(actor)
    const row = await linkOf(userId)
    await unlink(userId)
    if (row)
      await Promise.resolve()
        .then(() => revokeToken(unseal(row.refreshToken)))
        .catch(() => null)
    return { linked: false }
  },
})

export type CloudStatus =
  | { linked: false; available: boolean }
  | {
      linked: true
      /** Bytes one more recording may take now; null when the cloud did not
       * answer. */
      space: number | null
      /** About how many hours of recording fit. */
      hours: number | null
      maxFile: number | null
    }

export const getCloudStatus = defineAction({
  name: "get_cloud_status",
  title: "雲端空間",
  description:
    "Whether the member's recordings go to their own lab cloud: linked or not (available false when meet has no cloud set up), and when linked the space left, about how many hours of recording fit (0.8 GB an hour) and the largest single file. A recording that does not fit stays in the lab's recording folder and the member is told.",
  kind: "query",
  input: z.object({}),
  async run(actor): Promise<CloudStatus> {
    const userId = member(actor)
    if (!canLinkCloud()) return { linked: false, available: false }
    const kept = statusCache.get(userId)
    if (kept && Date.now() - kept.at < STATUS_MS) return kept.value
    const unknown: CloudStatus = {
      linked: true,
      space: null,
      hours: null,
      maxFile: null,
    }
    // A slow Keycloak or portal does not hold the page.
    const value = await Promise.race([
      statusOf(userId),
      new Promise<CloudStatus>((done) => setTimeout(() => done(unknown), 4000)),
    ])
    statusCache.set(userId, { at: Date.now(), value })
    if (statusCache.size > 500) statusCache.clear()
    return value
  },
})

async function statusOf(userId: string): Promise<CloudStatus> {
  if (!(await linkOf(userId))) return { linked: false, available: true }
  let access
  try {
    access = await accessFor(userId)
  } catch (error) {
    emitErrorLog(error, { step: "cloud status" })
    return { linked: true, space: null, hours: null, maxFile: null }
  }
  if (!access) return { linked: false, available: true }
  try {
    const usage = await cloudUsage(access)
    return {
      linked: true,
      space: usage.available,
      hours: usage.available / BYTES_PER_HOUR,
      maxFile: usage.max_file,
    }
  } catch (error) {
    if (error instanceof TokenRevoked) {
      await unlink(userId)
      return { linked: false, available: true }
    }
    emitErrorLog(error, { step: "cloud status" })
    return { linked: true, space: null, hours: null, maxFile: null }
  }
}

// ---- copying ----

export const COPY = 0x6d636c64 // one copier at a time

type Copy = typeof recordingCopy.$inferSelect
type Rec = typeof recording.$inferSelect

async function setCopy(id: string, values: Partial<Copy>) {
  await db
    .update(recordingCopy)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(recordingCopy.recordingId, id))
}

async function sha256Of(path: string) {
  const abort = new AbortController()
  const response = await openFile(path, null, abort.signal)
  if (!response?.body) throw new Error("Nextcloud file went away")
  const hash = createHash("sha256")
  const reader = idleGuard(response.body, 120_000, abort).getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    hash.update(value)
  }
  return hash.digest("hex")
}

/** One recording, as far as it goes now. Throws to be tried again later. */
/** The portal closes an upload a moment after its last byte (it checks the
 * file first), so right after sending it may still say open: ask again for
 * up to a minute before calling it a failure. */
async function finished(access: string, uploadId: string) {
  for (let i = 0; ; i++) {
    const state = await uploadState(access, uploadId)
    if (state.state !== "open" || i >= FINISH_TRIES) return state
    await new Promise((done) => setTimeout(done, FINISH_EVERY_MS))
  }
}
const FINISH_TRIES = 30
const FINISH_EVERY_MS = 2000

async function copyOne(rec: Rec, copy: Copy, now: number) {
  const done = (values: Partial<Copy>) =>
    setCopy(rec.id, { ...values, error: null, nextAt: new Date(now) })
  const later = (minutes: number) =>
    setCopy(rec.id, { nextAt: new Date(now + minutes * 60_000) })
  const files = await folderFiles(rec.folder)
  const mp4 = settled(files, rec.stem, rec.filedAt, now)
  if (!mp4) return later(10)
  // Whose it is and which project hears of it come from LiveKit's signed
  // room_started, and the uploader must agree.
  const [started] = await db
    .select({ opener: livekitEvent.opener, group: livekitEvent.group })
    .from(livekitEvent)
    .where(
      and(
        eq(livekitEvent.room, rec.room),
        eq(livekitEvent.event, "room_started"),
        lte(livekitEvent.at, rec.startedAt)
      )
    )
    .orderBy(desc(livekitEvent.at))
    .limit(1)
  if (!started?.opener || started.opener !== rec.opener) {
    emitErrorLog(new Error("recording opener not confirmed by LiveKit"), {
      recording: rec.id,
      step: "copy to cloud",
    })
    return done({ state: "not_kept", reason: "unconfirmed" })
  }
  const group = started.group ?? ""
  const [owner] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.username, started.opener))
  // No member to ask: it stays where the lab's recordings have always been.
  if (!owner) return done({ state: "not_kept", reason: "no_link" })
  const access = await accessFor(owner.id)
  if (!access) return done({ state: "not_kept", reason: "no_link" })
  // portal takes a printable ASCII ref; the id may hold a room's name.
  const ref = `meet:${createHash("sha256").update(rec.id).digest("hex").slice(0, 40)}`
  const tell = (input: Parameters<typeof tellOpener>[1]) =>
    tellOpener(access, input)
  const notKept = async (reason: NotKept) => {
    await tell({ reason, title: rec.title, client_ref: `${ref}:${reason}` })
    await done({ state: "not_kept", reason, uploadId: null })
  }

  let uploadId = copy.uploadId
  let fileId = copy.fileId
  if (!fileId) {
    let state = uploadId ? await uploadState(access, uploadId) : null
    if (state?.state === "gone") state = null
    if (!state) {
      const usage = await cloudUsage(access)
      if (mp4.bytes > usage.max_file) return notKept("too_large")
      if (mp4.bytes > usage.available) return notKept("no_space")
      const folder = await recordingsFolder(access)
      let started
      try {
        started = await startUpload(access, {
          folder_id: folder,
          name: cloudName(rec.title, rec.startedAt),
          size: mp4.bytes,
        })
      } catch (error) {
        // The space was taken between the two calls.
        if (error instanceof CloudRefused && /空間/.test(error.message))
          return notKept("no_space")
        throw error
      }
      uploadId = started.upload_id
      await setCopy(rec.id, { state: "uploading", uploadId })
      state = { state: "open", size: mp4.bytes }
    }
    if (state.state === "open") {
      if (state.size !== mp4.bytes) {
        // The mp4 changed after all: start over with the new one.
        await setCopy(rec.id, { uploadId: null })
        throw new Error("recording changed while uploading")
      }
      const ticket = await renewUpload(access, uploadId!)
      const path = `${rec.folder}/${mp4.name}`
      let offset = 0
      for (let round = 0; round < 1000 && offset < mp4.bytes; round++)
        offset = await sendBytes(
          ticket,
          uploadId!,
          mp4.bytes,
          async (at, signal) => {
            const response = await openFile(path, `bytes=${at}-`, signal)
            if (!response?.body) throw new Error("Nextcloud file went away")
            if (at > 0 && response.status !== 206)
              throw new Error("Nextcloud ignored the range")
            return response.body
          }
        )
      state = await finished(access, uploadId!)
    }
    if (state.state !== "done") throw new Error(`upload ${state.state}`)
    // Checked against Nextcloud's copy, read again, before anyone is told.
    if (
      state.file.size !== mp4.bytes ||
      state.file.sha256 !== (await sha256Of(`${rec.folder}/${mp4.name}`))
    )
      throw new Error("cloud file differs from the recording")
    fileId = state.file.id
    await setCopy(rec.id, { fileId })
  }
  try {
    await tell({
      id: fileId,
      ...(group ? { group } : {}),
      title: rec.title,
      client_ref: ref,
    })
  } catch (error) {
    // Not (or no longer) in that project's channel: the opener alone.
    if (!(error instanceof CloudRefused) || !group) throw error
    await tell({ id: fileId, title: rec.title, client_ref: ref })
  }
  await done({ state: "done" })
}

/** Copies what is due, one recording at a time, unless another process is
 * at it. Exported for the tests. */
export async function copyDue(now = Date.now()) {
  if (!canLinkCloud() || !nextcloudConfigured()) return false
  const held = await whileLocked(COPY, null, async () => {
    const due = await db
      .select({ copy: recordingCopy, rec: recording })
      .from(recordingCopy)
      .innerJoin(recording, eq(recording.id, recordingCopy.recordingId))
      .where(
        and(
          sql`${recordingCopy.state} in ('waiting', 'uploading')`,
          lte(recordingCopy.nextAt, new Date(now))
        )
      )
      .orderBy(recordingCopy.nextAt)
      .limit(20)
    for (const { copy, rec } of due)
      try {
        await copyOne(rec, copy, now)
      } catch (error) {
        const attempts = copy.attempts + 1
        if (error instanceof TokenRevoked) {
          await setCopy(rec.id, {
            state: "not_kept",
            reason: "no_link",
            attempts,
          })
          continue
        }
        emitErrorLog(error, { recording: rec.id, step: "copy to cloud" })
        await setCopy(rec.id, {
          attempts,
          error: String((error as Error).message ?? error).slice(0, 300),
          nextAt: new Date(Date.now() + backoff(attempts)),
        })
      }
  })
  return held.locked
}

type Copier = { timer?: ReturnType<typeof setInterval>; busy?: boolean }
const shared = globalThis as typeof globalThis & { meetCloudCopier?: Copier }
const copier: Copier = (shared.meetCloudCopier ??= {})

/** Started by instrumentation.ts: a look every minute. */
export function watchCopies() {
  if (copier.timer) return
  copier.timer = setInterval(() => {
    if (copier.busy) return
    copier.busy = true
    copyDue()
      .catch((error) => emitErrorLog(error, { step: "copy to cloud" }))
      .finally(() => {
        copier.busy = false
      })
  }, 60_000)
}

/** A new recording waits for its copy; filing it again changes nothing. */
export async function queueCopy(recordingId: string, room: string) {
  // A portal chat call's recording is the call's, not a member's.
  if (isOtherServiceRoom(room)) return
  await db
    .insert(recordingCopy)
    .values({ recordingId })
    .onConflictDoNothing({ target: recordingCopy.recordingId })
}

export const retryRecordingCopy = defineAction({
  name: "retry_recording_copy",
  title: "再存一次到雲端",
  description:
    "The opener of a recording that was not saved to their lab cloud (no space, too large, not linked) tries again, after making room or linking the cloud. Opener only.",
  kind: "mutation",
  input: z.object({ id: z.string().min(1).max(200) }),
  async run(actor, { id }) {
    const userId = member(actor)
    const [row] = await db
      .select({ opener: recording.opener, state: recordingCopy.state })
      .from(recording)
      .innerJoin(recordingCopy, eq(recordingCopy.recordingId, recording.id))
      .innerJoin(user, eq(user.username, recording.opener))
      .where(and(eq(recording.id, id), eq(user.id, userId)))
    if (!row) throw new RefusalError("只有發起人能再存一次")
    if (row.state !== "not_kept") return { state: row.state }
    await setCopy(id, {
      state: "waiting",
      reason: null,
      attempts: 0,
      nextAt: new Date(),
    })
    return { state: "waiting" }
  },
})

/** The copy's state for the recording page, or null when there is none
 * (recorded before the cloud, or the cloud is not set up). */
export async function copyStateOf(id: string) {
  const [row] = await db
    .select({ state: recordingCopy.state, reason: recordingCopy.reason })
    .from(recordingCopy)
    .where(eq(recordingCopy.recordingId, id))
  return row ?? null
}
