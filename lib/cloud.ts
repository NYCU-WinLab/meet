import { createHash, randomBytes } from "node:crypto"

// The lab's own cloud (portal.winlab.tw/cloud), reached as the member who
// linked it (portal issue 721). Meet is a portal /developers application on
// Keycloak, confidential (CLOUD_CLIENT_ID and CLOUD_CLIENT_SECRET), with the
// scope cloud and offline_access: a recording ends and is copied hours after
// the room opened, when the opener has long left. The member consents once;
// revoking the consent ends the offline token. Meet holds no key to the file
// service, and the portal checks the member's own space and access.

const issuer = () => process.env.KEYCLOAK_ISSUER!.replace(/\/$/, "")
const portal = () =>
  (process.env.PORTAL_URL ?? "https://portal.winlab.tw").replace(/\/$/, "")
const site = () => (process.env.BETTER_AUTH_URL ?? "").replace(/\/$/, "")

export const canLinkCloud = () =>
  !!process.env.CLOUD_CLIENT_ID &&
  !!process.env.CLOUD_CLIENT_SECRET &&
  !!process.env.KEYCLOAK_ISSUER

function client() {
  if (!canLinkCloud()) throw new Error("雲端連結還沒設定")
  return {
    id: process.env.CLOUD_CLIENT_ID!,
    secret: process.env.CLOUD_CLIENT_SECRET!,
    redirectUri: `${site()}/cloud/callback`,
  }
}

/** A PKCE verifier and where to send the member to consent with it. The
 * username only fills in Keycloak's sign-in form: a browser signed in as
 * someone else skips the form, and link_cloud refuses that account. */
export function authorizeUrl(state: string, username?: string | null) {
  const { id, redirectUri } = client()
  const verifier = randomBytes(32).toString("base64url")
  const query = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: redirectUri,
    scope: "openid portal-cloud offline_access",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  })
  if (username) query.set("login_hint", username)
  return {
    verifier,
    url: `${issuer()}/protocol/openid-connect/auth?${query}`,
  }
}

/** The cookie that carries the state and verifier. On an https site a
 * __Host- cookie, which another *.winlab.tw site cannot set for this host. */
export function stateCookie() {
  const secure = site().startsWith("https://")
  return {
    name: secure ? "__Host-cloud_state" : "cloud_state",
    options: {
      httpOnly: true,
      secure,
      sameSite: "lax" as const,
      path: "/",
    },
  }
}

/** Keycloak refused the code or the offline token, or the portal refused
 * the token: the link is gone (revoked, scope withdrawn, left the lab),
 * unlike a timeout or a server error. */
export class TokenRevoked extends Error {
  constructor(message = "雲端連結已失效，請重新連結") {
    super(message)
  }
}

export type CloudToken = {
  accessToken: string
  /** The offline token: lasts until the member revokes it or leaves it
   * unused for the realm's offline idle time. */
  refreshToken: string
  /** The Keycloak account the member consented with. */
  sub: string
}

/** The claims of a token from Keycloak's own token endpoint, over TLS: read
 * for the sub only; the portal verifies the signature on every call. */
function claimsOf(jwt: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString())
  } catch {
    throw new Error("Keycloak token is not a JWT")
  }
}

async function token(params: Record<string, string>): Promise<CloudToken> {
  const { id, secret, redirectUri } = client()
  const response = await fetch(`${issuer()}/protocol/openid-connect/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`,
    },
    body: new URLSearchParams({ ...params, redirect_uri: redirectUri }),
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 400) {
    // invalid_grant: a code or offline token Keycloak no longer takes.
    // Anything else (invalid_client) is meet's own setup.
    const answer = (await response.json().catch(() => null)) as {
      error?: string
    } | null
    if (answer?.error === "invalid_grant")
      throw new TokenRevoked(`Keycloak token failed: ${answer.error}`)
  }
  if (!response.ok) throw new Error(`Keycloak token failed: ${response.status}`)
  const body = (await response.json()) as {
    access_token?: string
    refresh_token?: string
    scope?: string
  }
  if (!body.access_token || !body.refresh_token)
    throw new Error("Keycloak token answer is missing fields")
  // The member may have unticked a scope on the consent page.
  const scopes = String(body.scope ?? "").split(" ")
  if (!scopes.includes("portal-cloud"))
    throw new TokenRevoked("沒有授權雲端檔案")
  if (!scopes.includes("offline_access"))
    throw new TokenRevoked("沒有授權離線存取，錄完就存不進雲端")
  if (claimsOf(body.refresh_token).typ !== "Offline")
    throw new TokenRevoked("Keycloak 沒有給離線存取")
  const sub = claimsOf(body.access_token).sub
  if (typeof sub !== "string") throw new Error("Keycloak token has no sub")
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    sub,
  }
}

export const exchangeCode = (code: string, verifier: string) =>
  token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
  })

export const refreshToken = (refresh: string) =>
  token({ grant_type: "refresh_token", refresh_token: refresh })

/** Ends the member's offline session at Keycloak. Best effort: the row is
 * gone either way. */
export async function revokeToken(refresh: string) {
  const { id, secret } = client()
  await fetch(`${issuer()}/protocol/openid-connect/revoke`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      token: refresh,
      token_type_hint: "refresh_token",
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
}

/** The only portal actions meet calls: the member's room, their folder for
 * recordings, an upload and its result, and the card that tells the
 * project. The portal enforces its own list; this one keeps meet to it. */
export const CLOUD_CALLS = [
  "get_my_cloud_usage",
  "list_files",
  "create_folder",
  "start_file_upload",
  "renew_file_upload",
  "get_file_upload",
  "share_recording_to_chat",
] as const
type Call = (typeof CLOUD_CALLS)[number]

/** The portal said no in words (a folder that is full, a channel they are
 * not in): not a broken link and not worth trying again as is. */
export class CloudRefused extends Error {}

async function call<T>(
  accessToken: string,
  name: Call,
  input: object
): Promise<T> {
  if (!CLOUD_CALLS.includes(name)) throw new Error(`not a cloud call: ${name}`)
  const response = await fetch(`${portal()}/api/actions/${name}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null)
  if (!response || response.status >= 500)
    throw new Error(`portal ${name}: ${response?.status ?? "no answer"}`)
  const body = (await response.json().catch(() => null)) as {
    error?: string
  } | null
  // 401: the token itself is refused (revoked, expired, left the lab). A
  // 403 is a permission meet lacks: a setup to fix, tried again later.
  if (response.status === 401) throw new TokenRevoked()
  if (response.status === 403)
    throw new Error(`portal ${name}: 403 ${body?.error ?? ""}`)
  if (!response.ok) throw new CloudRefused(body?.error ?? `portal ${name}`)
  return body as T
}

export type CloudUsage = {
  stored: number
  limit: number
  /** What one more upload may take now. */
  available: number
  max_file: number
}

export const cloudUsage = (accessToken: string) =>
  call<CloudUsage>(accessToken, "get_my_cloud_usage", {})

const FOLDER = "Meet 錄影"

/** The member's folder for recordings, at the top of their own files;
 * made the first time. */
export async function recordingsFolder(accessToken: string) {
  const { entries } = await call<{
    entries: { id: string; name: string; kind: string }[]
  }>(accessToken, "list_files", { folder_id: null })
  const found = entries.find((e) => e.kind === "folder" && e.name === FOLDER)
  if (found) return found.id
  const made = await call<{ id: string }>(accessToken, "create_folder", {
    name: FOLDER,
    folder_id: null,
  })
  return made.id
}

export type UploadTicket = { url: string; ticket: string }

export const startUpload = (
  accessToken: string,
  input: { folder_id: string; name: string; size: number }
) =>
  call<UploadTicket & { upload_id: string }>(
    accessToken,
    "start_file_upload",
    input
  )

export const renewUpload = (accessToken: string, uploadId: string) =>
  call<UploadTicket>(accessToken, "renew_file_upload", {
    upload_id: uploadId,
  })

export type UploadState =
  | { state: "open"; size: number }
  | { state: "gone" }
  | {
      state: "done"
      file: { id: string; name: string; size: number; sha256: string }
    }

export const uploadState = (accessToken: string, uploadId: string) =>
  call<UploadState>(accessToken, "get_file_upload", { upload_id: uploadId })

export type NotKept = "no_space" | "too_large" | "no_link"

/** Tells the opener: a card of the file in the project's channel (shared
 * with the project to read) or in their own dm, or, with a reason, a note
 * to themselves and a mail. The portal writes the words. */
export const tellOpener = (
  accessToken: string,
  input: {
    id?: string
    group?: string
    reason?: NotKept
    title: string
    client_ref: string
  }
) =>
  call<{ channel_id: string; message_id: string }>(
    accessToken,
    "share_recording_to_chat",
    input
  )

/** A stream that errors when no bytes come for ms, so a stalled transfer
 * ends instead of holding the copier for ever. */
export function idleGuard(
  stream: ReadableStream<Uint8Array>,
  ms: number,
  abort?: AbortController
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (controller: TransformStreamDefaultController<Uint8Array>) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const error = new Error(`no bytes for ${ms / 1000} s`)
      abort?.abort(error)
      controller.error(error)
    }, ms)
  }
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start: arm,
      transform(chunk, controller) {
        arm(controller)
        controller.enqueue(chunk)
      },
      // The body is sent; the answer must come within ms too.
      flush() {
        clearTimeout(timer)
        if (abort) {
          const late = setTimeout(() => abort.abort(new Error("no answer")), ms)
          late.unref?.()
        }
      },
    })
  )
}

const IDLE_MS = 120_000

/** Sends bytes from offset on to a tus upload the portal's file service
 * holds: creates it first when it does not exist yet. Returns the offset
 * the service now has. */
export async function sendBytes(
  ticket: UploadTicket,
  uploadId: string,
  size: number,
  open: (
    offset: number,
    signal: AbortSignal
  ) => Promise<ReadableStream<Uint8Array>>
) {
  const auth = {
    "tus-resumable": "1.0.0",
    authorization: `Bearer ${ticket.ticket}`,
  }
  const at = `${ticket.url}/${uploadId}`
  const short = () => AbortSignal.timeout(30_000)
  let head = await fetch(at, { method: "HEAD", headers: auth, signal: short() })
  if (head.status === 404) {
    const made = await fetch(ticket.url, {
      method: "POST",
      headers: { ...auth, "upload-length": String(size) },
      signal: short(),
    })
    if (made.status !== 201) throw new Error(`tus create ${made.status}`)
    head = await fetch(at, { method: "HEAD", headers: auth, signal: short() })
  }
  if (!head.ok) throw new Error(`tus head ${head.status}`)
  const offset = Number(head.headers.get("upload-offset") ?? "0")
  if (offset >= size) return offset
  const abort = new AbortController()
  const patch = await fetch(at, {
    method: "PATCH",
    signal: abort.signal,
    headers: {
      ...auth,
      "upload-offset": String(offset),
      "content-type": "application/offset+octet-stream",
    },
    body: idleGuard(await open(offset, abort.signal), IDLE_MS, abort),
    // @ts-expect-error Node's fetch needs this to stream a request body.
    duplex: "half",
  })
  if (patch.status !== 204) throw new Error(`tus patch ${patch.status}`)
  return Number(patch.headers.get("upload-offset") ?? "0")
}
