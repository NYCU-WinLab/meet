import { expect, test } from "bun:test"

import {
  judge,
  limitsFrom,
  noticeIn,
  withNotice,
  type Facts,
} from "@/lib/recording-rules"

const limits = limitsFrom({})
const MIN = 60_000
const at = (minute: number) => minute * MIN
const facts = (minute: number, more: Partial<Facts> = {}): Facts => ({
  now: at(minute),
  startedAt: 0,
  emptySince: null,
  activeAt: at(minute),
  warning: null,
  ...more,
})

test("a meeting with people talking goes on until the longest allowed", () => {
  for (let minute = 0; minute < 475; minute++)
    expect(judge(facts(minute), limits)).toEqual({ do: "nothing" })
  expect(judge(facts(475), limits)).toEqual({
    do: "warn",
    notice: { state: "warning", reason: "max", at: at(480), minutes: 480 },
  })
  expect(judge(facts(480), limits)).toMatchObject({ do: "stop", reason: "max" })
})

test("one idle person (2026-12-15) is warned, then the recording stops", () => {
  const quiet = { activeAt: at(40) }
  expect(judge(facts(54, quiet), limits)).toEqual({ do: "nothing" })
  const warned = judge(facts(55, quiet), limits)
  expect(warned).toEqual({
    do: "warn",
    notice: { state: "warning", reason: "quiet", at: at(60), minutes: 15 },
  })
  const warning = warned.do === "warn" ? warned.notice : null
  expect(judge(facts(59, { ...quiet, warning }), limits)).toEqual({
    do: "nothing",
  })
  expect(judge(facts(60, { ...quiet, warning }), limits)).toMatchObject({
    do: "stop",
    reason: "quiet",
  })
  // Someone speaks, or presses "keep recording", after the warning.
  expect(judge(facts(60, { activeAt: at(58), warning }), limits)).toEqual({
    do: "clear",
  })
})

test("silence nobody can vouch for stops nothing", () => {
  expect(judge(facts(300, { activeAt: null }), limits)).toEqual({
    do: "nothing",
  })
})

test("a room without members stops after 5 minutes, unwarned", () => {
  const empty = { emptySince: at(10), activeAt: null }
  expect(judge(facts(14, empty), limits)).toEqual({ do: "nothing" })
  expect(judge(facts(15, empty), limits)).toMatchObject({
    do: "stop",
    reason: "empty",
  })
})

test("a setting that is no positive number keeps the default", () => {
  expect(
    limitsFrom({
      RECORDING_QUIET_MINUTES: "",
      RECORDING_EMPTY_MINUTES: "soon",
      RECORDING_WARN_MINUTES: "0",
      RECORDING_MAX_MINUTES: "60",
    })
  ).toEqual({ empty: 5, quiet: 15, warn: 5, max: 60 })
})

test("the notice leaves the room's other metadata alone", () => {
  const raw = JSON.stringify({ title: "Sync", agenda: [{ id: "1" }] })
  const notice = {
    state: "stopped" as const,
    reason: "quiet" as const,
    at: 1,
    minutes: 15,
  }
  const told = withNotice(raw, notice)
  expect(noticeIn(told)).toEqual(notice)
  expect(JSON.parse(told)).toMatchObject({ title: "Sync" })
  expect(withNotice(told, null)).toBe(raw)
  expect(noticeIn("not json")).toBeNull()
})
