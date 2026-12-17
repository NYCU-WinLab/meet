import { guestJoinResponse } from "@/lib/meeting-routes"

// A guest joins through their link (lib/meeting-actions.ts): the secret in
// the path is the check, as on the guest page, and join_as_guest is the
// only action it runs. Same origin only.
export const runtime = "nodejs"

export async function POST(
  request: Request,
  { params }: RouteContext<"/g/[secret]/join">
) {
  const { secret } = await params
  return guestJoinResponse(request, secret)
}
