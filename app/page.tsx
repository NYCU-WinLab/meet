import { MeetShell } from "@/components/meet-shell"
import { PageHeader } from "@/components/page-header"
import { getCloudStatus } from "@/lib/actions/cloud"
import { runAction } from "@/lib/actions/define"
import { listGroups, listRooms } from "@/lib/actions/rooms"
import { whoami } from "@/lib/actions/users"
import { requireActor } from "@/lib/auth/session"

import { RoomList } from "./room-list"

export const dynamic = "force-dynamic"

export default async function Home() {
  const actor = await requireActor("/")
  const [{ rooms, maxRooms, scheduled }, { groups }, me, cloud] =
    await Promise.all([
      runAction(listRooms, actor, {}),
      runAction(listGroups, actor, {}).catch(() => ({ groups: [] })),
      runAction(whoami, actor, {}),
      runAction(getCloudStatus, actor, {}).catch(() => null),
    ])
  return (
    <MeetShell>
      <div className="flex flex-col gap-12">
        <PageHeader title="會議室" />
        <RoomList
          rooms={rooms}
          maxRooms={maxRooms}
          scheduled={scheduled}
          groups={groups}
          self={me.username ?? me.name}
          name={me.name}
          cloud={cloud}
        />
      </div>
    </MeetShell>
  )
}
