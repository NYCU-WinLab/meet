import { beforeEach, expect, mock, test } from "bun:test"

// A LiveKit server with one room, its people and its recording.
type Person = {
  kind: number
  permission?: { hidden?: boolean }
  tracks: { source: number; muted: boolean }[]
}
let room: { name: string; metadata: string } | null
let people: Person[] = []
let recordings: {
  egressId: string
  roomName: string
  status: number
  startedAt: bigint
  updatedAt: bigint
}[] = []
const stopped: string[] = []
let started = 0

const sdk = await import("livekit-server-sdk")
mock.module("livekit-server-sdk", () => ({
  ...sdk,
  LiveKitAPI: class {
    room = {
      listRooms: async () => (room ? [room] : []),
      listParticipants: async () => people,
      updateRoomMetadata: async (_name: string, metadata: string) => {
        room!.metadata = metadata
      },
    }
    egress = {
      listEgress: async () => [...recordings],
      stopEgress: async (id: string) => {
        stopped.push(id)
        recordings = recordings.filter((e) => e.egressId !== id)
      },
      startRoomCompositeEgress: async (name: string) => {
        started++
        record(name, clock)
        return { egressId: "EG_again" }
      },
    }
  },
}))
process.env.LIVEKIT_URL = "ws://livekit.test"
const { checkRecordings, keepRecording, noteActivity } =
  await import("@/lib/recording-watch")
const { noticeIn } = await import("@/lib/recording-rules")

const MIN = 60_000
let clock = 0
const realNow = Date.now
const record = (name: string, since: number) =>
  recordings.push({
    egressId: `EG_${started}`,
    roomName: name,
    status: sdk.EgressStatus.EGRESS_ACTIVE,
    startedAt: BigInt(since) * BigInt(1e6),
    updatedAt: BigInt(since) * BigInt(1e6),
  })
const member = (...sources: number[]): Person => ({
  kind: 0,
  tracks: sources.map((source) => ({ source, muted: false })),
})
const bots: Person[] = [
  { kind: 2, tracks: [] }, // the recorder
  { kind: 4, tracks: [] }, // Stanny
  { kind: 0, permission: { hidden: true }, tracks: [] }, // the summary
]
const notice = () => noticeIn(room?.metadata)

/** Lets minutes pass, with the summary service reporting as it does. */
async function pass(minutes: number, heard?: "talking" | "down") {
  for (let i = 0; i < minutes * 2; i++) {
    clock += MIN / 2
    if (heard === "talking") lastHeard = clock
    if (heard !== "down" && room) noteActivity(room.name, lastHeard)
    await checkRecordings(clock)
  }
}
let lastHeard = 0
let rooms = 0

beforeEach(() => {
  clock = realNow()
  Date.now = () => clock
  lastHeard = clock
  room = { name: `abc-def-${rooms++}`, metadata: '{"title":"Sync"}' }
  people = [member(), ...bots]
  recordings = []
  stopped.length = 0
  started = 0
  record(room.name, clock)
})

test("one silent person: warned at 15 minutes, stopped at 20, told why", async () => {
  await pass(14.5)
  expect(notice()).toBeNull()
  await pass(1)
  expect(notice()).toMatchObject({ state: "warning", reason: "quiet" })
  expect(stopped).toEqual([])
  await pass(5)
  expect(stopped).toEqual(["EG_0"])
  expect(notice()).toMatchObject({ state: "stopped", reason: "quiet" })
  expect(JSON.parse(room!.metadata).title).toBe("Sync")
})

test("a recording LiveKit still lists as starting is watched too", async () => {
  recordings[0].status = sdk.EgressStatus.EGRESS_STARTING
  await pass(21)
  expect(stopped).toEqual(["EG_0"])
})

test("a quiet meeting that goes on is recorded again", async () => {
  await pass(60)
  expect(stopped).toHaveLength(1)
  expect(started).toBe(0)
  await pass(1, "talking")
  expect(started).toBe(1)
  expect(notice()).toBeNull()
})

test("people talking, or sharing without a word, are not cut", async () => {
  await pass(120, "talking")
  people = [member(sdk.TrackSource.SCREEN_SHARE), ...bots]
  await pass(120)
  expect(stopped).toEqual([])
  expect(notice()).toBeNull()
})

test("pressing keep recording gives the meeting its quiet time again", async () => {
  await pass(17)
  expect(notice()).toMatchObject({ state: "warning" })
  expect(await keepRecording(room!.name, room!.metadata)).toEqual({
    started: false,
  })
  expect(notice()).toBeNull()
  await pass(14)
  expect(notice()).toBeNull()
  await pass(7)
  expect(stopped).toHaveLength(1)
})

test("without the summary service only the longest limit stops it", async () => {
  await pass(470, "down")
  expect(stopped).toEqual([])
  await pass(11, "down")
  expect(stopped).toHaveLength(1)
  expect(notice()).toMatchObject({ state: "stopped", reason: "max" })
  // Talking does not start another: 8 hours is the guard, not a pause.
  await pass(5, "talking")
  expect(started).toBe(0)
})

test("bots alone are an empty room", async () => {
  people = bots
  await pass(6)
  expect(stopped).toEqual(["EG_0"])
})

test("a chat call is never stopped for quiet, nor its metadata touched", async () => {
  const metadata = '{"recording":true}'
  room = { name: "call_9", metadata }
  recordings = []
  record("call_9", clock)
  await pass(60)
  expect(stopped).toEqual([])
  people = bots
  await pass(6)
  expect(stopped).toHaveLength(1)
  expect(room.metadata).toBe(metadata)
})
