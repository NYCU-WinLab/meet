import { eq } from "drizzle-orm"
import { z } from "zod"

import { defineAction } from "@/lib/actions/define"
import { db } from "@/lib/db"
import { user } from "@/lib/db/schema"
import { memberAvatar as memberAvatarFromPortal } from "@/lib/portal"

export const whoami = defineAction({
  name: "whoami",
  title: "我是誰",
  description:
    "The signed-in member: id, name (Chinese name from Keycloak), email and lab account username. Call it first to know who you act as.",
  kind: "query",
  input: z.object({}),
  run: async (actor) => {
    const [member] = await db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        username: user.username,
      })
      .from(user)
      .where(eq(user.id, actor.userId))
    if (!member) throw new Error("找不到這個成員")
    return member
  },
})

const memberId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const memberAvatar = defineAction({
  name: "member_avatar",
  title: "成員頭像",
  description:
    "One member's avatar from portal as base64 WebP with its version, or null when they have none. user_id is a meet member id, the part of their LiveKit identity before the dot.",
  kind: "query",
  input: z.object({ user_id: z.string().min(1).max(64) }),
  run: async (_actor, input) => {
    // Agents (agent-…) and guests join with identities that are not meet ids;
    // they have no avatar, and the uuid column would reject them.
    if (!memberId.test(input.user_id)) return null
    const [member] = await db
      .select({ username: user.username })
      .from(user)
      .where(eq(user.id, input.user_id))
    return member?.username ? memberAvatarFromPortal(member.username) : null
  },
  mcpExcludedBecause:
    "It returns image bytes for the chat's pictures; an agent has no use for them.",
})
