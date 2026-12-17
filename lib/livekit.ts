// Talks to the lab's LiveKit server (livekit.winlab.tw) with the app's API
// key: lists and ends rooms, mints the token a browser joins with, and
// checks the webhooks the server sends back. Reads its credentials from
// the environment, never touches the database; only actions and the
// webhook route call it.
import {
  AccessToken,
  AgentDispatchClient,
  DataPacket_Kind,
  EgressStatus,
  LiveKitAPI,
  TrackSource,
  WebhookReceiver,
  type WebhookEvent,
  EncodedFileOutput,
} from "livekit-server-sdk"

import type { AgendaItem } from "@/lib/agenda"
import { memberOf } from "@/lib/participants"
import { withNotice, type RecordingNotice } from "@/lib/recording-rules"

const url = () => process.env.LIVEKIT_URL!
const apiKey = () => process.env.LIVEKIT_API_KEY!
const apiSecret = () => process.env.LIVEKIT_API_SECRET!

// The server API is HTTP on the same host browsers reach over WebSocket.
const api = () =>
  new LiveKitAPI({
    host: url().replace(/^ws/, "http"),
    apiKey: apiKey(),
    secret: apiSecret(),
  })

/** What a room carries besides its name, set when it is created. */
export type RoomMetadata = {
  title: string
  /** The opener's display name, for the room list. */
  createdBy: string
  /** The opener's username; "" when the account has none. */
  opener: string
  /** The portal project group's slug the recording is filed under, as
   * portal spells it; "" for a personal meeting. */
  group: string
  /** The portal room-booking id the room was opened for, or "". */
  booking: string
  /** When the booking ends, UTC as 2006-01-02T150405, or "". The egress
   * uploader holds the booking's recordings until then and joins them. */
  until: string
  /** The scheduled meeting's agenda; [] for a room opened on the spot. */
  agenda: AgendaItem[]
}

/** What the recording is filed under: the group, else the opener. */
export const filedUnder = (metadata: RoomMetadata) =>
  metadata.group || metadata.opener

export type RoomSummary = {
  name: string
  title: string
  prefix: string
  createdBy: string
  createdAt: Date
  participants: { identity: string; name: string }[]
}

/** A member in the room: not egress, not an agent, and not the hidden
 * summary participant that sits in every room. */
const isMember = (p: { kind?: number; permission?: { hidden?: boolean } }) =>
  (p.kind === 0 || p.kind === undefined) && !p.permission?.hidden

/** The name Stanny's agent worker registers with (the stanny repo). */
export const STANNY_AGENT = "stanny"

const dispatches = () =>
  new AgentDispatchClient(url().replace(/^ws/, "http"), apiKey(), apiSecret())

// A job's status on the server: 0 waiting, 1 running, 2 done, 3 failed.
const JOB_WAITING = 0
const JOB_RUNNING = 1

/** Stanny dispatches to this room that are waiting for a worker or running. */
async function stannyDispatches(room: string) {
  const all = await dispatches()
    .listDispatch(room)
    .catch(() => [])
  return all.filter((d) => {
    if (d.agentName !== STANNY_AGENT || d.state?.deletedAt) return false
    const jobs = d.state?.jobs ?? []
    // A dispatch with no job yet is still waiting for a worker.
    return (
      jobs.length === 0 ||
      jobs.some((job) =>
        [JOB_WAITING, JOB_RUNNING].includes(Number(job.state?.status ?? 0))
      )
    )
  })
}

/** Every identity in a room, Stanny and the services included. */
export async function listParticipantIdentities(room: string) {
  const list = await api()
    .room.listParticipants(room)
    .catch(() => [])
  return list.map((p) => p.identity)
}

/** Whether Stanny is in the room or on its way. */
export async function stannyHere(room: string) {
  return (await stannyDispatches(room)).length > 0
}

/** Sends Stanny into a room as a listener who answers when named. Nothing
 * secret goes along: in a meeting it only reads. Returns false when it is
 * already there. */
export async function inviteStanny(room: string, invitedBy: string) {
  if (await stannyHere(room)) return false
  await dispatches().createDispatch(room, STANNY_AGENT, {
    metadata: JSON.stringify({ mode: "meeting", room, invited_by: invitedBy }),
  })
  return true
}

/** Takes Stanny out of a room: ends its dispatch and removes it. */
export async function dismissStanny(room: string) {
  const client = dispatches()
  for (const dispatch of await stannyDispatches(room))
    await client.deleteDispatch(dispatch.id, room).catch(() => null)
  const rooms = api().room
  // An agent participant (kind 4) in a meeting room is Stanny: the summary
  // service and egress are other kinds.
  for (const p of await rooms.listParticipants(room).catch(() => []))
    if (p.kind === 4)
      await rooms.removeParticipant(room, p.identity).catch(() => null)
}

/** A room's metadata as meet wrote it, with defaults for missing fields. */
export function parseMetadata(raw: string): RoomMetadata {
  try {
    const data = JSON.parse(raw) as Partial<RoomMetadata>
    return {
      title: String(data.title ?? ""),
      createdBy: String(data.createdBy ?? ""),
      opener: String(data.opener ?? ""),
      group: String(data.group ?? ""),
      booking: String(data.booking ?? ""),
      until: String(data.until ?? ""),
      agenda: Array.isArray(data.agenda) ? data.agenda : [],
    }
  } catch {
    return {
      title: "",
      createdBy: "",
      opener: "",
      group: "",
      booking: "",
      until: "",
      agenda: [],
    }
  }
}

/** Every open room with who is in it, newest first. */
export async function listRooms(): Promise<RoomSummary[]> {
  const lk = api()
  const rooms = (await lk.room.listRooms()).filter(
    (room) => !isOtherServiceRoom(room.name)
  )
  const summaries = await Promise.all(
    rooms.map(async (room) => {
      const participants = await lk.room.listParticipants(room.name)
      const metadata = parseMetadata(room.metadata)
      return {
        name: room.name,
        title: metadata.title || room.name,
        prefix: filedUnder(metadata),
        createdBy: metadata.createdBy,
        createdAt: new Date(Number(room.creationTime) * 1000),
        participants: participants
          .filter(isMember)
          .map((p) => ({ identity: p.identity, name: p.name || p.identity })),
      }
    })
  )
  return summaries.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

// A room records itself from the moment a member is in it (the webhook
// starts the egress) until it closes: the egress service composes
// the grid into an MP4. The file lands on the egress machine, whose
// uploader moves it to Nextcloud and hands the fields in the name to the
// lab's GitLab helper (see README, Recording):
// meet~<room>~{time}~<group>~<opener>~<booking>~<until>~<title>.mp4. "~"
// separates because no id contains it; {time} is UTC as 2006-01-02T150405,
// filled in by egress. An id that does not fit the pattern is filed as ""
// rather than stopping the room from opening.
const idPattern = /^[A-Za-z0-9._-]{1,64}$/
const safeId = (id: string) => (idPattern.test(id) ? id : "")
const safeTitle = (title: string) =>
  title
    .replace(/[\\/:*?"<>|~\x00-\x1f\x7f]+/g, " ")
    // winlab-helper refuses ".." anywhere in a recording's file name.
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim()

export function recordingPath(name: string, metadata: RoomMetadata) {
  const fields = [
    "meet",
    safeId(name),
    "{time}",
    safeId(metadata.group),
    safeId(metadata.opener),
    safeId(metadata.booking),
    safeId(metadata.until),
    safeTitle(metadata.title) || name,
  ]
  return `/out/recordings/${fields.join("~")}.mp4`
}

/** Formats a time the way egress stamps {time}: UTC, 2006-01-02T150405. */
export const stamp = (date: Date) =>
  date.toISOString().replace(/:/g, "").slice(0, 17)

/** The Date a stamp names, or null for "". */
export function unstamp(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(value)
  return match
    ? new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`)
    : null
}

/** Opens a room that stays up to 10 minutes while empty. */
export async function createRoom(name: string, metadata: RoomMetadata) {
  await api().room.createRoom({
    name,
    metadata: JSON.stringify(metadata),
    emptyTimeout: 10 * 60,
    departureTimeout: 60,
    maxParticipants: 50,
  })
}

/** Members in a room now (not egress, not agents). */
export async function memberCount(name: string) {
  const participants = await api().room.listParticipants(name)
  return participants.filter(isMember).length
}

/** How many members are in a room, and whether one is sharing a screen. */
export async function roomActivity(name: string) {
  const members = (await api().room.listParticipants(name)).filter(isMember)
  return {
    members: members.length,
    sharing: members.some((p) =>
      p.tracks.some((t) => t.source === TrackSource.SCREEN_SHARE && !t.muted)
    ),
  }
}

/** Every open room on the server, other services' included. */
export async function listOpenRooms() {
  const rooms = await api().room.listRooms()
  return rooms.map(({ name, metadata }) => ({ name, metadata }))
}

/** Tells the people in a room about its recording, or takes that back. The
 * rest of the metadata stays as it is now. */
export async function setNotice(name: string, notice: RecordingNotice | null) {
  const room = await getRoom(name)
  if (!room) return
  const metadata = withNotice(room.metadata, notice)
  if (metadata !== room.metadata)
    await api().room.updateRoomMetadata(name, metadata)
}

/** A portal chat call (portal /chat): `call_<id>`. The "_" keeps it outside
 * meet's own room names, so no meet link or action can reach it. */
export const isCallRoom = (name: string) => name.startsWith("call_")

/** A room another service opened on the same LiveKit server: a private
 * Stanny call (portal /stanny), a portal chat call, or a load test
 * (`test-`). Meet never lists, counts or joins it, and never records it by
 * itself: a chat call is recorded and summarised only when portal asks. */
export const isOtherServiceRoom = (name: string) =>
  name.startsWith("stanny-") || name.startsWith("test-") || isCallRoom(name)

/** How many recordings run at once: each egress machine records one room. */
export const RECORDERS = Number(process.env.MEET_MAX_ROOMS ?? 2)

const record = (name: string, metadata: RoomMetadata) =>
  api().egress.startRoomCompositeEgress(
    name,
    new EncodedFileOutput({ filepath: recordingPath(name, metadata) }),
    { layout: "grid" }
  )

/** Writing out a file takes seconds. LiveKit may miss the update that ends
 * a recording and list it as ending for good: past this it holds nothing. */
const SAVING_MS = 2 * 60 * 1000

const ending = (e: { status: EgressStatus }) =>
  e.status === EgressStatus.EGRESS_ENDING

/** Every recording that holds a recorder, meet's and the calls'. */
async function recordersInUse() {
  const list = await api().egress.listEgress({ active: true })
  return list.filter(
    (e) =>
      !ending(e) || Date.now() - Number(e.updatedAt / BigInt(1e6)) < SAVING_MS
  )
}

/** The recordings that are running, and since when (ms). LiveKit may miss the
 * update that says one became active and list it as starting for good, so
 * every one that is not ending counts. */
export async function runningRecordings() {
  const list = await api().egress.listEgress({ active: true })
  return list
    .filter((e) => !ending(e))
    .map((e) => ({
      id: e.egressId,
      room: e.roomName,
      startedAt: Number((e.startedAt || e.updatedAt) / BigInt(1e6)),
    }))
}

/** Ends a recording; what it recorded is kept and uploaded as usual. */
export async function stopRecording(egress: string) {
  await api().egress.stopEgress(egress)
}

/** Meetings waiting for a recorder in this process, so a second webhook
 * does not start a second recording meanwhile. Across processes,
 * startRecordingOnce in lib/recording-watch.ts holds a lock around this. */
const waiting = new Set<string>()

/** Starts the room's recording unless one is already running. Every meeting
 * is recorded: when a chat call holds the last recorder, the call's
 * recording ends (its file is kept) and the meeting takes the machine. */
export async function startRecording(name: string, rawMetadata: string) {
  if (waiting.has(name)) return false
  waiting.add(name)
  try {
    const { egress } = api()
    let active = await recordersInUse()
    // One that is ending is a recording that is over.
    if (active.some((e) => e.roomName === name && !ending(e))) return false
    const call = active.find((e) => isCallRoom(e.roomName))
    if (call && active.length >= RECORDERS) {
      await egress.stopEgress(call.egressId).catch(() => null)
      // The machine is free once the call's file is written.
      for (let i = 0; i < 60 && active.length >= RECORDERS; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        active = await recordersInUse()
      }
    }
    await record(name, parseMetadata(rawMetadata))
    return true
  } finally {
    waiting.delete(name)
  }
}

/** Records a portal chat call, only while a recorder is left over from the
 * open meetings. The file name carries no group, opener or booking, so the
 * recording belongs to nobody on meet: portal shows it to the channel. */
export async function startCallRecording(
  name: string,
  title: string
): Promise<{ egress: string } | "busy"> {
  const active = await recordersInUse()
  const running = active.find((e) => e.roomName === name && !ending(e))
  if (running) return { egress: running.egressId }
  const calls = active.filter((e) => isCallRoom(e.roomName)).length
  if ((await openRoomCount()) + calls >= RECORDERS) return "busy"
  const info = await record(name, parseMetadata(JSON.stringify({ title })))
  return { egress: info.egressId }
}

export async function getRoom(name: string) {
  const [room] = await api().room.listRooms([name])
  return room ?? null
}

/** How many meet rooms are open now, with or without anyone in them.
 * Other services' rooms are never recorded, so they take no place. */
export async function openRoomCount() {
  const rooms = await api().room.listRooms()
  return rooms.filter((room) => !isOtherServiceRoom(room.name)).length
}

/** How many meetings are being recorded right now. */
export async function activeRecordings() {
  const list = await recordersInUse()
  return list.filter((e) => !isOtherServiceRoom(e.roomName)).length
}

/** Disconnects everyone and closes the room. */
export async function deleteRoom(name: string) {
  await api().room.deleteRoom(name)
}

/** What the host may do to someone else in the room. */
export const MODERATIONS = [
  "mute_mic",
  "stop_camera",
  "lower_hand",
  "remove",
] as const
export type Moderation = (typeof MODERATIONS)[number]

/** Data topic that tells the member what the host did to them. */
export const MODERATION_TOPIC = "meet.moderation"

/**
 * The host's action on one member, done with the server API because a
 * member's own token cannot touch anyone else. Only real members can be
 * targeted, never the hidden summary participant or egress. The member is
 * told on a data topic, except when removed (their client sees why).
 */
export async function moderate(
  room: string,
  identity: string,
  action: Moderation
) {
  const client = api().room
  const target = await client.getParticipant(room, identity).catch(() => null)
  if (!target || !isMember(target)) throw new Error("房間裡沒有這位成員")
  if (action === "remove") {
    // Removing a member takes every device they are in on.
    const member = memberOf(identity)
    const devices = (await client.listParticipants(room)).filter(
      (p) => isMember(p) && memberOf(p.identity) === member
    )
    // A device that left on its own meanwhile is no reason to stop.
    await Promise.all(
      devices.map((d) =>
        client.removeParticipant(room, d.identity).catch(() => null)
      )
    )
    return
  }
  if (action === "lower_hand") {
    await client.updateParticipant(room, identity, {
      attributes: { "meet.hand": "" },
    })
  } else {
    const source =
      action === "mute_mic" ? TrackSource.MICROPHONE : TrackSource.CAMERA
    for (const track of target.tracks)
      if (track.source === source && !track.muted)
        await client.mutePublishedTrack(room, identity, track.sid, true)
  }
  await client.sendData(
    room,
    new TextEncoder().encode(action),
    DataPacket_Kind.RELIABLE,
    { destinationIdentities: [identity], topic: MODERATION_TOPIC }
  )
}

/** The token one member joins one room with: good for an hour, lets them
 * publish, subscribe and send data, nothing more. */
export async function joinToken(input: {
  room: string
  identity: string
  name: string
  /** A guest may not rename itself (to pass as a member) or set attributes. */
  guest?: boolean
  /** Seconds the token may be used to join; an hour when left out. */
  ttlSeconds?: number
}) {
  const token = new AccessToken(apiKey(), apiSecret(), {
    identity: input.identity,
    name: input.name,
    ttl: input.ttlSeconds ?? "1h",
  })
  token.addGrant({
    room: input.room,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    // Raising a hand is an attribute the member sets on itself.
    canUpdateOwnMetadata: !input.guest,
  })
  return { serverUrl: url(), token: await token.toJwt() }
}

/** Checks a webhook's signature and returns the event, or throws. */
export async function receiveWebhook(
  body: string,
  authorization: string
): Promise<WebhookEvent> {
  return new WebhookReceiver(apiKey(), apiSecret()).receive(body, authorization)
}
