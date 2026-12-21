import { createHash, randomUUID } from "node:crypto"

import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"

// Copying recordings into the opener's lab cloud (portal issue 721), run
// against a real, migrated Postgres named by CLOUD_TEST_DATABASE_URL (CI
// has one) and skipped without one. Keycloak, portal, its file service and
// Nextcloud are stand-ins on one local port.
const url = process.env.CLOUD_TEST_DATABASE_URL
if (url) process.env.DATABASE_URL = url

const jwt = (claims: object) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`

const video = Buffer.alloc(300_000, 7)
const sha = createHash("sha256").update(video).digest("hex")
const filedAt = new Date(Date.now() - 3600_000)

type Call = { name: string; input: Record<string, unknown> }
let calls: Call[] = []
let space = 10e9
let shareStatus = 200
let refresh: "ok" | "revoked" = "ok"
let served = video
const uploads = new Map<
  string,
  { size: number; bytes: Buffer; closing?: boolean }
>()

let server: ReturnType<typeof Bun.serve>
beforeAll(() => {
  if (!url) return
  // Another test file in the same run may have left Date.now on its own
  // clock; these compare it with Postgres' now().
  Date.now = () => new Date().getTime()
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const at = new URL(request.url)
      const path = decodeURIComponent(at.pathname)
      if (path.endsWith("/token"))
        return refresh === "revoked"
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({
              access_token: jwt({ sub: "kc-a" }),
              refresh_token: jwt({ typ: "Offline" }),
              scope: "openid portal-cloud offline_access",
            })
      if (path.startsWith("/remote.php/dav/")) {
        const name = path.split("/").pop()!
        if (request.method === "PROPFIND") {
          const file = (n: string, bytes: number, when: Date) =>
            `<d:response><d:href>${path}${encodeURIComponent(n)}</d:href><d:propstat><d:prop><d:getcontentlength>${bytes}</d:getcontentlength><d:getlastmodified>${when.toUTCString()}</d:getlastmodified><d:resourcetype/></d:prop></d:propstat></d:response>`
          const stem = path.split("/").filter(Boolean).pop()!
          return new Response(
            `<d:multistatus>${file(`${stem}.srt`, 10, new Date(filedAt.getTime() + 60_000))}${file(`${stem}.mp4`, served.length, new Date(filedAt.getTime() + 120_000))}</d:multistatus>`,
            { status: 207 }
          )
        }
        if (!name.endsWith(".mp4")) return new Response(null, { status: 404 })
        const range = request.headers.get("range")
        const from = range ? Number(range.match(/bytes=(\d+)-/)![1]) : 0
        return new Response(served.subarray(from), {
          status: range ? 206 : 200,
        })
      }
      if (path.startsWith("/api/actions/")) {
        const name = path.split("/").pop()!
        const input = (await request.json()) as Record<string, unknown>
        calls.push({ name, input })
        switch (name) {
          case "get_my_cloud_usage":
            return Response.json({
              stored: 0,
              limit: 50e9,
              available: space,
              max_file: 10e9,
            })
          case "list_files":
            return Response.json({ entries: [] })
          case "create_folder":
            return Response.json({ id: "folder-1" })
          case "start_file_upload": {
            const id = randomUUID()
            uploads.set(id, {
              size: Number(input.size),
              bytes: Buffer.alloc(0),
            })
            return Response.json({
              upload_id: id,
              url: `${at.origin}/uploads`,
              ticket: "ticket",
            })
          }
          case "renew_file_upload":
            return Response.json({
              url: `${at.origin}/uploads`,
              ticket: "ticket",
            })
          case "get_file_upload": {
            const up = uploads.get(String(input.upload_id))
            if (!up) return Response.json({ state: "gone" })
            // Like the portal, it says open once more after the last byte
            // while it checks the file.
            if (up.bytes.length < up.size || !up.closing) {
              if (up.bytes.length >= up.size) up.closing = true
              return Response.json({ state: "open", size: up.size })
            }
            return Response.json({
              state: "done",
              file: {
                id: `file-${input.upload_id}`,
                name: "x.mp4",
                size: up.size,
                sha256: createHash("sha256").update(up.bytes).digest("hex"),
              },
            })
          }
          case "share_recording_to_chat":
            if (shareStatus !== 200)
              return Response.json(
                { error: "不在這個頻道" },
                { status: shareStatus }
              )
            if (input.group === "other")
              return Response.json({ error: "不在這個頻道" }, { status: 400 })
            return Response.json({ channel_id: "c", message_id: "m" })
        }
        return Response.json({ error: "no" }, { status: 404 })
      }
      if (path.startsWith("/uploads")) {
        const id = path.split("/uploads/")[1]
        const up = id ? uploads.get(id) : undefined
        if (request.method === "POST")
          return new Response(null, { status: 201 })
        if (!up) return new Response(null, { status: 404 })
        if (request.method === "HEAD")
          return new Response(null, {
            headers: { "upload-offset": String(up.bytes.length) },
          })
        const body = Buffer.from(await request.arrayBuffer())
        up.bytes = Buffer.concat([up.bytes, body])
        return new Response(null, {
          status: 204,
          headers: { "upload-offset": String(up.bytes.length) },
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  Object.assign(process.env, {
    KEYCLOAK_ISSUER: `${base}/realms/winlab`,
    PORTAL_URL: base,
    CLOUD_CLIENT_ID: "meet",
    CLOUD_CLIENT_SECRET: "secret",
    BETTER_AUTH_URL: "https://meet.test",
    BETTER_AUTH_SECRET: "test-secret-for-sealing-0123456789",
    NC_URL: base,
    NC_USER: "u",
    NC_PASS: "p",
    NC_DIR: "meet",
  })
})

const TAG = `t${Date.now().toString(36)}`
const alice = randomUUID()

async function setup() {
  const { db } = await import("@/lib/db")
  const schema = await import("@/lib/db/schema")
  const { seal } = await import("@/lib/seal")
  return { db, schema, seal }
}

beforeEach(async () => {
  if (!url) return
  calls = []
  space = 10e9
  shareStatus = 200
  refresh = "ok"
  served = video
  const { db, schema, seal } = await setup()
  const { eq } = await import("drizzle-orm")
  await db
    .insert(schema.user)
    .values({
      id: alice,
      name: "Alice",
      email: `alice@${TAG}.test`,
      emailVerified: true,
      username: `${TAG}-alice`,
    })
    .onConflictDoNothing()
  await db.delete(schema.cloudToken).where(eq(schema.cloudToken.userId, alice))
  await db.insert(schema.cloudToken).values({
    userId: alice,
    sub: "kc-a",
    refreshToken: seal(jwt({ typ: "Offline" })),
  })
})

afterAll(async () => {
  if (!url) return
  server.stop(true)
  const { db, schema } = await setup()
  const { eq, like } = await import("drizzle-orm")
  await db.delete(schema.recording).where(like(schema.recording.id, `${TAG}%`))
  await db
    .delete(schema.livekitEvent)
    .where(like(schema.livekitEvent.room, `${TAG}%`))
  await db.delete(schema.user).where(eq(schema.user.id, alice))
})

/** A recording filed as the egress uploader would, from a room LiveKit said
 * alice opened for group (unless started says otherwise). */
async function filed(
  n: string,
  group: string,
  started: { opener: string; group: string } | null = {
    opener: `${TAG}-alice`,
    group,
  },
  room = `${TAG}-room-${n}`
) {
  const { db, schema } = await setup()
  const { runAction } = await import("@/lib/actions/define")
  const { fileRecording } = await import("@/lib/actions/recordings")
  const id = `${TAG}-${n}`
  const startedAt = new Date(filedAt.getTime() - 1800_000)
  if (started)
    await db.insert(schema.livekitEvent).values({
      event: "room_started",
      at: new Date(startedAt.getTime() - 60_000),
      room,
      ...started,
    })
  await runAction(
    fileRecording,
    { userId: "", via: "service", service: "egress" },
    {
      id,
      room,
      title: "週會",
      group,
      opener: `${TAG}-alice`,
      folder: `2026-12/${id}`,
      stem: id,
      startedAt: startedAt.toISOString(),
      endedAt: filedAt.toISOString(),
      bytes: video.length,
    }
  )
  return id
}

async function copyOf(id: string) {
  const { db, schema } = await setup()
  const { eq } = await import("drizzle-orm")
  const [row] = await db
    .select()
    .from(schema.recordingCopy)
    .where(eq(schema.recordingCopy.recordingId, id))
  return row
}

/** One pass of the copier, a second ahead: next_at defaults to Postgres'
 * now() in microseconds, so in the millisecond a recording is filed
 * Date.now() is still before it and the copy would not be due yet. */
async function run() {
  const { copyDue } = await import("@/lib/actions/cloud")
  expect(await copyDue(Date.now() + 1000)).toBe(true)
}

const named = (name: string) => calls.filter((c) => c.name === name)

test.skipIf(!url)(
  "a recording goes whole into the opener's cloud and to the project",
  async () => {
    const id = await filed("ok", "proj")
    await run()
    const copy = await copyOf(id)
    expect(copy.state).toBe("done")
    const [card] = named("share_recording_to_chat")
    expect(card.input).toMatchObject({ group: "proj", title: "週會" })
    expect(String(card.input.client_ref)).toMatch(/^meet:[0-9a-f]{40}$/)
    const up = uploads.get(copy.uploadId!)!
    expect(createHash("sha256").update(up.bytes).digest("hex")).toBe(sha)
    expect(named("start_file_upload")[0].input).toMatchObject({
      folder_id: "folder-1",
      size: video.length,
    })
    // Done is done.
    calls = []
    await run()
    expect(calls.length).toBe(0)
  }
)

test.skipIf(!url)(
  "the opener's dm when they are not in that project's channel",
  async () => {
    const id = await filed("other", "other")
    await run()
    expect((await copyOf(id)).state).toBe("done")
    const cards = named("share_recording_to_chat")
    expect(cards.map((c) => c.input.group)).toEqual(["other", undefined])
  }
)

test.skipIf(!url)("not enough space: a note, no upload", async () => {
  space = 1000
  const id = await filed("full", "")
  await run()
  const copy = await copyOf(id)
  expect(copy).toMatchObject({ state: "not_kept", reason: "no_space" })
  expect(named("start_file_upload").length).toBe(0)
  expect(named("share_recording_to_chat")[0].input).toMatchObject({
    reason: "no_space",
  })
  expect(named("share_recording_to_chat")[0].input.id).toBeUndefined()
})

test.skipIf(!url)(
  "the uploader alone cannot say whose it is or which project hears",
  async () => {
    const none = await filed("none", "proj", null)
    const elsewhere = await filed("else", "proj", {
      opener: "mallory",
      group: "proj",
    })
    await run()
    for (const id of [none, elsewhere])
      expect(await copyOf(id)).toMatchObject({
        state: "not_kept",
        reason: "unconfirmed",
      })
    expect(calls.length).toBe(0)
    // The uploader names a group LiveKit did not: LiveKit's group is told.
    const swapped = await filed("swap", "secret", {
      opener: `${TAG}-alice`,
      group: "proj",
    })
    await run()
    expect((await copyOf(swapped)).state).toBe("done")
    expect(named("share_recording_to_chat")[0].input.group).toBe("proj")
  }
)

test.skipIf(!url)("a chat call's recording is not copied", async () => {
  const id = await filed("call", "", null, `call_${TAG}`)
  expect(await copyOf(id)).toBeUndefined()
})

test.skipIf(!url)(
  "a cloud file that differs is not told, and is tried again",
  async () => {
    const id = await filed("diff", "")
    // Nextcloud's copy changes between the upload and the check.
    const original = served
    const changed = Buffer.from(video)
    changed[5] = 1
    let reads = 0
    const fetchBefore = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const target = String(input instanceof Request ? input.url : input)
      if (target.includes("/remote.php/") && target.endsWith(".mp4"))
        served = ++reads > 1 ? changed : original
      return fetchBefore(input, init)
    }) as typeof fetch
    try {
      await run()
    } finally {
      globalThis.fetch = fetchBefore
    }
    const copy = await copyOf(id)
    expect(copy.state).toBe("uploading")
    expect(copy.attempts).toBe(1)
    expect(copy.error).toContain("differs")
    expect(named("share_recording_to_chat").length).toBe(0)
  }
)

test.skipIf(!url)(
  "a permission meet lacks is tried again, not taken for a gone link",
  async () => {
    shareStatus = 403
    const id = await filed("perm", "")
    await run()
    const copy = await copyOf(id)
    expect(copy.state).toBe("uploading")
    expect(copy.fileId).toBeTruthy()
    expect(copy.attempts).toBe(1)
    // Fixed: the next try tells, without uploading again.
    shareStatus = 200
    calls = []
    const { db, schema } = await setup()
    const { eq } = await import("drizzle-orm")
    await db
      .update(schema.recordingCopy)
      .set({ nextAt: new Date(0) })
      .where(eq(schema.recordingCopy.recordingId, id))
    await run()
    expect((await copyOf(id)).state).toBe("done")
    expect(named("start_file_upload").length).toBe(0)
  }
)

test.skipIf(!url)(
  "an upload cut off goes on from where it stopped",
  async () => {
    const id = await filed("resume", "")
    const { db, schema } = await setup()
    const { eq } = await import("drizzle-orm")
    const upload = randomUUID()
    uploads.set(upload, { size: video.length, bytes: video.subarray(0, 1000) })
    await db
      .update(schema.recordingCopy)
      .set({ state: "uploading", uploadId: upload })
      .where(eq(schema.recordingCopy.recordingId, id))
    await run()
    expect((await copyOf(id)).state).toBe("done")
    expect(named("start_file_upload").length).toBe(0)
    expect(uploads.get(upload)!.bytes.equals(video)).toBe(true)
  }
)

test.skipIf(!url)("a revoked consent unlinks the member", async () => {
  refresh = "revoked"
  const id = await filed("revoked", "")
  await run()
  expect(await copyOf(id)).toMatchObject({
    state: "not_kept",
    reason: "no_link",
  })
  const { db, schema } = await setup()
  const { eq } = await import("drizzle-orm")
  const left = await db
    .select()
    .from(schema.cloudToken)
    .where(eq(schema.cloudToken.userId, alice))
  expect(left.length).toBe(0)
  expect(calls.length).toBe(0)
})

// ---- linking: Keycloak always answers as kc-a here ----

/** What link_cloud leaves for alice when she has no link yet and her meet
 * account belongs to the Keycloak account sub (null: to none). */
async function linkAs(sub: string | null) {
  const { db, schema } = await setup()
  const { eq } = await import("drizzle-orm")
  const { runAction } = await import("@/lib/actions/define")
  const { linkCloud } = await import("@/lib/actions/cloud")
  await db.delete(schema.cloudToken).where(eq(schema.cloudToken.userId, alice))
  await db.delete(schema.account).where(eq(schema.account.userId, alice))
  if (sub)
    await db.insert(schema.account).values({
      userId: alice,
      providerId: "keycloak",
      accountId: sub,
      updatedAt: new Date(),
    })
  const error = await runAction(
    linkCloud,
    { userId: alice, via: "web" },
    { code: "code", verifier: "v".repeat(43) }
  ).then(
    () => null,
    (e: unknown) => e
  )
  const rows = await db
    .select()
    .from(schema.cloudToken)
    .where(eq(schema.cloudToken.userId, alice))
  return { error, rows }
}

test.skipIf(!url)("the member's own Keycloak account is linked", async () => {
  const { error, rows } = await linkAs("kc-a")
  expect(error).toBeNull()
  expect(rows.map((r) => r.sub)).toEqual(["kc-a"])
})

test.skipIf(!url)(
  "another member's Keycloak account is refused and nothing is kept",
  async () => {
    const { RefusalError } = await import("@/lib/otel")
    for (const sub of ["kc-b", null]) {
      const { error, rows } = await linkAs(sub)
      expect(rows).toEqual([])
      expect(error).toBeInstanceOf(RefusalError)
    }
  }
)
