import { afterEach, describe, expect, test } from "bun:test"
import { createJob } from "../src/transcribe.js"

const real = globalThis.fetch
afterEach(() => {
  globalThis.fetch = real
})

type Step = Response | Error
function script(steps: Step[]) {
  const keys: (string | null)[] = []
  const auth: (string | null)[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    keys.push(h.get("idempotency-key"))
    auth.push(h.get("authorization"))
    const step = steps.shift()!
    if (step instanceof Error) throw step
    return step
  }) as typeof fetch
  return { keys, auth }
}
const res = (status: number, headers: Record<string, string> = {}) =>
  new Response("{}", { status, headers })
const waits: number[] = []
const wait = async (ms: number) => void waits.push(ms)

describe("createJob", () => {
  test("sends the bearer and a random Idempotency-Key", async () => {
    const seen = script([res(201)])
    const out = await createJob(new FormData(), wait)
    expect(out.done).toBe(true)
    expect(seen.auth).toEqual(["Bearer sa_test.secret"])
    expect(seen.keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    const again = script([res(201)])
    await createJob(new FormData(), wait)
    expect(again.keys[0]).not.toBe(seen.keys[0])
  })

  test("reuses the key after a network error", async () => {
    const seen = script([new Error("reset"), res(201)])
    expect((await createJob(new FormData(), wait)).done).toBe(true)
    expect(seen.keys).toHaveLength(2)
    expect(seen.keys[0]).toBe(seen.keys[1])
  })

  test("reuses the key after a 5xx", async () => {
    const seen = script([res(502), res(503), res(201)])
    expect((await createJob(new FormData(), wait)).done).toBe(true)
    expect(new Set(seen.keys).size).toBe(1)
    expect(seen.keys).toHaveLength(3)
  })

  test("reuses the key after a 409 and honours Retry-After", async () => {
    waits.length = 0
    const seen = script([res(409, { "retry-after": "1" }), res(201)])
    expect((await createJob(new FormData(), wait)).done).toBe(true)
    expect(seen.keys[0]).toBe(seen.keys[1])
    expect(waits).toEqual([1000])
  })

  test("gives up after three tries", async () => {
    const seen = script([res(500), res(500), res(500)])
    await expect(createJob(new FormData(), wait)).rejects.toThrow(
      "transcribe 500"
    )
    expect(seen.keys).toHaveLength(3)
  })

  test("a 4xx other than 409 and 429 is not retried", async () => {
    const seen = script([res(400)])
    await expect(createJob(new FormData(), wait)).rejects.toThrow(
      "transcribe 400"
    )
    expect(seen.keys).toHaveLength(1)
  })

  test("429 returns to the back-off and the next call uses a new key", async () => {
    const seen = script([res(429, { "retry-after": "7" }), res(201)])
    const first = await createJob(new FormData(), wait)
    expect(first).toEqual({ done: false, retryAfter: "7" })
    expect((await createJob(new FormData(), wait)).done).toBe(true)
    expect(seen.keys).toHaveLength(2)
    expect(seen.keys[0]).not.toBe(seen.keys[1])
  })
})
