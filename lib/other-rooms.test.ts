import { expect, test } from "bun:test"

import { roomName } from "@/lib/actions/rooms"
import { isCallRoom, isOtherServiceRoom } from "@/lib/livekit"

// Rooms other services open on the same LiveKit server (a Stanny call, a
// portal chat call, a load test) must never be reachable as a meeting.

test("other services' rooms are told apart from meet's", () => {
  expect(isOtherServiceRoom("abc-def-ghk")).toBe(false)
  expect(isOtherServiceRoom("stanny-0d4c1a2e")).toBe(true)
  expect(isOtherServiceRoom("test-load-1")).toBe(true)
  expect(isOtherServiceRoom("call_3f2a9c")).toBe(true)
  expect(isCallRoom("call_3f2a9c")).toBe(true)
  expect(isCallRoom("stanny-0d4c1a2e")).toBe(false)
})

test("no meet action takes another service's room", () => {
  expect(roomName.safeParse("abc-def-ghk").success).toBe(true)
  for (const name of ["stanny-0d4c1a2e", "test-load-1", "call_3f2a9c"])
    expect(roomName.safeParse(name).success).toBe(false)
})
