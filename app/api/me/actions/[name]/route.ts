import { getSession } from "@/lib/auth/session"
import { memberActionResponse } from "@/lib/meeting-routes"

// The meeting page's buttons, called by action name so a tab opened before
// a deploy still works after it (lib/meeting-actions.ts). Signed-in
// members only, same origin only, and only the actions in MEETING_ACTIONS.
export const runtime = "nodejs"

export async function POST(
  request: Request,
  { params }: RouteContext<"/api/me/actions/[name]">
) {
  const { name } = await params
  return memberActionResponse(
    request,
    name,
    async () => (await getSession())?.user.id ?? null
  )
}
