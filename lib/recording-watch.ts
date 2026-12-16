// Stops recordings that outlive their meeting. Every 30 s it looks at each
// running recording and its room and asks lib/recording-rules.ts what to do.
// instrumentation.ts starts it with the server; the summary service says
// when someone last spoke (report_activity).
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

type Watched = {
  /** When the summary service last reported, and the last speech it heard. */
  reportedAt: number
  heardAt: number
  /** The last time a member was sharing a screen. */
  sharedAt: number
  /** When someone pressed "keep recording". */
  keptAt: number
  emptySince: number | null
}

// instrumentation.ts and the routes are bundled apart, so a plain module
// variable would be two different maps.
type Watch = {
  rooms: Map<string, Watched>
  timer?: ReturnType<typeof setInterval>
}
const shared = globalThis as typeof globalThis & { meetRecordingWatch?: Watch }
const watch: Watch = (shared.meetRecordingWatch ??= { rooms: new Map() })

function watched(room: string): Watched {
  let state = watch.rooms.get(room)
  if (!state) {
    state = {
      reportedAt: 0,
      heardAt: 0,
      sharedAt: 0,
      keptAt: 0,
      emptySince: null,
    }
    watch.rooms.set(room, state)
  }
  return state
}

/** The summary service heard someone speak in the room at heardAt. */
export function noteActivity(room: string, heardAt: number) {
  const state = watched(room)
  const now = Date.now()
  state.reportedAt = now
  state.heardAt = Math.max(state.heardAt, Math.min(heardAt, now))
}

/** Someone in the room wants the recording to go on: its quiet time starts
 * again, or a new recording starts when it has stopped. */
export async function keepRecording(room: string, metadata: string) {
  watched(room).keptAt = Date.now()
  const started = await startRecording(room, metadata)
  if (noticeIn(metadata)) await setNotice(room, null)
  return { started }
}

/** One look at every room. Exported for the tests. */
export async function checkRecordings(now = Date.now()) {
  const limits = limitsFrom(process.env)
  const [rooms, recordings] = await Promise.all([
    listOpenRooms(),
    runningRecordings(),
  ])
  const open = new Map(rooms.map((room) => [room.name, room]))
  for (const name of watch.rooms.keys())
    if (!open.has(name)) watch.rooms.delete(name)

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
    const state = watched(recording.room)
    const { members, sharing } = await roomActivity(recording.room)
    state.emptySince = members > 0 ? null : (state.emptySince ?? now)
    if (sharing) state.sharedAt = now
    // A chat call's page is portal's and shows no warning, so a quiet call
    // is left alone.
    const call = isCallRoom(recording.room)
    const known = !call && now - state.reportedAt < REPORT_FRESH_MS
    const notice = noticeIn(metadata)
    const verdict = judge(
      {
        now,
        startedAt: recording.startedAt,
        emptySince: state.emptySince,
        activeAt: known
          ? Math.max(state.heardAt, state.sharedAt, state.keptAt)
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
    const state = watched(name)
    const { members, sharing } = await roomActivity(name)
    if (members === 0 || (!sharing && state.heardAt <= stoppedAt)) return
    if (sharing) state.sharedAt = now
    if (await startRecording(name, metadata)) await setNotice(name, null)
  }
}

/** Starts looking, once per process. */
export function watchRecordings() {
  if (watch.timer) return
  let busy = false
  watch.timer = setInterval(() => {
    if (busy) return
    busy = true
    void checkRecordings()
      .catch((error) => emitErrorLog(error, { step: "watch recordings" }))
      .finally(() => {
        busy = false
      })
  }, EVERY_MS)
}
