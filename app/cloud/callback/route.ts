import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { linkCloud } from "@/lib/actions/cloud"
import { errorMessage, runAction } from "@/lib/actions/define"
import { getSession } from "@/lib/auth/session"
import { stateCookie } from "@/lib/cloud"
import { safeNext } from "@/lib/safe-next"

// GET /cloud/callback?code=&state=: Keycloak's answer. The state must match
// the cookie /cloud/connect set in this browser, for the member signed in
// now; then the code and the saved verifier become the member's tokens
// (link_cloud) and the member goes back.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const jar = await cookies()
  const cookie = stateCookie()
  let saved: {
    state?: string
    verifier?: string
    user?: string
    next?: string
  } = {}
  try {
    saved = JSON.parse(jar.get(cookie.name)?.value ?? "{}") ?? {}
  } catch {}
  // Cleared with the same flags it was set with: a __Host- cookie only
  // takes a Secure answer.
  jar.set(cookie.name, "", { ...cookie.options, maxAge: 0 })
  const { state, verifier, user, next } = saved
  const session = await getSession()
  if (!session) redirect("/sign-in")
  const back = safeNext(next)
  const fail = (reason: string) =>
    redirect(
      `${back}${back.includes("?") ? "&" : "?"}cloud=${encodeURIComponent(reason)}`
    )
  if (
    !state ||
    !verifier ||
    state !== params.get("state") ||
    user !== session.user.id
  )
    fail("連結逾時，請再試一次")
  const code = params.get("code")
  if (!code) fail("沒有授權雲端檔案")
  let problem: string | null = null
  try {
    await runAction(
      linkCloud,
      { userId: session.user.id, via: "web" },
      { code, verifier }
    )
  } catch (error) {
    problem = errorMessage(error)
  }
  if (problem) fail(problem)
  redirect(back)
}
