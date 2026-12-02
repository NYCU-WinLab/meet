import { z } from "zod"

import { defineAction } from "@/lib/actions/define"
import { member, roomName } from "@/lib/actions/rooms"
import {
  dismissStanny,
  getRoom,
  inviteStanny,
  isOtherServiceRoom,
  listParticipantIdentities,
  stannyHere,
} from "@/lib/livekit"
import { memberOf } from "@/lib/participants"

// Stanny in a meeting: the lab's voice assistant listens, answers when
// someone says its name or writes it in the chat, reads the live summary
// and draws in the side panel. In a meeting it only reads, whoever asks: it
// holds no member's credential (the stanny repo, meeting mode).

/** The member must be in the room: Stanny hears everything said there. */
async function requireInRoom(userId: string, name: string) {
  const [me, room] = await Promise.all([member(userId), getRoom(name)])
  if (!room || isOtherServiceRoom(name)) throw new Error("沒有這個會議室")
  const inside = await listParticipantIdentities(name)
  if (!inside.some((identity) => memberOf(identity) === me.id))
    throw new Error("要先加入這個會議室")
  return me
}

export const inviteStannyAction = defineAction({
  name: "invite_stanny",
  title: "請小昱宏加入",
  description:
    "Brings Stanny, the lab's voice assistant, into a meeting room you are in. It listens to the room, answers when someone says its name or writes it in the chat, can read the live summary and draw in the side panel. It never changes anything for anyone in a meeting. A room that already has it is left alone.",
  kind: "mutation",
  input: z.object({ name: roomName }),
  run: async (actor, input) => {
    const me = await requireInRoom(actor.userId, input.name)
    const added = await inviteStanny(input.name, me.username ?? me.id)
    return { added, here: true }
  },
})

export const dismissStannyAction = defineAction({
  name: "dismiss_stanny",
  title: "請小昱宏離開",
  description:
    "Takes Stanny out of a meeting room you are in. It stops listening at once.",
  kind: "mutation",
  input: z.object({ name: roomName }),
  run: async (actor, input) => {
    await requireInRoom(actor.userId, input.name)
    await dismissStanny(input.name)
    return { here: false }
  },
})

export const stannyStatus = defineAction({
  name: "stanny_status",
  title: "小昱宏在不在",
  description: "Whether Stanny is in a meeting room or on its way there.",
  kind: "query",
  input: z.object({ name: roomName }),
  run: async (_actor, input) => {
    if (isOtherServiceRoom(input.name)) throw new Error("沒有這個會議室")
    return { here: await stannyHere(input.name) }
  },
})
