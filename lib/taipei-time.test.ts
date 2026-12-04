import { describe, expect, test } from "bun:test"

import { taipeiDay, taipeiTime } from "./taipei-time"

describe("taipei time", () => {
  test("formats the hour and minute in UTC+8", () => {
    expect(taipeiTime(new Date("2026-11-12T16:05:00Z"))).toBe("00:05")
    expect(taipeiTime(new Date("2026-11-12T01:30:00Z"))).toBe("09:30")
  })

  test("rolls the date over at Taipei midnight", () => {
    expect(taipeiDay(new Date("2026-12-31T16:05:00Z"))).toBe("1/1 00:05")
    expect(taipeiDay(new Date("2026-11-12T01:30:00Z"))).toBe("11/12 09:30")
  })
})
