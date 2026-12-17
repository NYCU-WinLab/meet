import { describe, expect, test } from "bun:test"
import { stopMeetings, type StopPlan } from "../src/shutdown.js"

type M = { name: string; pending: number }

function plan(
  meetings: M[],
  events: string[],
  over: Partial<StopPlan<M>> = {}
): StopPlan<M> {
  return {
    meetings,
    budgetMs: 1000,
    settleMs: 300,
    flush: (m) => void events.push(`flush ${m.name}`),
    settled: (m) => m.pending === 0,
    save: async (m) => void events.push(`save ${m.name}`),
    disconnect: async (m) => void events.push(`disconnect ${m.name}`),
    log: () => {},
    ...over,
  }
}

describe("stopMeetings", () => {
  test("flushes, saves every meeting, then disconnects", async () => {
    const events: string[] = []
    const a = { name: "a", pending: 0 }
    const b = { name: "b", pending: 0 }
    await stopMeetings(plan([a, b], events))
    expect(events).toEqual([
      "flush a",
      "flush b",
      "save a",
      "save b",
      "disconnect a",
      "disconnect b",
    ])
  })

  test("waits for a chunk in flight before saving", async () => {
    const events: string[] = []
    const a = { name: "a", pending: 1 }
    setTimeout(() => {
      events.push("chunk back")
      a.pending = 0
    }, 120)
    await stopMeetings(plan([a], events))
    expect(events.indexOf("chunk back")).toBeLessThan(events.indexOf("save a"))
  })

  test("saves anyway when a chunk never comes back", async () => {
    const events: string[] = []
    const started = Date.now()
    await stopMeetings(plan([{ name: "a", pending: 1 }], events))
    expect(events).toContain("save a")
    expect(Date.now() - started).toBeLessThan(700)
  })

  test("a hung save does not hold the stop past the budget", async () => {
    const events: string[] = []
    const started = Date.now()
    await stopMeetings(
      plan(
        [
          { name: "a", pending: 0 },
          { name: "b", pending: 0 },
        ],
        events,
        {
          budgetMs: 400,
          save: (m) =>
            m.name === "a"
              ? new Promise<void>(() => {})
              : Promise.resolve(void events.push("save b")),
        }
      )
    )
    const took = Date.now() - started
    expect(took).toBeGreaterThanOrEqual(350)
    expect(took).toBeLessThan(900)
    // The healthy meeting was still saved, and both were still disconnected
    // (the disconnect attempt is made even when a save was late).
    expect(events).toContain("save b")
    expect(events).toContain("disconnect a")
    expect(events).toContain("disconnect b")
  })

  test("a failed save or disconnect does not stop the others", async () => {
    const events: string[] = []
    await stopMeetings(
      plan(
        [
          { name: "a", pending: 0 },
          { name: "b", pending: 0 },
        ],
        events,
        {
          save: async (m) => {
            if (m.name === "a") throw new Error("boom")
            events.push("save b")
          },
          disconnect: async (m) => {
            if (m.name === "a") throw new Error("boom")
            events.push("disconnect b")
          },
        }
      )
    )
    expect(events).toContain("save b")
    expect(events).toContain("disconnect b")
  })

  test("no meetings returns at once", async () => {
    const started = Date.now()
    await stopMeetings(plan([], []))
    expect(Date.now() - started).toBeLessThan(100)
  })
})
