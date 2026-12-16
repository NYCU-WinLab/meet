import { errorMessage, runAction } from "@/lib/actions/define"
import { actions } from "@/lib/actions/registry"
import { serviceOf } from "@/lib/service"

// Actions for trusted services, portal above all: POST the action's input
// as JSON with "Authorization: Bearer <key>" (lib/service.ts). The service's
// name becomes the actor's service and the action names the member itself.
export const runtime = "nodejs"

export async function POST(
  request: Request,
  { params }: RouteContext<"/api/actions/[name]">
) {
  const service = serviceOf(request.headers.get("authorization"))
  if (!service) return new Response(null, { status: 401 })
  const { name } = await params
  const action = actions.find((a) => a.name === name && !a.mcpExcludedBecause)
  if (!action)
    return Response.json({ error: "no such action" }, { status: 404 })
  try {
    const input = await request.json().catch(() => ({}))
    const result = await runAction(
      action,
      { userId: "", via: "service", service },
      input
    )
    return Response.json(result)
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 400 })
  }
}
