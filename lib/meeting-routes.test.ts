import { expect, test } from "bun:test"
import { z } from "zod"

import type { Action, Actor } from "@/lib/actions/define"
import { MEETING_ACTIONS } from "@/lib/meeting-actions"
import {
  guestJoinResponse,
  MAX_BODY_BYTES,
  memberActionResponse,
  sameOrigin,
} from "@/lib/meeting-routes"

// The routes the meeting page calls by action name (issue 185). They lose
// the server-action same-origin check, so they check Origin themselves; the
// member route needs a session and runs only MEETING_ACTIONS; the guest
// route runs join_as_guest and nothing else.

const SITE = "https://meet.example.test"

const fake = (name: string): Action => ({
  name,
  title: "測試",
  description: "test",
  kind: "mutation",
  input: z.object({}).passthrough(),
  run: async () => ({ name }),
})

// The real names, with fake runs: no LiveKit, no database.
const registry = [
  ...MEETING_ACTIONS.map(fake),
  fake("end_room"),
  fake("join_as_guest"),
  fake("join_room"),
  fake("list_rooms"),
  fake("record_call"),
]

function recorder() {
  const calls: { name: string; actor: Actor; input: unknown }[] = []
  const run = async (action: Action, actor: Actor, input: unknown) => {
    calls.push({ name: action.name, actor, input })
    return { ran: action.name }
  }
  return { calls, run }
}

const post = (
  url: string,
  body: unknown,
  origin: string | null = SITE
): Request =>
  new Request(`${SITE}${url}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin === null ? {} : { origin }),
    },
    body: JSON.stringify(body),
  })

const member = async () => "user-1"
const signedOut = async () => null

test("every allow-listed name is a real action in the registry", async () => {
  // Loads the real registry; nothing here touches the database.
  const { actions } = await import("@/lib/actions/registry")
  const names = new Set(actions.map((a) => a.name))
  for (const name of MEETING_ACTIONS) expect(names.has(name)).toBe(true)
  expect(names.has("join_as_guest")).toBe(true)
})

test("sameOrigin accepts the site's origin only", () => {
  const at = (origin: string | null) =>
    sameOrigin(post("/x", {}, origin), `${SITE}/`)
  expect(at(SITE)).toBe(true)
  expect(at(null)).toBe(false)
  expect(at("null")).toBe(false)
  expect(at("https://evil.example.test")).toBe(false)
  expect(at("http://meet.example.test")).toBe(false)
  expect(at("https://meet.example.test.evil.test")).toBe(false)
  expect(sameOrigin(post("/x", {}), undefined)).toBe(false)
})

test("a member runs an allow-listed action as themselves", async () => {
  const { calls, run } = recorder()
  const response = await memberActionResponse(
    post("/api/me/actions/keep_recording", { name: "room-1" }),
    "keep_recording",
    member,
    { site: SITE, registry, run }
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ result: { ran: "keep_recording" } })
  expect(calls).toEqual([
    {
      name: "keep_recording",
      actor: { userId: "user-1", via: "web" },
      input: { name: "room-1" },
    },
  ])
})

test("each allow-listed action runs; anything else is 404", async () => {
  for (const name of MEETING_ACTIONS) {
    const { run } = recorder()
    const response = await memberActionResponse(
      post(`/api/me/actions/${name}`, {}),
      name,
      member,
      { site: SITE, registry, run }
    )
    expect(response.status).toBe(200)
  }
  for (const name of [
    "end_room",
    "join_as_guest",
    "join_room",
    "list_rooms",
    "record_call",
    "no_such_action",
    "__proto__",
  ]) {
    const { calls, run } = recorder()
    const response = await memberActionResponse(
      post(`/api/me/actions/${name}`, {}),
      name,
      member,
      { site: SITE, registry, run }
    )
    expect(response.status).toBe(404)
    expect(calls).toHaveLength(0)
  }
})

test("signed out gets 401 and runs nothing, keep_recording included", async () => {
  // keep_recording never looks at its actor: the session is its only gate.
  for (const name of MEETING_ACTIONS) {
    const { calls, run } = recorder()
    const response = await memberActionResponse(
      post(`/api/me/actions/${name}`, { name: "room-1" }),
      name,
      signedOut,
      { site: SITE, registry, run }
    )
    expect(response.status).toBe(401)
    expect(calls).toHaveLength(0)
  }
})

test("a foreign or missing Origin gets 403 before the session is read", async () => {
  for (const origin of [null, "https://evil.example.test", "null"]) {
    const { calls, run } = recorder()
    let asked = false
    const response = await memberActionResponse(
      post("/api/me/actions/keep_recording", { name: "room-1" }, origin),
      "keep_recording",
      async () => {
        asked = true
        return "user-1"
      },
      { site: SITE, registry, run }
    )
    expect(response.status).toBe(403)
    expect(asked).toBe(false)
    expect(calls).toHaveLength(0)
  }
})

test("an action's refusal comes back as 400 with its message", async () => {
  const response = await memberActionResponse(
    post("/api/me/actions/moderate_participant", {}),
    "moderate_participant",
    member,
    {
      site: SITE,
      registry,
      run: async () => {
        throw new Error("只有開會議室的人可以這樣做")
      },
    }
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    error: "只有開會議室的人可以這樣做",
  })
})

test("a guest runs join_as_guest with the link's secret, nothing else", async () => {
  const { calls, run } = recorder()
  const response = await guestJoinResponse(
    // A secret or action in the body is ignored: the link's secret counts.
    post("/g/s3cret/join", {
      name: "Ann",
      secret: "other",
      action: "keep_recording",
    }),
    "s3cret",
    { site: SITE, registry, run }
  )
  expect(response.status).toBe(200)
  expect(calls).toEqual([
    {
      name: "join_as_guest",
      actor: { userId: "", via: "web" },
      input: { secret: "s3cret", name: "Ann" },
    },
  ])
})

test("a guest join from another origin gets 403", async () => {
  const { calls, run } = recorder()
  const response = await guestJoinResponse(
    post("/g/s3cret/join", { name: "Ann" }, "https://evil.example.test"),
    "s3cret",
    { site: SITE, registry, run }
  )
  expect(response.status).toBe(403)
  expect(calls).toHaveLength(0)
})

test("a body over the limit gets 413 and runs nothing, chunked too", async () => {
  const big = { name: "x".repeat(MAX_BODY_BYTES) }
  const { calls, run } = recorder()
  const guest = await guestJoinResponse(post("/g/s3cret/join", big), "s3cret", {
    site: SITE,
    registry,
    run,
  })
  expect(guest.status).toBe(413)
  // No Content-Length: the stream is counted.
  const chunked = new Request(`${SITE}/api/me/actions/keep_recording`, {
    method: "POST",
    headers: { origin: SITE },
    body: new ReadableStream({
      start(controller) {
        for (let i = 0; i < 20; i++)
          controller.enqueue(new Uint8Array(1024).fill(32))
        controller.close()
      },
    }),
    duplex: "half",
  } as RequestInit)
  const member = await memberActionResponse(
    chunked,
    "keep_recording",
    async () => "user-1",
    { site: SITE, registry, run }
  )
  expect(member.status).toBe(413)
  expect(calls).toHaveLength(0)
})
