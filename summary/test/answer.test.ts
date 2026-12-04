import { afterEach, describe, expect, test } from "bun:test"
import {
  AGENT_ATTRIBUTE,
  CHAT_TOPIC,
  keptAnswer,
  sendReply,
} from "../src/chat.js"
import { answer, initial, type Line } from "../src/summarize.js"

const ALICE = "11111111-1111-4111-8111-111111111111"
const BOB = "22222222-2222-4222-8222-222222222222"
const SECRET = "RCS2 的預算砍半"

const checks: { recordingIds: string[]; asUsers: string[] }[] = []
const realFetch = globalThis.fetch
afterEach(() => {
  checks.length = 0
  globalThis.fetch = realFetch
})

const reply = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  })

/** The model searches past meetings once, then quotes what it found. While
 * search_recordings runs, `during` changes who is in the room. */
function fakeServices(
  hits: number,
  during: () => void,
  access: () => Response = () => reply({ ok: true }),
  queries: string[] = ["RCS2"]
) {
  let turns = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/api/actions/search_recordings")) {
      during()
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      return reply({
        hits: Array.from({ length: hits }, () => ({
          recordingId: queries.length > 1 ? query : "r1",
          title: "週會",
          startedAt: "2026-11-10T02:00:00.000Z",
          second: 42,
          text: SECRET,
          url: "/recordings/r1?t=42",
        })),
      })
    }
    if (url.endsWith("/api/actions/check_recording_access")) {
      checks.push(JSON.parse(String(init?.body)))
      return access()
    }
    if (url.endsWith("/api/actions/record_ai_usage")) return reply({})
    turns++
    return reply(
      turns === 1
        ? {
            stop_reason: "tool_use",
            usage: {},
            content: queries.map((query, i) => ({
              type: "tool_use",
              id: `t${i}`,
              name: "search_meetings",
              input: { query },
            })),
          }
        : {
            stop_reason: "end_turn",
            usage: {},
            content: [
              { type: "text", text: hits ? `上次說：${SECRET}` : "查不到。" },
            ],
          }
    )
  }) as typeof fetch
}

const respond = (room: string[]) =>
  answer(initial([]), [], "Alice", "RCS2 上次怎麼說？", "r", () => [...room])
const ask = async (room: string[]) => (await respond(room)).text

describe("answer and who reads it", () => {
  test("a guest who joins during the search does not get the results", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => room.push("guest-xyz"))
    const text = await ask(room)
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain("/recordings/r1")
  })

  test("a member who joins during the search does not get them either", async () => {
    const room = [ALICE]
    fakeServices(1, () => room.push(BOB))
    expect(await ask(room)).not.toContain(SECRET)
  })

  test("the same room gets the answer", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => {})
    const text = await ask(room)
    expect(text).toContain(SECRET)
    expect(text).toContain("https://meet.test/recordings/r1?t=42")
  })

  test("an answer from past meetings names who it was searched for", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => {})
    expect((await respond(room)).to).toEqual([ALICE, BOB])
  })

  test("someone leaving does not drop the answer", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => room.pop())
    expect(await ask(room)).toContain(SECRET)
  })

  test("a search with no hits is answered whoever joins", async () => {
    const room = [ALICE]
    fakeServices(0, () => room.push("guest-xyz"))
    const sent = await respond(room)
    expect(sent.text).toBe("查不到。")
    expect(sent.to).toBeUndefined()
  })
})

describe("check_recording_access before sending", () => {
  test("asks with the quoted recordings and the whole room", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => {})
    await ask(room)
    expect(checks).toEqual([{ recordingIds: ["r1"], asUsers: [ALICE, BOB] }])
  })

  for (const [name, access] of [
    ["ok false", () => reply({ ok: false })],
    ["400", () => new Response("{}", { status: 400 })],
    ["404", () => new Response("{}", { status: 404 })],
  ] as const) {
    test(`a ${name} suppresses the recording-derived answer`, async () => {
      fakeServices(1, () => {}, access)
      const sent = await respond([ALICE, BOB])
      expect(sent.text).not.toContain(SECRET)
      expect(sent.text).not.toContain("/recordings/r1")
      expect(sent.to).toBeUndefined()
    })
  }

  for (const [name, access] of [
    [
      "a thrown fetch error",
      () => {
        throw new TypeError("fetch failed")
      },
    ],
    [
      "a timeout",
      () => {
        throw new DOMException("timed out", "TimeoutError")
      },
    ],
    ["a malformed JSON body", () => new Response("not json")],
    ["a body without ok", () => reply({})],
  ] as const) {
    test(`${name} suppresses the recording-derived answer`, async () => {
      fakeServices(1, () => {}, access)
      const sent = await respond([ALICE, BOB])
      expect(checks.length).toBe(1)
      expect(sent.text).not.toContain(SECRET)
      expect(sent.text).not.toContain("/recordings/r1")
      expect(sent.to).toBeUndefined()
    })
  }

  test("every distinct recording id from several searches is checked", async () => {
    fakeServices(
      1,
      () => {},
      () => reply({ ok: true }),
      ["r1", "r2", "r3"]
    )
    await ask([ALICE, BOB])
    expect(checks.length).toBe(1)
    expect([...checks[0].recordingIds].sort()).toEqual(["r1", "r2", "r3"])
  })

  test("the identities checked are the ones the answer goes to", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => room.pop())
    const sent = await respond(room)
    expect(sent.to).toEqual([ALICE])
    expect(checks.map((check) => check.asUsers)).toEqual([[ALICE]])
  })

  test("no search hits means no check", async () => {
    fakeServices(0, () => {})
    await ask([ALICE])
    expect(checks).toEqual([])
  })
})

describe("sendReply", () => {
  const sender = () => {
    const calls: { text: string; options: unknown }[] = []
    return {
      calls,
      sendText: async (text: string, options?: unknown) => {
        calls.push({ text, options })
        return {} as never
      },
    }
  }

  test("a searched answer goes only to the people it was searched for", async () => {
    const room = [ALICE, BOB]
    fakeServices(1, () => {})
    const { text, to } = await respond(room)
    const participant = sender()
    await sendReply(participant, text, to)
    expect(participant.calls).toEqual([
      {
        text,
        options: {
          topic: CHAT_TOPIC,
          attributes: { [AGENT_ATTRIBUTE]: "1" },
          destinationIdentities: [ALICE, BOB],
        },
      },
    ])
  })

  test("any other reply goes to the whole room", async () => {
    const participant = sender()
    await sendReply(participant, "查不到。")
    expect(participant.calls[0].options).not.toHaveProperty(
      "destinationIdentities"
    )
  })

  test("an empty audience is sent nothing, not everyone", async () => {
    const participant = sender()
    await sendReply(participant, SECRET, [])
    expect(participant.calls).toEqual([])
  })
})

describe("what the meeting keeps of an answer", () => {
  test("an answer from past meetings stays out of the next question", async () => {
    const lines: Line[] = []
    fakeServices(1, () => {})
    const first = await respond([ALICE])
    expect(first.text).toContain(SECRET)
    lines.push({
      at: Date.now(),
      who: "agent（聊天）",
      text: keptAnswer(first),
    })
    expect(JSON.stringify(lines)).not.toContain(SECRET)
    expect(JSON.stringify(lines)).not.toContain("/recordings/r1")

    // A guest joins and asks; the model is handed the kept lines.
    const prompts: string[] = []
    globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      prompts.push(JSON.parse(String(init?.body)).messages[0].content)
      return reply({
        stop_reason: "end_turn",
        usage: {},
        content: [{ type: "text", text: "ok" }],
      })
    }) as typeof fetch
    await answer(initial([]), lines, "Guest", "剛剛說了什麼？", "r", () => [
      ALICE,
      "guest-xyz",
    ])
    expect(prompts.length).toBeGreaterThan(0)
    expect(prompts.join()).not.toContain(SECRET)
  })

  test("any other answer is kept as said", () => {
    expect(keptAnswer({ text: "查不到。" })).toBe("查不到。")
  })
})
