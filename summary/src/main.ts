// A running summary for every meeting. A hidden participant joins each room,
// cuts every microphone and every screen share's audio into short chunks, has the lab's transcribe service
// turn each chunk into text, and every so often asks a small model to rewrite
// one summary state (a few lists that depend on the kind of meeting) with
// the lines said since. The state goes to everyone in the room on the
// meet.summary text stream. Audio is never written anywhere.
import {
  AudioStream,
  ParticipantKind,
  Room,
  RoomEvent,
  TrackKind,
  TrackSource,
} from "@livekit/rtc-node"
import type {
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
} from "@livekit/rtc-node"
import { AccessToken, RoomServiceClient } from "livekit-server-sdk"

import {
  answer,
  finalize,
  initial,
  kindOf,
  resumed,
  shown,
  summarize,
  type AgendaState,
  type Summary,
} from "./summarize.js"
import { CHAT_TOPIC, keptAnswer, sendReply } from "./chat.js"
import { RoomMics } from "./room-mic.js"
import { transcribeChunk } from "./transcribe.js"
import { keepSummary, keptSummary } from "./usage.js"

const url = need("LIVEKIT_URL")
const apiKey = need("LIVEKIT_API_KEY")
const apiSecret = need("LIVEKIT_API_SECRET")
const identity = process.env.SUMMARY_IDENTITY ?? "summary"
const pollMs = Number(process.env.POLL_MS ?? 5000)
/** How much of each microphone goes to transcribe at a time. */
const chunkMs = Number(process.env.SUMMARY_CHUNK_MS ?? 30000)
/** How often the summary is rewritten when there is something new. */
const summaryMs = Number(process.env.SUMMARY_EVERY_MS ?? 45000)
/** Names and terms of the lab, comma separated, that every meeting may use:
 * recent members, products, papers. Speech recognition misspells them. */
const labWords = (process.env.SUMMARY_GLOSSARY ?? "")
  .split(/[,，、\n]/)
  .map((word) => word.trim())
  .filter(Boolean)
/** How many lines a meeting may go on without a kind. */
const UNDECIDED_LINES = 60
/** The most lines one rewrite reads; a backlog is folded in batch by batch. */
const batchLines = Number(process.env.SUMMARY_BATCH_LINES ?? 40)

export const SAMPLE_RATE = 16000
export const TOPIC = "meet.summary"
// A chat message that mentions the agent is a question for it.
const MENTION = /@agent\b/i
/** Who a room microphone's lines are said by: people there, not its account. */
const ROOM = "會議室"
/** Marks a line heard from the audio of a screen share: a video or another
 * call played to the meeting, not the voice of the member who shares it. */
const SCREEN = "（螢幕分享）"

function need(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

export const log = (...parts: unknown[]) =>
  console.log(new Date().toISOString(), ...parts)

type Line = {
  at: number
  who: string
  text: string
  /** The microphone's participant; chat and screen share lines have none. */
  identity?: string
}

type Meeting = {
  room: Room
  name: string
  /** When the service first joined; with the name it keys the kept
   * summary. A meeting gone on from a kept summary takes its time. */
  joinedAt: number
  /** The room's title and project group, as meet wrote them. */
  title: string
  group: string
  /** Everything heard so far, in the order chunks came back. */
  lines: Line[]
  /** How many lines the summary has seen. */
  seen: number
  summary: Summary
  summarizing: boolean
  /** Microphones found to be shared by several people in one room. */
  roomMics: RoomMics
  /** An @agent question is being answered; one at a time per room. */
  answering: boolean
  /** Chunks sent to transcribe whose lines have not come back. */
  pending: number
  /** The service left; the final summary replaces the running one. */
  closed: boolean
  timer: ReturnType<typeof setInterval>
}

const rooms = new RoomServiceClient(
  url.replace(/^ws/, "http"),
  apiKey,
  apiSecret
)
const joined = new Map<string, Meeting>()

// A room is worth joining once a member is in it. The recorder counts in
// numParticipants but is no member: joining a room only it is in would keep
// the room open, and the recording running, after everyone left. Rooms that
// end take the Room's own disconnect with them.
async function poll() {
  let list
  try {
    list = await rooms.listRooms()
  } catch (error) {
    log("listRooms failed", error)
    return
  }
  const live = new Set(list.map((room) => room.name))
  for (const room of list) {
    // A private Stanny call (portal /stanny) is not a meeting.
    if (room.name.startsWith("stanny-")) continue
    if (room.numParticipants === 0 || joined.has(room.name)) continue
    try {
      const people = await rooms.listParticipants(room.name)
      if (people.some(isMember)) void join(room.name, room.metadata)
    } catch (error) {
      log(room.name, "listParticipants failed", error)
    }
  }
  for (const [name, meeting] of joined) {
    if (!live.has(name)) leave(meeting)
  }
}

/** A member: not the recorder, not an agent, not hidden like us. */
const isMember = (p: { kind?: number; permission?: { hidden?: boolean } }) =>
  (p.kind === 0 || p.kind === undefined) && !p.permission?.hidden

function leave(meeting: Meeting) {
  close(meeting)
  void meeting.room.disconnect()
}

// Stops the running summary and writes the final one. Called once, when the
// service leaves or the room ends under it.
function close(meeting: Meeting) {
  if (meeting.closed) return
  meeting.closed = true
  clearInterval(meeting.timer)
  if (joined.get(meeting.name) === meeting) joined.delete(meeting.name)
  // The names of the people there, read while they are still in the room.
  void finish(meeting, glossaryOf(meeting))
}

/** How long the final summary waits for the last chunks to come back. */
const FINISH_WAIT_MS = 60_000

// Keeps the final summary: rewritten from every line, once the last
// microphone chunks and any running rewrite are done. A failure keeps the
// running summary as it was.
async function finish(meeting: Meeting, glossary: string[]) {
  const until = Date.now() + FINISH_WAIT_MS
  while ((meeting.pending > 0 || meeting.summarizing) && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  if (meeting.lines.length === 0) return
  try {
    meeting.summary = await finalize(
      meeting.summary,
      meeting.lines,
      meeting.name,
      glossary
    )
    log(meeting.name, "final summary", { lines: meeting.lines.length })
  } catch (error) {
    log(meeting.name, "final summary failed", error)
  }
  keep(meeting)
}

// The title and project group meet put in the room's metadata.
function contextOf(raw: string) {
  try {
    const data = JSON.parse(raw) as { title?: unknown; group?: unknown }
    return {
      title: typeof data.title === "string" ? data.title : "",
      group: typeof data.group === "string" ? data.group : "",
    }
  } catch {
    return { title: "", group: "" }
  }
}

// The words this meeting's transcript should spell right: the lab's own,
// the room's title, group and agenda, and the names of everyone in it.
function glossaryOf(meeting: Meeting): string[] {
  const names = [...meeting.room.remoteParticipants.values()]
    .filter((p) => p.kind === ParticipantKind.STANDARD)
    .map((p) => (p.name || "").replace(/^訪客\s*/, ""))
  const words = [
    ...names,
    meeting.title,
    meeting.group,
    ...meeting.summary.agenda.map((item) => item.text),
    ...labWords,
  ]
  return [...new Set(words.map((word) => word.trim()).filter(Boolean))].slice(
    0,
    120
  )
}

// The agenda meet put in the room's metadata, all items pending.
function agendaOf(raw: string): AgendaState[] {
  try {
    const items = (JSON.parse(raw) as { agenda?: unknown }).agenda
    if (!Array.isArray(items)) return []
    return items.flatMap(
      (item: { id?: unknown; text?: unknown; url?: unknown }) =>
        typeof item?.id === "string" && typeof item.text === "string"
          ? [
              {
                id: item.id,
                text: item.text,
                ...(typeof item.url === "string" ? { url: item.url } : {}),
                status: "pending" as const,
                note: "",
              },
            ]
          : []
    )
  } catch {
    return []
  }
}

async function join(name: string, metadata: string) {
  const agenda = agendaOf(metadata)
  const context = contextOf(metadata)
  const kind = kindOf(context.group, agenda)
  const room = new Room()
  const meeting: Meeting = {
    room,
    name,
    joinedAt: Date.now(),
    ...context,
    lines: [],
    seen: 0,
    summary: initial(agenda, kind),
    summarizing: false,
    roomMics: new RoomMics(),
    answering: false,
    pending: 0,
    closed: false,
    timer: setInterval(() => void refresh(meeting), summaryMs),
  }
  joined.set(name, meeting)
  // Everyone left and came back, or the service restarted: go on from what
  // was kept, so one meeting is one summary and not a new one from nothing.
  const kept = await keptSummary(name)
  if (kept) {
    meeting.joinedAt = kept.startedAt
    meeting.lines = kept.lines
    meeting.seen = kept.lines.length
    meeting.summary = resumed(kept.summary, agenda, kind)
    log(name, "resumed", { lines: kept.lines.length })
  }
  const token = new AccessToken(apiKey, apiSecret, { identity, name: "摘要" })
  token.addGrant({
    room: name,
    roomJoin: true,
    canSubscribe: true,
    canPublish: false,
    canPublishData: true,
    hidden: true,
  })

  room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (track.kind !== TrackKind.KIND_AUDIO) return
    const source = publication.source
    if (
      source !== TrackSource.SOURCE_MICROPHONE &&
      source !== TrackSource.SOURCE_SCREENSHARE_AUDIO
    )
      return
    void listen(meeting, track, publication, participant)
  })
  // Typed chat counts as said: each message is one line, marked as chat.
  room.registerTextStreamHandler(CHAT_TOPIC, (reader, { identity }) => {
    void reader
      .readAll()
      .then((text) => {
        const said = text.trim().slice(0, 2000)
        if (!said) return
        const from = room.remoteParticipants.get(identity)
        const who = from?.name || identity
        meeting.lines.push({
          at: Date.now(),
          who: `${who}（聊天）`,
          text: said,
        })
        log(name, "chat line", said.length, "chars")
        if (MENTION.test(said)) void ask(meeting, who, said)
      })
      .catch((error) => log(name, "chat read failed", error))
  })
  // Someone who joins late gets the summary so far.
  room.on(RoomEvent.ParticipantConnected, () => {
    if (hasContent(meeting.summary)) void publish(meeting)
  })
  room.on(RoomEvent.ParticipantDisconnected, () => {
    const members = [...room.remoteParticipants.values()].filter(
      (p) => p.kind === ParticipantKind.STANDARD
    )
    if (members.length === 0) {
      log(name, "empty, leaving")
      leave(meeting)
    }
  })
  room.on(RoomEvent.Disconnected, () => {
    log(name, "disconnected")
    // The room ended under us: leave() did not run, so close it here.
    close(meeting)
  })

  try {
    await room.connect(url, await token.toJwt(), {
      autoSubscribe: true,
      dynacast: false,
    })
    log(name, "joined", { agenda: agenda.length })
    // The checklist shows before anyone speaks, and so does a summary
    // this meeting already had.
    if (hasContent(meeting.summary)) await publish(meeting)
  } catch (error) {
    log(name, "connect failed", error)
    leave(meeting)
  }
}

// One microphone, or the audio of one screen share: 16 kHz mono PCM
// collected for chunkMs, then sent as a WAV to transcribe. What a screen
// share plays has many voices and none is the member's, so it is never
// judged as a room microphone and its lines carry the screen share mark. Chunks come back out of order across speakers; lines carry
// the time the chunk started so the summary can read them in order.
async function listen(
  meeting: Meeting,
  track: RemoteTrack,
  publication: RemoteTrackPublication,
  participant: RemoteParticipant
) {
  const screen = publication.source === TrackSource.SOURCE_SCREENSHARE_AUDIO
  const name = participant.name || participant.identity
  const who = screen ? `${name}${SCREEN}` : name
  const stream = new AudioStream(track, SAMPLE_RATE, 1)
  let parts: Uint8Array[] = []
  let bytes = 0
  let startedAt = Date.now()
  log(meeting.name, who, "listening")

  const flush = () => {
    if (bytes === 0) return
    const chunk = Buffer.concat(parts)
    const at = startedAt
    parts = []
    bytes = 0
    startedAt = Date.now()
    meeting.pending++
    void transcribeChunk(chunk, SAMPLE_RATE)
      .then(({ text, speakers }) => {
        if (!text) return
        const identity = screen ? undefined : participant.identity
        if (identity && meeting.roomMics.observe(identity, speakers)) {
          // Lines heard before it was found are the room's too.
          for (const line of meeting.lines)
            if (line.identity === identity) line.who = ROOM
          log(meeting.name, who, "is a room microphone")
        }
        const said = identity && meeting.roomMics.has(identity) ? ROOM : who
        meeting.lines.push({ at, who: said, text, identity })
        log(
          meeting.name,
          who,
          "heard",
          text.length,
          "chars",
          speakers,
          "speakers as",
          said
        )
        void caption(meeting, participant.identity, said, text, at)
      })
      .catch((error) => log(meeting.name, who, "transcribe failed", error))
      .finally(() => meeting.pending--)
  }
  const timer = setInterval(flush, chunkMs)

  try {
    for await (const frame of stream) {
      const data = new Uint8Array(
        frame.data.buffer,
        frame.data.byteOffset,
        frame.data.byteLength
      )
      parts.push(Buffer.from(data))
      bytes += data.byteLength
    }
  } catch (error) {
    log(meeting.name, who, "audio stream ended", error)
  }
  clearInterval(timer)
  flush()
  log(meeting.name, who, "stopped", publication.sid)
}

// Live captions: each transcribed chunk goes to the room as soon as it
// comes back, with when the chunk started so pages can show the delay.
const CAPTION_TOPIC = "meet.caption"

async function caption(
  meeting: Meeting,
  identity: string,
  who: string,
  text: string,
  at: number
) {
  try {
    await meeting.room.localParticipant?.sendText(
      JSON.stringify({ identity, who, text, at }),
      { topic: CAPTION_TOPIC }
    )
    log(meeting.name, "caption delay", Date.now() - at, "ms")
  } catch (error) {
    log(meeting.name, "caption send failed", error)
  }
}

// Rewrites the summary with the oldest lines it has not seen, at most one
// batch, then publishes it. A backlog (a full batch or more, after a failure)
// is folded in batch by batch right away, so every line reaches the summary
// and no call grows.
async function refresh(meeting: Meeting) {
  if (
    meeting.closed ||
    meeting.summarizing ||
    meeting.seen === meeting.lines.length
  )
    return
  const fresh = meeting.lines
    .slice(meeting.seen, meeting.seen + batchLines)
    .sort((a, b) => a.at - b.at)
  meeting.summarizing = true
  let more = false
  try {
    const next = await summarize(
      meeting.summary,
      fresh,
      meeting.name,
      glossaryOf(meeting)
    )
    // The meeting ended during the call: the final summary reads every line.
    if (meeting.closed) return
    meeting.seen += fresh.length
    // The model names the kind when it can tell. A meeting it still cannot
    // place after UNDECIDED_LINES lines is a discussion.
    meeting.summary =
      !next.kind && meeting.seen >= UNDECIDED_LINES
        ? { ...next, kind: "discussion" }
        : next
    // Only a full batch still waiting is a backlog. Lines that came in while
    // this call ran wait for the next tick: folding them in right away made
    // the rewrites run back to back, one every 25 s for 2 lines each.
    more =
      meeting.lines.length - meeting.seen >= batchLines &&
      joined.has(meeting.name)
    keep(meeting)
    await publish(meeting)
  } catch (error) {
    log(meeting.name, "summarize failed", error)
  } finally {
    meeting.summarizing = false
  }
  if (more) void refresh(meeting)
}

// Saves the summary and the lines in meet, once anything was heard.
function keep(meeting: Meeting) {
  if (meeting.lines.length === 0) return
  const lines = [...meeting.lines].sort((a, b) => a.at - b.at)
  keepSummary(meeting.name, meeting.joinedAt, shown(meeting.summary), lines)
}

// Nothing to show yet: no words heard and no agenda.
const hasContent = (summary: Summary) =>
  summary.summary !== "" ||
  summary.agenda.length > 0 ||
  Object.values(summary.lists).some((list) => list.length > 0)

// Answers one @agent question in the chat, and keeps the answer as a line
// so the summary knows what was said.
async function ask(meeting: Meeting, who: string, said: string) {
  const reply = (text: string, to?: string[]) =>
    sendReply(meeting.room.localParticipant, text, to)
  if (meeting.answering) {
    await reply("上一題還在查，等我回完再問。")
    return
  }
  meeting.answering = true
  try {
    const question = said.replace(MENTION, "").trim().slice(0, 500)
    const answered = await answer(
      meeting.summary,
      meeting.lines,
      who,
      question,
      meeting.name,
      // Everyone who reads the answer.
      () =>
        [...meeting.room.remoteParticipants.values()]
          .filter((p) => p.kind === ParticipantKind.STANDARD)
          .map((p) => p.identity),
      glossaryOf(meeting)
    )
    // An answer quoting past meetings goes only to the people it was searched
    // for, and its text stays out of the lines everyone's summary reads.
    await reply(answered.text, answered.to)
    meeting.lines.push({
      at: Date.now(),
      who: "agent（聊天）",
      text: keptAnswer(answered),
    })
    log(
      meeting.name,
      "answered",
      question.length,
      "->",
      answered.text.length,
      "chars"
    )
  } catch (error) {
    log(meeting.name, "answer failed", error)
    await reply("這題查不到，稍後再試。").catch(() => {})
  } finally {
    meeting.answering = false
  }
}

async function publish(meeting: Meeting) {
  await meeting.room.localParticipant?.sendText(
    JSON.stringify(shown(meeting.summary)),
    { topic: TOPIC }
  )
  log(meeting.name, "published summary", meeting.summary.updatedAt)
}

log("summary up", { url, identity, chunkMs, summaryMs })
setInterval(() => void poll(), pollMs)
void poll()

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await Promise.all([...joined.values()].map((m) => m.room.disconnect()))
    process.exit(0)
  })
}
