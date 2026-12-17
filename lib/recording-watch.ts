// Stops recordings that outlive their meeting. Every 30 s it looks at each
// running recording and its room and asks lib/recording-rules.ts what to do.
// instrumentation.ts starts it with the server; the summary service says
// when someone last spoke (report_activity).
//
// Its memory is in Postgres (lib/actions/recording-facts.ts), not in the
// process: during a deploy two web slots run together, a report or a press
// may reach either, and only one of them looks at the rooms at a time.
import { factsStore, type FactsStore } from "@/lib/actions/recording-facts"
import {
  isCallRoom,
  isOtherServiceRoom,
  listOpenRooms,
  roomActivity,
  runningRecordings,
  setNotice,
  startRecording,
  stopRecording,
} from "@/lib/livekit"
import { emitErrorLog, traced } from "@/lib/otel"
import { judge, limitsFrom, noticeIn } from "@/lib/recording-rules"

const EVERY_MS = 30_000
/** A report older than this says nothing: the summary service is down or
 * cannot hear the room, and then silence is not known. */
const REPORT_FRESH_MS = 3 * 60_000

// instrumentation.ts and the routes are bundled apart, so a plain module
// variable would be two different ones.
type Watch = {
  store: FactsStore
  timer?: ReturnType<typeof setInterval>
}
const shared = globalThis as typeof globalThis & { meetRecordingWatch?: Watch }
const watch: Watch = (shared.meetRecordingWatch ??= { store: factsStore })
// A dev server reloads this module into a process that may hold an older
// shape.
watch.store ??= factsStore

/** The tests keep the facts in memory, as CI has no database. */
export function setFactsStore(store: FactsStore) {
  watch.store = store
}

/** The summary service heard someone speak in the room at heardAt. */
export async function noteActivity(room: string, heardAt: number) {
  await watch.store.heard(room, heardAt, Date.now())
}

/** Starts the room's recording unless one is running or another process
 * is starting it. Every start goes through here. */
export function startRecordingOnce(room: string, metadata: string) {
  return watch.store.startAlone(room, () => startRecording(room, metadata))
}

/** Someone in the room wants the recording to go on: its quiet time starts
 * again, or a new recording starts when it has stopped. The press is kept
 * first. Without the database the start still goes ahead; no look can stop
 * anything then either. */
export async function keepRecording(room: string, metadata: string) {
  await watch.store
    .kept(room, Date.now())
    .catch((error) => emitErrorLog(error, { room, step: "keep recording" }))
  const started = await startRecordingOnce(room, metadata)
  if (noticeIn(metadata)) await setNotice(room, null)
  return { started }
}

/** One look at every room, unless another process is looking: false then.
 * Exported for the tests. */
export function look(now = Date.now()) {
  return watch.store.alone(() => checkRecordings(now))
}

/** One look at every room; look() makes sure no other process is at it. */
async function checkRecordings(now: number) {
  const { store } = watch
  const limits = limitsFrom(process.env)
  const [rooms, recordings] = await Promise.all([
    listOpenRooms(),
    runningRecordings(),
  ])
  const open = new Map(rooms.map((room) => [room.name, room]))
  await store.keepOnly([...open.keys()])

  for (const recording of recordings) {
    const room = open.get(recording.room)
    // Its room has closed: LiveKit is ending it already.
    if (!room) continue
    await check(recording, room.metadata).catch((error) =>
      emitErrorLog(error, { room: recording.room, step: "check recording" })
    )
  }

  // A meeting that went quiet (lunch, reading) and goes on is recorded again.
  const recorded = new Set(recordings.map((recording) => recording.room))
  for (const room of rooms) {
    const notice = noticeIn(room.metadata)
    if (recorded.has(room.name) || isOtherServiceRoom(room.name)) continue
    if (notice?.state !== "stopped" || notice.reason !== "quiet") continue
    await resume(room.name, room.metadata, notice.at).catch((error) =>
      emitErrorLog(error, { room: room.name, step: "resume recording" })
    )
  }

  async function check(
    recording: { id: string; room: string; startedAt: number },
    metadata: string
  ) {
    const facts = await store.observe(
      recording.room,
      await roomActivity(recording.room),
      now
    )
    // A chat call's page is portal's and shows no warning, so a quiet call
    // is left alone.
    const call = isCallRoom(recording.room)
    const known =
      !call &&
      facts.reportedAt !== null &&
      now - facts.reportedAt < REPORT_FRESH_MS
    const notice = noticeIn(metadata)
    const verdict = judge(
      {
        now,
        startedAt: recording.startedAt,
        emptySince: facts.emptySince,
        // Nothing was known before the room was tracked, so quiet time
        // never counts from earlier.
        activeAt: known
          ? Math.max(
              facts.trackedSince,
              facts.heardAt ?? 0,
              facts.sharedAt ?? 0,
              facts.keptAt ?? 0
            )
          : null,
        warning: notice?.state === "warning" ? notice : null,
      },
      limits
    )
    if (verdict.do === "stop") {
      const { reason, minutes } = verdict
      await traced(
        "stop recording",
        {
          room: recording.room,
          egress: recording.id,
          reason,
          "recording.minutes": Math.round((now - recording.startedAt) / 60_000),
        },
        () => stopRecording(recording.id)
      )
      if (!call)
        await setNotice(recording.room, {
          state: "stopped",
          reason,
          at: now,
          minutes,
        })
    } else if (verdict.do === "warn" && !call)
      await setNotice(recording.room, verdict.notice)
    // A recording that runs has no stopped notice: it was started again.
    else if (verdict.do === "clear" || notice?.state === "stopped")
      await setNotice(recording.room, null)
  }

  async function resume(name: string, metadata: string, stoppedAt: number) {
    const seen = await roomActivity(name)
    const { heardAt } = await store.observe(name, seen, now)
    if (seen.members === 0 || (!seen.sharing && (heardAt ?? 0) <= stoppedAt))
      return
    if (await startRecordingOnce(name, metadata)) await setNotice(name, null)
  }
}

/** Starts looking, once per process. */
export function watchRecordings() {
  if (watch.timer) return
  let busy = false
  watch.timer = setInterval(() => {
    if (busy) return
    busy = true
    void look()
      .catch((error) => emitErrorLog(error, { step: "watch recordings" }))
      .finally(() => {
        busy = false
      })
  }, EVERY_MS)
}
