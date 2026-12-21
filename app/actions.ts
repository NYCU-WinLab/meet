"use server"

import { errorMessage, runAction } from "@/lib/actions/define"
import { createRoomAction, endRoom } from "@/lib/actions/rooms"
import { revokeGuestLink } from "@/lib/actions/guests"
import { retryRecordingCopy } from "@/lib/actions/cloud"
import { requireActor } from "@/lib/auth/session"

// The writes a page makes, each one an action run as the signed-in member.
// Errors come back as a message for a toast, never thrown into the page.
// The meeting page and the guest page call theirs through routes instead
// (lib/meeting-actions.ts), so a tab left open across a deploy keeps working.
export async function createRoom(
  title: string | undefined,
  group?: string,
  agenda?: string[]
) {
  const actor = await requireActor("/")
  try {
    return {
      ok: true as const,
      ...(await runAction(createRoomAction, actor, { title, group, agenda })),
    }
  } catch (error) {
    return { ok: false as const, error: errorMessage(error) }
  }
}

export async function endRoomAction(name: string) {
  const actor = await requireActor("/")
  try {
    await runAction(endRoom, actor, { name })
    return { ok: true as const }
  } catch (error) {
    return { ok: false as const, error: errorMessage(error) }
  }
}

export async function revokeGuestLinkAction(id: string) {
  const actor = await requireActor("/guests")
  try {
    await runAction(revokeGuestLink, actor, { id })
    return { ok: true as const }
  } catch (error) {
    return { ok: false as const, error: errorMessage(error) }
  }
}

export async function retryCopyAction(id: string) {
  const actor = await requireActor("/recordings")
  try {
    await runAction(retryRecordingCopy, actor, { id })
    return { ok: true as const }
  } catch (error) {
    return { ok: false as const, error: errorMessage(error) }
  }
}
