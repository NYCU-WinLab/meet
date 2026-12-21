import { afterAll, beforeAll, describe, expect, test } from "bun:test"

// lib/cloud.ts against a stand-in Keycloak, portal and file service, and
// the copy rules in lib/recording-copy.ts (portal issue 721).

const jwt = (claims: object) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`

let tokenAnswer: { status: number; body: object } = { status: 200, body: {} }
let portalStatus = 200
const tus = new Map<string, { size: number; bytes: Buffer }>()
/** At most this many bytes per PATCH, as a connection that drops would. */
let patchLimit = Infinity

let server: ReturnType<typeof Bun.serve>
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.endsWith("/token"))
        return Response.json(tokenAnswer.body, { status: tokenAnswer.status })
      if (url.pathname.startsWith("/api/actions/"))
        return Response.json(
          portalStatus === 200 ? { ok: true } : { error: "不行" },
          { status: portalStatus }
        )
      const id = url.pathname.split("/uploads/")[1]
      if (request.headers.get("authorization") !== "Bearer ticket")
        return new Response(null, { status: 401 })
      if (request.method === "POST") {
        tus.set("up1", {
          size: Number(request.headers.get("upload-length")),
          bytes: Buffer.alloc(0),
        })
        return new Response(null, { status: 201 })
      }
      const upload = tus.get(id)
      if (!upload) return new Response(null, { status: 404 })
      if (request.method === "HEAD")
        return new Response(null, {
          headers: { "upload-offset": String(upload.bytes.length) },
        })
      if (Number(request.headers.get("upload-offset")) !== upload.bytes.length)
        return new Response(null, { status: 409 })
      const body = Buffer.from(await request.arrayBuffer())
      upload.bytes = Buffer.concat([
        upload.bytes,
        body.subarray(0, Math.min(body.length, patchLimit)),
      ])
      return new Response(null, {
        status: 204,
        headers: { "upload-offset": String(upload.bytes.length) },
      })
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  process.env.KEYCLOAK_ISSUER = `${base}/realms/winlab`
  process.env.PORTAL_URL = base
  process.env.CLOUD_CLIENT_ID = "meet"
  process.env.CLOUD_CLIENT_SECRET = "secret"
  process.env.BETTER_AUTH_URL = "https://meet.test"
})
afterAll(() => server.stop(true))

const cloud = () => import("@/lib/cloud")

describe("the member's consent", () => {
  const good = {
    access_token: jwt({ sub: "s1" }),
    refresh_token: jwt({ typ: "Offline" }),
    scope: "openid portal-cloud offline_access",
  }

  test("asks for the cloud and offline access, with PKCE", async () => {
    const { authorizeUrl } = await cloud()
    const url = new URL(authorizeUrl("st").url)
    expect(url.searchParams.get("scope")).toBe(
      "openid portal-cloud offline_access"
    )
    expect(url.searchParams.get("code_challenge_method")).toBe("S256")
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://meet.test/cloud/callback"
    )
  })

  test("offers the member's own account, when it has a username", async () => {
    const { authorizeUrl } = await cloud()
    const hint = (username?: string | null) =>
      new URL(authorizeUrl("st", username).url).searchParams.get("login_hint")
    expect(hint("alice")).toBe("alice")
    expect(hint(null)).toBeNull()
  })

  test("keeps an offline token for the cloud", async () => {
    const { exchangeCode } = await cloud()
    tokenAnswer = { status: 200, body: good }
    const token = await exchangeCode("c", "v")
    expect(token.sub).toBe("s1")
  })

  test("refuses a consent without the cloud or without offline access", async () => {
    const { exchangeCode, TokenRevoked } = await cloud()
    for (const body of [
      { ...good, scope: "openid offline_access" },
      { ...good, scope: "openid portal-cloud" },
      { ...good, refresh_token: jwt({ typ: "Refresh" }) },
    ]) {
      tokenAnswer = { status: 200, body }
      expect(exchangeCode("c", "v")).rejects.toBeInstanceOf(TokenRevoked)
    }
  })

  test("a refused offline token is a gone link; a broken Keycloak is not", async () => {
    const { refreshToken, TokenRevoked } = await cloud()
    tokenAnswer = { status: 400, body: { error: "invalid_grant" } }
    expect(refreshToken("r")).rejects.toBeInstanceOf(TokenRevoked)
    tokenAnswer = { status: 400, body: { error: "invalid_client" } }
    const error = await refreshToken("r").catch((e) => e)
    expect(error).not.toBeInstanceOf(TokenRevoked)
    tokenAnswer = { status: 502, body: {} }
    expect(
      await refreshToken("r").catch((e) => e instanceof TokenRevoked)
    ).toBe(false)
  })
})

describe("portal calls", () => {
  test("401 ends the link, 403 is meet's setup, 400 is a refusal", async () => {
    const { cloudUsage, TokenRevoked, CloudRefused } = await cloud()
    portalStatus = 401
    expect(cloudUsage("a")).rejects.toBeInstanceOf(TokenRevoked)
    portalStatus = 403
    const forbidden = await cloudUsage("a").catch((e) => e)
    expect(forbidden).not.toBeInstanceOf(TokenRevoked)
    expect(forbidden).not.toBeInstanceOf(CloudRefused)
    portalStatus = 400
    expect(cloudUsage("a")).rejects.toBeInstanceOf(CloudRefused)
    portalStatus = 200
  })
})

describe("sending the bytes", () => {
  const data = Buffer.from("0123456789abcdefghij")
  const open = async (at: number) =>
    new Response(data.subarray(at)).body as ReadableStream<Uint8Array>

  test("creates the upload, then goes on from where it stopped", async () => {
    const { sendBytes } = await cloud()
    tus.clear()
    patchLimit = 7
    const ticket = {
      url: `http://127.0.0.1:${server.port}/uploads`,
      ticket: "ticket",
    }
    let offset = 0
    let rounds = 0
    while (offset < data.length) {
      offset = await sendBytes(ticket, "up1", data.length, open)
      rounds++
    }
    expect(rounds).toBe(3)
    expect(tus.get("up1")!.bytes.equals(data)).toBe(true)
    // Done: nothing more is sent.
    expect(await sendBytes(ticket, "up1", data.length, open)).toBe(20)
    patchLimit = Infinity
  })

  test("a stream with no bytes for a while fails", async () => {
    const { idleGuard } = await cloud()
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]))
      },
    })
    const abort = new AbortController()
    const reader = idleGuard(stalled, 50, abort).getReader()
    expect((await reader.read()).value).toEqual(new Uint8Array([1]))
    expect(reader.read()).rejects.toThrow("no bytes")
    await Bun.sleep(80)
    expect(abort.signal.aborted).toBe(true)
  })
})

describe("copy rules", () => {
  const at = (s: string) => new Date(`2026-12-21T${s}Z`)
  const filed = at("01:00:00")

  test("waits for the mp4 that holds the subtitles", async () => {
    const { settled } = await import("@/lib/recording-copy")
    const now = at("02:00:00").getTime()
    const mp4 = { name: "s.mp4", bytes: 9, modified: at("01:05:00") }
    const srt = { name: "s.srt", bytes: 1, modified: at("01:10:00") }
    expect(settled([mp4], "s", filed, now)).toBeNull()
    expect(settled([mp4, srt], "s", filed, now)).toBeNull()
    const muxed = { ...mp4, modified: at("01:10:20") }
    expect(settled([muxed, srt], "s", filed, now)).toEqual(muxed)
    // No subtitles came: hours later it is taken as it is.
    expect(settled([mp4], "s", filed, at("08:01:00").getTime())).toEqual(mp4)
    expect(
      settled([{ ...mp4, bytes: 0 }], "s", filed, at("09:00:00").getTime())
    ).toBeNull()
  })

  test("names the file by the Taipei day and a clean title", async () => {
    const { cloudName } = await import("@/lib/recording-copy")
    expect(cloudName("週會 a/b\\c\u200b", at("17:00:00"))).toBe(
      "2026-12-22 週會 a b c.mp4"
    )
    expect(cloudName("  ", at("01:00:00"))).toBe("2026-12-21 會議.mp4")
  })

  test("tries again later and later, at most 6 hours", async () => {
    const { backoff } = await import("@/lib/recording-copy")
    expect(backoff(1)).toBe(5 * 60_000)
    expect(backoff(2)).toBe(10 * 60_000)
    expect(backoff(30)).toBe(6 * 3600_000)
  })
})
