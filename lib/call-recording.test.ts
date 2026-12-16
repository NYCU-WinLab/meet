import { beforeEach, expect, mock, test } from "bun:test"

// Two recorders, shared by meetings and portal's chat calls: meetings win.
let active: {
  egressId: string
  roomName: string
  status?: number
  updatedAt?: bigint
}[] = []
let rooms: string[] = []
const stopped: string[] = []
const started: { room: string; path: string }[] = []

const sdk = await import("livekit-server-sdk")
mock.module("livekit-server-sdk", () => ({
  ...sdk,
  LiveKitAPI: class {
    room = { listRooms: async () => rooms.map((name) => ({ name })) }
    egress = {
      listEgress: async () => [...active],
      stopEgress: async (id: string) => {
        stopped.push(id)
        active = active.filter((e) => e.egressId !== id)
      },
      startRoomCompositeEgress: async (
        room: string,
        output: { filepath: string }
      ) => {
        started.push({ room, path: output.filepath })
        return { egressId: `EG_${room}` }
      },
    }
  },
}))
process.env.LIVEKIT_URL = "ws://livekit.test"
const { startCallRecording, startRecording } = await import("@/lib/livekit")

const on = (roomName: string) => ({ egressId: `EG_${roomName}`, roomName })

beforeEach(() => {
  active = []
  rooms = []
  stopped.length = 0
  started.length = 0
})

test("a call is recorded while a recorder is left, under nobody's name", async () => {
  rooms = ["abc-def-ghk", "call_1"]
  active = [on("abc-def-ghk")]
  expect(await startCallRecording("call_1", "# 測試")).toEqual({
    egress: "EG_call_1",
  })
  expect(started[0].path).toBe(
    "/out/recordings/meet~call_1~{time}~~~~~# 測試.mp4"
  )
})

test("a call is refused when the open meetings need every recorder", async () => {
  // The second meeting is open but nobody is in it yet.
  rooms = ["abc-def-ghk", "mnp-qrs-tuv", "call_1"]
  active = [on("abc-def-ghk")]
  expect(await startCallRecording("call_1", "x")).toBe("busy")
  rooms = ["abc-def-ghk", "call_1", "call_2"]
  active = [on("abc-def-ghk"), on("call_2")]
  expect(await startCallRecording("call_1", "x")).toBe("busy")
  // Already recording: the same recording, not a second one.
  active = [on("call_1")]
  expect(await startCallRecording("call_1", "x")).toEqual({
    egress: "EG_call_1",
  })
  expect(started).toEqual([])
})

test("a meeting takes the recorder of a call when none is free", async () => {
  active = [on("abc-def-ghk"), on("call_1")]
  expect(await startRecording("mnp-qrs-tuv", "{}")).toBe(true)
  expect(stopped).toEqual(["EG_call_1"])
  expect(started.map((s) => s.room)).toEqual(["mnp-qrs-tuv"])
})

test("a meeting leaves a call alone while a recorder is free", async () => {
  active = [on("call_1")]
  expect(await startRecording("mnp-qrs-tuv", "{}")).toBe(true)
  expect(stopped).toEqual([])
})

test("a recording left behind by a dead machine holds no recorder", async () => {
  rooms = ["abc-def-ghk", "call_1"]
  const at = (minutes: number) => BigInt(Date.now() - minutes * 60_000)
  const ending = (minutes: number) => ({
    ...on("call_2"),
    status: sdk.EgressStatus.EGRESS_ENDING,
    updatedAt: at(minutes) * BigInt(1e6),
  })
  active = [on("abc-def-ghk"), ending(1)]
  expect(await startCallRecording("call_1", "x")).toBe("busy")
  active = [on("abc-def-ghk"), ending(3)]
  expect(await startCallRecording("call_1", "x")).not.toBe("busy")
})

test("a recording of the same room that is ending does not stop the next", async () => {
  rooms = ["call_1"]
  active = [
    {
      ...on("call_1"),
      status: sdk.EgressStatus.EGRESS_ENDING,
      updatedAt: BigInt(Date.now()) * BigInt(1e6),
    },
  ]
  expect(await startCallRecording("call_1", "x")).toEqual({
    egress: expect.any(String),
  })
})
