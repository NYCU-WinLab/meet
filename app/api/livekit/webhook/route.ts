import { announceChange } from "@/lib/actions/changes"
import { recordEvent } from "@/lib/actions/events"
import {
  isCallRoom,
  isOtherServiceRoom,
  memberCount,
  receiveWebhook,
} from "@/lib/livekit"
import { emitErrorLog } from "@/lib/otel"
import { forwardCallEvent } from "@/lib/portal"
import { startRecordingOnce } from "@/lib/recording-watch"

// The LiveKit server posts here when a room opens or closes and when
// someone joins or leaves, and when a recording starts or ends, signed with
// the app's API key. Each event is kept for the dashboard; open pages then
// refresh their room list.
export const runtime = "nodejs"

const announced = new Set([
  "room_started",
  "room_finished",
  "participant_joined",
  "participant_left",
])

export async function POST(request: Request) {
  const authorization = request.headers.get("authorization")
  if (!authorization) return new Response(null, { status: 401 })
  let event
  const body = await request.text()
  try {
    event = await receiveWebhook(body, authorization)
  } catch {
    return new Response(null, { status: 401 })
  }
  const roomName = event.room?.name ?? event.egressInfo?.roomName ?? ""
  // Another service's room is not a meeting: not counted on the dashboard,
  // never recorded. A portal chat call goes on to portal as LiveKit sent
  // it, still signed, so portal checks it itself (the call card). Portal
  // answers 502 for a few seconds on every deploy: pass the failure on, and
  // LiveKit sends the event again (4 more times, waiting longer each time).
  if (isOtherServiceRoom(roomName)) {
    if (isCallRoom(roomName))
      try {
        await forwardCallEvent(body, authorization)
      } catch (error) {
        emitErrorLog(error, { room: roomName, step: "forward call event" })
        return new Response(null, { status: 502 })
      }
    return new Response(null, { status: 204 })
  }
  await recordEvent(event).catch(() => {})
  // The recording starts with the first member (one person recording alone
  // is a meeting too; the hidden summary bot is not) and runs until the
  // room closes or lib/recording-watch.ts finds the meeting over.
  if (
    event.event === "participant_joined" &&
    event.room &&
    !event.participant?.kind
  ) {
    const room = event.room
    // Not awaited: it may wait a minute for a chat call to give up its
    // recorder, longer than LiveKit waits for an answer.
    void (async () => {
      if ((await memberCount(room.name)) >= 1)
        await startRecordingOnce(room.name, room.metadata)
    })().catch((error) =>
      emitErrorLog(error, { room: room.name, step: "start recording" })
    )
  }
  if (announced.has(event.event))
    await announceChange(`livekit:${event.event}`).catch(() => {})
  return new Response(null, { status: 204 })
}
