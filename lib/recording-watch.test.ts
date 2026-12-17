import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test"

// The tests at the end run against a real, migrated Postgres named by
// RECORDING_WATCH_TEST_DATABASE_URL and are skipped without one (CI has
// none). With other test files in the same run, set DATABASE_URL to the
// same value: the first file to load @/lib/db opens the pool.
const url = process.env.RECORDING_WATCH_TEST_DATABASE_URL
if (url) process.env.DATABASE_URL = url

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
/** How many times the room list was read, and a wait put into it. */
let looked = 0
let gate: Promise<void> | null = null

const sdk = await import("livekit-server-sdk")
mock.module("livekit-server-sdk", () => ({
  ...sdk,
  LiveKitAPI: class {
    room = {
      listRooms: async () => {
        looked++
        await gate
        return room ? [room] : []
      },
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
const { look, keepRecording, noteActivity, startRecordingOnce, setFactsStore } =
  await import("@/lib/recording-watch")
type FactsStore = import("@/lib/actions/recording-facts").FactsStore
type RoomFacts = import("@/lib/actions/recording-facts").RoomFacts

// The facts in memory, as lib/actions/recording-facts.ts keeps them in
// Postgres (the tests at the end run that one): each column on its
// own, the later time winning.
const facts = new Map<string, RoomFacts>()
const row = (room: string, now: number) => {
  let found = facts.get(room)
  if (!found) {
    found = {
      trackedSince: now,
      reportedAt: null,
      heardAt: null,
      sharedAt: null,
      keptAt: null,
      emptySince: null,
    }
    facts.set(room, found)
  }
  return found
}
const later = (a: number | null, b: number) => Math.max(a ?? b, b)
const memory: FactsStore = {
  async heard(room, heardAt, now) {
    const found = row(room, now)
    found.reportedAt = now
    found.heardAt = later(found.heardAt, Math.min(heardAt, now))
  },
  async kept(room, now) {
    const found = row(room, now)
    found.keptAt = later(found.keptAt, now)
  },
  async observe(room, { members, sharing }, now) {
    const found = row(room, now)
    if (sharing) found.sharedAt = later(found.sharedAt, now)
    found.emptySince = members > 0 ? null : (found.emptySince ?? now)
    return { ...found }
  },
  async keepOnly(open) {
    for (const room of facts.keys())
      if (!open.includes(room)) facts.delete(room)
  },
  async alone(run) {
    await run()
    return true
  },
  startAlone: (_room, start) => start(),
}
setFactsStore(memory)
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
    if (heard !== "down" && room) await noteActivity(room.name, lastHeard)
    await look(clock)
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
  looked = 0
  gate = null
  facts.clear()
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

test("a slot that starts with no facts does not stop a warned recording", async () => {
  await pass(17)
  expect(notice()).toMatchObject({ state: "warning", reason: "quiet" })
  // A new process on an empty table (its first deploy, or the room's row
  // forgotten): the quiet time it knows starts now.
  facts.clear()
  await pass(10)
  expect(stopped).toEqual([])
  expect(notice()).toBeNull()
  await pass(6)
  expect(notice()).toMatchObject({ state: "warning", reason: "quiet" })
})

test("keep recording pressed on the other slot holds off the stop", async () => {
  await pass(17)
  expect(notice()).toMatchObject({ state: "warning" })
  await memory.kept(room!.name, clock)
  await pass(10)
  expect(stopped).toEqual([])
  expect(notice()).toBeNull()
})

// ---- Against Postgres: the store, its locks, two processes ----------------

describe.skipIf(!url)("with Postgres", async () => {
  const { Client } = await import("pg")
  const { factsStore, LOOK, START } =
    await import("@/lib/actions/recording-facts")
  // Another process: its own connection, holding a lock as that process
  // would while it looks at the rooms or starts a recording. The test reads
  // the table through it too (only lib/actions may load @/lib/db).
  const other = new Client({ connectionString: url })

  beforeAll(async () => {
    await other.connect()
    setFactsStore(factsStore)
  })
  afterAll(async () => {
    await other.end()
    setFactsStore(memory)
  })
  beforeEach(async () => {
    await other.query("delete from watched_rooms")
  })

  test("while another process looks, this one does nothing", async () => {
    await other.query("select pg_advisory_lock($1, 0)", [LOOK])
    try {
      clock += 25 * MIN
      expect(await look(clock)).toBe(false)
      expect(looked).toBe(0)
      expect(stopped).toEqual([])
    } finally {
      await other.query("select pg_advisory_unlock($1, 0)", [LOOK])
    }
    expect(await look(clock)).toBe(true)
    expect(looked).toBe(1)
  })

  test("two looks at once: the second does nothing", async () => {
    let open!: () => void
    gate = new Promise((resolve) => (open = resolve))
    const first = look(clock)
    while (looked === 0) await new Promise((r) => setTimeout(r, 5))
    expect(await look(clock)).toBe(false)
    open()
    expect(await first).toBe(true)
    expect(looked).toBe(1)
  })

  test("a room another process is starting is not started again", async () => {
    recordings = []
    const key = [START, room!.name]
    await other.query("select pg_advisory_lock($1, hashtext($2))", key)
    try {
      expect(await startRecordingOnce(room!.name, room!.metadata)).toBe(false)
      expect(started).toBe(0)
    } finally {
      await other.query("select pg_advisory_unlock($1, hashtext($2))", key)
    }
    expect(await startRecordingOnce(room!.name, room!.metadata)).toBe(true)
    expect(started).toBe(1)
    // Now LiveKit lists it, so a second start finds it running.
    expect(await startRecordingOnce(room!.name, room!.metadata)).toBe(false)
    expect(started).toBe(1)
  })

  test("a keep pressed on the other slot holds off the stop", async () => {
    await pass(17)
    expect(notice()).toMatchObject({ state: "warning", reason: "quiet" })
    // The press reached the other slot: it wrote the table, not this
    // process's memory.
    await factsStore.kept(room!.name, clock)
    await pass(10)
    expect(stopped).toEqual([])
    expect(notice()).toBeNull()
  })

  test("a new slot on an empty table does not stop a warned recording", async () => {
    await pass(17)
    expect(notice()).toMatchObject({ state: "warning", reason: "quiet" })
    await other.query("delete from watched_rooms")
    await pass(10)
    expect(stopped).toEqual([])
    expect(notice()).toBeNull()
  })

  test("each fact keeps its latest time, whoever writes it", async () => {
    const name = room!.name
    await factsStore.kept(name, clock)
    await factsStore.heard(name, clock - MIN, clock)
    // An older report and an older press do not take the times back.
    await factsStore.heard(name, clock - 5 * MIN, clock + MIN)
    await factsStore.kept(name, clock - MIN)
    const seen = await factsStore.observe(
      name,
      { members: 0, sharing: true },
      clock + 2 * MIN
    )
    expect(seen).toEqual({
      trackedSince: clock,
      reportedAt: clock + MIN,
      heardAt: clock - MIN,
      sharedAt: clock + 2 * MIN,
      keptAt: clock,
      emptySince: clock + 2 * MIN,
    })
    const later = await factsStore.observe(
      name,
      { members: 0, sharing: false },
      clock + 3 * MIN
    )
    expect(later.emptySince).toBe(clock + 2 * MIN)
    expect(later.sharedAt).toBe(clock + 2 * MIN)
    const back = await factsStore.observe(
      name,
      { members: 1, sharing: false },
      clock + 4 * MIN
    )
    expect(back.emptySince).toBeNull()
    await factsStore.keepOnly([])
    const { rows } = await other.query("select room from watched_rooms")
    expect(rows).toEqual([])
  })
})
