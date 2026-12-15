// What meet reads from portal with its API key: the lab's project groups
// (the slug files a recording under the right project, and its members
// may open that project's recordings), the bookings a member was invited
// to (they may open those recordings too) and a booking's agenda when its
// room opens.
import { agendaList, type AgendaIn } from "@/lib/agenda"

export type ProjectGroup = { name: string; label: string }

/** A group with its members' usernames, to decide who may open its
 * recordings. */
type GroupMembers = ProjectGroup & { members: string[] }

let cache: { at: number; seq: number; groups: GroupMembers[] } | null = null
/** Orders reads by when they started, even within one millisecond; `at`
 * only keeps the TTL. */
let readSeq = 0
const ttl = 5 * 60 * 1000
/** After portal fails, answer from the failure for a minute instead of
 * waiting 5 seconds on every request (a video's Range requests above all). */
let failedAt = 0
/** Fresh reads keep their own backoff, so a timed-out fresh read never makes
 * cold-cache playback, listing and search see no groups. */
let freshFailedAt = 0
/** The newest read that succeeded on each backoff channel. A failure older
 * than that must not start a backoff: portal has answered since. */
const okSeq = { groups: 0, freshGroups: 0, invites: 0, freshInvites: 0 }

export async function projectGroups(): Promise<ProjectGroup[]> {
  return (await groupsWithMembers()).map(({ name, label }) => ({ name, label }))
}

/** The usernames in each project group, by slug. */
export async function groupMembers(
  options: { fresh?: boolean } = {}
): Promise<Map<string, string[]>> {
  return new Map(
    (await groupsWithMembers(options.fresh)).map((g) => [g.name, g.members])
  )
}

async function groupsWithMembers(fresh = false): Promise<GroupMembers[]> {
  if (!fresh && cache && Date.now() - cache.at < ttl) return cache.groups
  const key = process.env.PORTAL_API_KEY
  if (!key) return []
  if (Date.now() - (fresh ? freshFailedAt : failedAt) < 60_000)
    throw new Error("portal 剛才沒有回應")
  const seq = ++readSeq
  const channel = fresh ? "freshGroups" : "groups"
  try {
    const groups = await fetchGroups(key, seq)
    okSeq[channel] = Math.max(okSeq[channel], seq)
    return groups
  } catch (error) {
    if (okSeq[channel] < seq) {
      if (fresh) freshFailedAt = Date.now()
      else failedAt = Date.now()
    }
    throw error
  }
}

async function fetchGroups(key: string, seq: number): Promise<GroupMembers[]> {
  const startedAt = Date.now()
  const response = await fetch(
    "https://portal.winlab.tw/api/actions/list_project_groups",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    }
  )
  if (!response.ok) throw new Error(`portal ${response.status}`)
  const data = (await response.json()) as {
    groups: (ProjectGroup & { members?: { username?: string | null }[] })[]
  }
  const groups = data.groups
    .map(({ name, label, members }) => ({
      name,
      label,
      members: (members ?? []).flatMap((m) => (m.username ? [m.username] : [])),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, "zh-TW"))
  // A slow response that started before the cached one must not restore
  // what a newer read already saw removed.
  if (!cache || cache.seq < seq) cache = { at: startedAt, seq, groups }
  return groups
}

const invites = new Map<
  string,
  { at: number; seq: number; bookings: string[] }
>()
const inviteTtl = 60 * 1000
/** Its own backoff: a failing invite lookup never blocks the groups. */
let invitesFailedAt = 0
let freshInvitesFailedAt = 0

/** The booking ids (room-booking-…) whose attendees list this username;
 * throws when portal does not answer within 5 seconds. `fresh` skips the
 * cache for a decision a later revocation cannot take back. */
export async function invitedBookings(
  username: string,
  options: { fresh?: boolean } = {}
): Promise<string[]> {
  const cached = invites.get(username)
  if (!options.fresh && cached && Date.now() - cached.at < inviteTtl)
    return cached.bookings
  const key = process.env.PORTAL_API_KEY
  if (!key) return []
  if (
    Date.now() - (options.fresh ? freshInvitesFailedAt : invitesFailedAt) <
    60_000
  )
    throw new Error("portal 剛才沒有回應")
  const startedAt = Date.now()
  const seq = ++readSeq
  const channel = options.fresh ? "freshInvites" : "invites"
  try {
    const response = await fetch(
      "https://portal.winlab.tw/api/actions/list_invited_bookings",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ username }),
        signal: AbortSignal.timeout(5000),
      }
    )
    if (!response.ok) throw new Error(`portal ${response.status}`)
    const data = (await response.json()) as { bookings?: unknown }
    const bookings = Array.isArray(data.bookings)
      ? data.bookings.filter((b): b is string => typeof b === "string")
      : []
    const latest = invites.get(username)
    if (!latest || latest.seq < seq)
      invites.set(username, { at: startedAt, seq, bookings })
    okSeq[channel] = Math.max(okSeq[channel], seq)
    return bookings
  } catch (error) {
    if (okSeq[channel] < seq) {
      if (options.fresh) freshInvitesFailedAt = Date.now()
      else invitesFailedAt = Date.now()
    }
    throw error
  }
}

export type BookingAgenda = {
  status: "booked" | "cancelled"
  items: AgendaIn[]
}

/** A booking's agenda as portal has it now, or null when portal does not
 * answer within 5 seconds; the caller keeps what it stored. */
export async function bookingAgenda(
  booking: string
): Promise<BookingAgenda | null> {
  const key = process.env.PORTAL_API_KEY
  if (!key) return null
  try {
    const response = await fetch(
      "https://portal.winlab.tw/api/actions/get_booking_agenda",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ booking }),
        signal: AbortSignal.timeout(5000),
      }
    )
    if (!response.ok) return null
    const data = (await response.json()) as {
      status?: unknown
      items?: { text?: unknown; source?: unknown; url?: unknown }[]
    }
    const items = agendaList.safeParse(
      (data.items ?? []).map((item) => ({
        text: String(item.text ?? "").slice(0, 200),
        source: item.source === "issue" ? "issue" : "booking",
        ...(typeof item.url === "string" ? { url: item.url } : {}),
      }))
    )
    if (!items.success) return null
    return {
      status: data.status === "cancelled" ? "cancelled" : "booked",
      items: items.data,
    }
  } catch {
    return null
  }
}

export type Avatar = { contentType: string; version: string; base64: string }

/** Avatars by username for 10 minutes, a miss included, so a busy chat asks
 * portal once per member. */
const avatars = new Map<string, { at: number; avatar: Avatar | null }>()
const avatarTtl = 10 * 60 * 1000

/** A member's small avatar from portal, or null when they have none or
 * portal does not answer within 3 seconds. */
export async function memberAvatar(username: string): Promise<Avatar | null> {
  const hit = avatars.get(username)
  if (hit && Date.now() - hit.at < avatarTtl) return hit.avatar
  const key = process.env.PORTAL_API_KEY
  if (!key) return null
  try {
    const response = await fetch(
      "https://portal.winlab.tw/api/actions/get_member_avatar",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ username, size: "small" }),
        signal: AbortSignal.timeout(3000),
      }
    )
    if (!response.ok) return null
    const data = (await response.json()) as Partial<Avatar> | null
    const avatar =
      data && data.base64 && data.version
        ? {
            contentType: data.contentType ?? "image/webp",
            version: data.version,
            base64: data.base64,
          }
        : null
    avatars.set(username, { at: Date.now(), avatar })
    return avatar
  } catch {
    return null
  }
}

/**
 * Hands one LiveKit webhook about a portal chat call (room `call_<id>`) to
 * portal, body and signature untouched: LiveKit's one webhook URL is
 * meet's. Portal checks the signature with the same LiveKit key. Throws when
 * portal does not take it within 5 seconds; portal also compares its open
 * calls with LiveKit every 10 seconds.
 */
export async function forwardCallEvent(body: string, authorization: string) {
  const base = process.env.PORTAL_URL ?? "https://portal.winlab.tw"
  const response = await fetch(`${base}/api/chat/calls/webhook`, {
    method: "POST",
    headers: { authorization, "content-type": "application/webhook+json" },
    body,
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error(`portal ${response.status}`)
}
