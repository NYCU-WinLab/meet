import { randomBytes } from "node:crypto"

import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { getSession } from "@/lib/auth/session"
import { authorizeUrl, canLinkCloud, stateCookie } from "@/lib/cloud"
import { safeNext } from "@/lib/safe-next"

// GET /cloud/connect?next=<path>: sends the member to Keycloak to let meet
// save their recordings to their lab cloud. A random state and the PKCE verifier in a
// short-lived cookie tie the answer at /cloud/callback to this browser and
// to this member; next is where to return afterwards.
export async function GET(request: Request) {
  const next = safeNext(new URL(request.url).searchParams.get("next"))
  const session = await getSession()
  if (!session) redirect(`/sign-in?next=${encodeURIComponent(next)}`)
  if (!canLinkCloud()) redirect(next)
  const state = randomBytes(24).toString("base64url")
  const { url, verifier } = authorizeUrl(state, session.user.username)
  const cookie = stateCookie()
  ;(await cookies()).set(
    cookie.name,
    JSON.stringify({ state, verifier, user: session.user.id, next }),
    { ...cookie.options, maxAge: 600 }
  )
  redirect(url)
}
