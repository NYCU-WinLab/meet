import type { JoinState } from "@/lib/actions/rooms"

// The meeting page outlives deploys: a tab stays open for hours, and a
// server action's id changes with every build (and rotates every 14 days),
// so an old tab's buttons would fail with "Failed to find Server Action".
// The meeting page therefore calls actions by name through two routes whose
// shape does not depend on the build:
//
// - POST /api/me/actions/<name>: a signed-in member, only the actions below.
// - POST /g/<secret>/join: a guest joining through their link.
//
// This module is what the browser imports; lib/meeting-routes.ts answers.

/** The actions the meeting page (app/r/[room]) calls. Every other name
 * answers 404 on /api/me/actions. */
export const MEETING_ACTIONS = [
  "moderate_participant",
  "keep_recording",
  "create_guest_link",
  "invite_stanny",
  "dismiss_stanny",
] as const

export type MeetingActionName = (typeof MEETING_ACTIONS)[number]

/** The one action a guest may run, with the secret in their link. */
export const GUEST_JOIN_ACTION = "join_as_guest"

/** Shown when the request itself failed rather than the action: a newer
 * build, an expired session, or the network. */
export const RELOAD_MESSAGE = "連線失敗或網站已更新，請重新整理頁面再試"

export type ActionResult<T> =
  { ok: true; result: T } | { ok: false; error: string }

async function post<T>(url: string, input: unknown): Promise<ActionResult<T>> {
  let response: Response
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      credentials: "same-origin",
      // Signed out, the proxy redirects to /sign-in; that is a failure
      // here, not a page to parse.
      redirect: "manual",
    })
  } catch {
    return { ok: false, error: RELOAD_MESSAGE }
  }
  const body: unknown = await response.json().catch(() => null)
  if (response.ok && body && typeof body === "object" && "result" in body)
    return { ok: true, result: body.result as T }
  // 400 is the action's own answer (a refusal or bad input): show it.
  if (
    response.status === 400 &&
    body &&
    typeof body === "object" &&
    "error" in body &&
    typeof body.error === "string"
  )
    return { ok: false, error: body.error }
  return { ok: false, error: RELOAD_MESSAGE }
}

/** Runs one of MEETING_ACTIONS as the signed-in member. */
export function callMeetingAction<T = unknown>(
  name: MeetingActionName,
  input: Record<string, unknown>
) {
  return post<T>(`/api/me/actions/${name}`, input)
}

/** A guest joins the room their link opens. JSON carries dates as
 * strings, so they are turned back into Dates here. */
export async function joinAsGuest(
  secret: string,
  name: string
): Promise<ActionResult<JoinState>> {
  const answer = await post<JoinState>(
    `/g/${encodeURIComponent(secret)}/join`,
    { name }
  )
  if (!answer.ok) return answer
  const state = answer.result
  if (state.state === "ready")
    return {
      ok: true,
      result: {
        ...state,
        endsAt: state.endsAt ? new Date(state.endsAt) : null,
      },
    }
  if (state.state === "early")
    return {
      ok: true,
      result: {
        ...state,
        opensAt: new Date(state.opensAt),
        startsAt: new Date(state.startsAt),
      },
    }
  return answer
}
