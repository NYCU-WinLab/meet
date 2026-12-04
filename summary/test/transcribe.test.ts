import { afterEach, describe, expect, test } from "bun:test"
import {
  createJob,
  credentialProblem,
  transcribeChunk,
} from "../src/transcribe.js"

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
  new Response(status === 201 ? '{"job_id":"j1"}' : "{}", { status, headers })
const KEY = "key-1"
const waits: number[] = []
const wait = async (ms: number) => void waits.push(ms)

describe("createJob", () => {
  test("sends the bearer and the given Idempotency-Key", async () => {
    const seen = script([res(201)])
    const out = await createJob(new FormData(), KEY, wait)
    expect(out.done).toBe(true)
    expect(seen.auth).toEqual(["Bearer sa_test.secret"])
    expect(seen.keys).toEqual([KEY])
  })

  test("reuses the key after a network error", async () => {
    const seen = script([new Error("reset"), res(201)])
    expect((await createJob(new FormData(), KEY, wait)).done).toBe(true)
    expect(seen.keys).toHaveLength(2)
    expect(seen.keys[0]).toBe(seen.keys[1])
  })

  test("reuses the key after a 5xx", async () => {
    const seen = script([res(502), res(503), res(201)])
    expect((await createJob(new FormData(), KEY, wait)).done).toBe(true)
    expect(new Set(seen.keys).size).toBe(1)
    expect(seen.keys).toHaveLength(3)
  })

  test("reuses the key after a 409 and honours Retry-After", async () => {
    waits.length = 0
    const seen = script([res(409, { "retry-after": "1" }), res(201)])
    expect((await createJob(new FormData(), KEY, wait)).done).toBe(true)
    expect(seen.keys[0]).toBe(seen.keys[1])
    expect(waits).toEqual([1000])
  })

  test("gives up after three tries", async () => {
    const seen = script([res(500), res(500), res(500)])
    await expect(createJob(new FormData(), KEY, wait)).rejects.toThrow(
      "transcribe 500"
    )
    expect(seen.keys).toHaveLength(3)
  })

  test("a 4xx other than 409 and 429 is not retried", async () => {
    const seen = script([res(400)])
    await expect(createJob(new FormData(), KEY, wait)).rejects.toThrow(
      "transcribe 400"
    )
    expect(seen.keys).toHaveLength(1)
  })

  test("429 returns to the back-off", async () => {
    script([res(429, { "retry-after": "7" })])
    expect(await createJob(new FormData(), KEY, wait)).toEqual({
      done: false,
      retryAfter: "7",
    })
  })

  test("a 409 without Retry-After is not retried", async () => {
    const seen = script([res(409)])
    await expect(createJob(new FormData(), KEY, wait)).rejects.toThrow(
      "transcribe 409"
    )
    expect(seen.keys).toHaveLength(1)
  })

  test("a Retry-After over 5 s goes back to the back-off", async () => {
    waits.length = 0
    const seen = script([res(409, { "retry-after": "11" })])
    expect(await createJob(new FormData(), KEY, wait)).toEqual({
      done: false,
      retryAfter: "11",
    })
    expect(waits).toEqual([])
    expect(seen.keys).toHaveLength(1)
  })

  test("returns the job id from the 201 body", async () => {
    script([res(201)])
    expect(await createJob(new FormData(), KEY, wait)).toEqual({
      done: true,
      value: "j1",
    })
  })

  test("a 201 body that fails to read is retried with the same key", async () => {
    const broken = new Response(
      new ReadableStream({
        start(c) {
          c.error(new Error("reset"))
        },
      }),
      { status: 201 }
    )
    const seen = script([broken, res(201)])
    expect((await createJob(new FormData(), KEY, wait)).done).toBe(true)
    expect(seen.keys).toEqual([KEY, KEY])
  })

  test("a 201 without job_id fails without retry", async () => {
    const seen = script([new Response("{}", { status: 201 })])
    await expect(createJob(new FormData(), KEY, wait)).rejects.toThrow(
      "without job_id"
    )
    expect(seen.keys).toHaveLength(1)
  })

  test("every POST carries an abort signal", async () => {
    let signal: AbortSignal | null | undefined
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      signal = init?.signal
      return res(201)
    }) as typeof fetch
    await createJob(new FormData(), KEY, wait)
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  test("a bad Retry-After waits 1 s", async () => {
    waits.length = 0
    script([
      res(409, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }),
      res(201),
    ])
    await createJob(new FormData(), KEY, wait)
    expect(waits).toEqual([1000])
  })
})

describe("transcribeChunk", () => {
  // Loud enough to pass the silence check, 2.5 s at 8 kHz.
  const pcm = Buffer.alloc(8000 * 2 * 2.5)
  for (let i = 0; i < pcm.byteLength / 2; i++)
    pcm.writeInt16LE(i % 2 ? 5000 : -5000, i * 2)

  function service(posts: Step[]) {
    const keys: (string | null)[] = []
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (init?.method === "POST") {
        keys.push(new Headers(init.headers).get("idempotency-key"))
        const step = posts.shift()!
        if (step instanceof Error) throw step
        return step
      }
      if (String(url).endsWith("transcript.txt"))
        return new Response("[SPEAKER_00] hello")
      return Response.json({ stage: "done" })
    }) as typeof fetch
    return keys
  }
  const created = () => Response.json({ job_id: "j1" }, { status: 201 })

  test("a failed status GET does not leak the fetch error", async () => {
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      if (init?.method === "POST") return created()
      throw new Error("Bearer sa_leak")
    }) as typeof fetch
    const err = await transcribeChunk(pcm, 8000).catch((e) => e)
    expect(String(err)).toContain("transcribe GET failed")
    expect(String(err)).not.toContain("sa_leak")
  })

  test("429 then 201 uses one key", async () => {
    const keys = service([res(429, { "retry-after": "0" }), created()])
    const heard = await transcribeChunk(pcm, 8000)
    expect(heard.text).toBe("hello")
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(keys[1])
  })

  test("network error, 429, then 201 all carry the same key", async () => {
    const keys = service([
      new Error("reset"),
      res(429, { "retry-after": "0" }),
      created(),
    ])
    await transcribeChunk(pcm, 8000)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe("credentialProblem", () => {
  test("accepts a service-account credential", () => {
    expect(credentialProblem("sa_abc.def-123_X")).toBeNull()
  })

  test("refuses a missing value and a personal tk_ token", () => {
    expect(credentialProblem("")).toContain("not set")
    expect(credentialProblem("tk_personal")).toContain("sa_")
  })

  test("refuses whitespace without naming the value", () => {
    const problem = credentialProblem("sa_abc.\nsecret-part")
    expect(problem).toContain("whitespace")
    expect(problem).not.toContain("secret-part")
  })
})

describe("createJob errors", () => {
  test("a network failure on the last try drops the original error", async () => {
    script([
      new Error("Bearer sa_leak"),
      new Error("Bearer sa_leak"),
      new Error("Bearer sa_leak"),
    ])
    const err = await createJob(new FormData(), KEY, wait).catch((e) => e)
    expect(String(err)).toContain("transcribe POST failed")
    expect(String(err)).not.toContain("sa_leak")
    expect(err.cause).toBeUndefined()
  })

  test("a 409 with a blank Retry-After is a conflict, not retried", async () => {
    const seen = script([res(409, { "retry-after": " " })])
    await expect(createJob(new FormData(), KEY, wait)).rejects.toThrow(
      "transcribe 409"
    )
    expect(seen.keys).toHaveLength(1)
  })
})
