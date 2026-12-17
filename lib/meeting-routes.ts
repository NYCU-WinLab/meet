import {
  errorMessage,
  runAction,
  type Action,
  type Actor,
} from "@/lib/actions/define"
import { actions } from "@/lib/actions/registry"
import { GUEST_JOIN_ACTION, MEETING_ACTIONS } from "@/lib/meeting-actions"

// The server side of lib/meeting-actions.ts: the routes the meeting page
// calls by action name instead of by server-action id. A route handler has
// no server-action same-origin check, so each request must come from the
// site's own origin before anything else is looked at.

type Run = (action: Action, actor: Actor, input: unknown) => Promise<unknown>

type Options = {
  /** The site's origin; BETTER_AUTH_URL, the address members open. */
  site?: string
  /** Every action; the registry, replaced in tests. */
  registry?: Action[]
  /** runAction, replaced in tests. */
  run?: Run
}

/** Whether the request's Origin is the site's own. A browser always sends
 * Origin on a POST fetch, so a missing one is refused too. */
export function sameOrigin(
  request: Request,
  site = process.env.BETTER_AUTH_URL
): boolean {
  const origin = request.headers.get("origin")
  if (!origin || !site) return false
  try {
    return new URL(origin).origin === new URL(site).origin
  } catch {
    return false
  }
}

const allowed = new Set<string>(MEETING_ACTIONS)

async function respond(
  request: Request,
  action: Action,
  actor: Actor,
  input: (body: unknown) => unknown,
  run: Run
) {
  const body: unknown = await request.json().catch(() => ({}))
  try {
    return Response.json({ result: await run(action, actor, input(body)) })
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 400 })
  }
}

/** POST /api/me/actions/<name>: one of MEETING_ACTIONS, as the signed-in
 * member. userId is the session's member, null when signed out. */
export async function memberActionResponse(
  request: Request,
  name: string,
  userId: () => Promise<string | null>,
  { site, registry = actions, run = runAction }: Options = {}
) {
  if (!sameOrigin(request, site))
    return Response.json({ error: "forbidden" }, { status: 403 })
  const id = await userId()
  if (!id) return Response.json({ error: "signed out" }, { status: 401 })
  const action = allowed.has(name)
    ? registry.find((a) => a.name === name)
    : undefined
  if (!action)
    return Response.json({ error: "no such action" }, { status: 404 })
  return respond(request, action, { userId: id, via: "web" }, (b) => b, run)
}

/** POST /g/<secret>/join: join_as_guest and nothing else. The secret in
 * the link is the check, as on the guest page; there is no member. */
export async function guestJoinResponse(
  request: Request,
  secret: string,
  { site, registry = actions, run = runAction }: Options = {}
) {
  if (!sameOrigin(request, site))
    return Response.json({ error: "forbidden" }, { status: 403 })
  const action = registry.find((a) => a.name === GUEST_JOIN_ACTION)
  if (!action)
    return Response.json({ error: "no such action" }, { status: 404 })
  return respond(
    request,
    action,
    { userId: "", via: "web" },
    // Only the name comes from the body; the secret is the link's.
    (body) => ({
      secret,
      name:
        body && typeof body === "object" && "name" in body
          ? body.name
          : undefined,
    }),
    run
  )
}
