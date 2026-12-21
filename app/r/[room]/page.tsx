import Link from "next/link"

import { MeetShell } from "@/components/meet-shell"
import { StatusPage } from "@/components/status-page"
import { buttonVariants } from "@/components/ui/button"
import { RecordingBadge } from "@/components/recording-badge"
import { getCloudStatus } from "@/lib/actions/cloud"
import { runAction } from "@/lib/actions/define"
import { FULL_MESSAGE, joinRoom, listGroups } from "@/lib/actions/rooms"
import { requireActor } from "@/lib/auth/session"

import { Room } from "./lobby"
import { CONTROLS_SLOT } from "./meeting"

export const dynamic = "force-dynamic"

const when = new Intl.DateTimeFormat("zh-TW", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Taipei",
})

/** About how long the meeting still runs: until its booking ends, or an
 * hour for a room opened on the spot. */
function hoursLeft(endsAt: Date | null) {
  return endsAt ? Math.max(1, (endsAt.getTime() - Date.now()) / 3600_000) : 1
}

export default async function RoomPage({ params }: PageProps<"/r/[room]">) {
  const { room } = await params
  const actor = await requireActor(`/r/${room}`)

  let joined
  try {
    joined = await runAction(joinRoom, actor, { name: room })
  } catch {
    return (
      <MeetShell layout="spotlight" live={false}>
        <StatusPage
          title="沒有這個會議室"
          action={
            <Link href="/" prefetch className={buttonVariants()}>
              回到會議室列表
            </Link>
          }
        />
      </MeetShell>
    )
  }

  if (joined.state !== "ready") {
    return (
      <MeetShell layout="spotlight" live={false}>
        <StatusPage
          title={
            joined.state === "early"
              ? `${joined.title} ${when.format(joined.startsAt)} 開始，${when.format(joined.opensAt)} 起可進入`
              : joined.state === "full"
                ? `${joined.title} 還不能開始：${FULL_MESSAGE}`
                : `${joined.title} 已結束`
          }
          action={
            <Link href="/" prefetch className={buttonVariants()}>
              回到會議室列表
            </Link>
          }
        />
      </MeetShell>
    )
  }

  // The opener sees, before going in, where the recording goes.
  const [cloud, groups] = joined.host
    ? await Promise.all([
        runAction(getCloudStatus, actor, {}).catch(() => null),
        joined.group
          ? runAction(listGroups, actor, {}).then(
              (r) => r.groups,
              () => []
            )
          : [],
      ])
    : [null, []]
  const group = joined.group
    ? (groups.find((g) => g.name === joined.group)?.label ?? joined.group)
    : null

  return (
    <MeetShell
      layout="wide"
      live={false}
      footer={false}
      topRight={
        <div id={CONTROLS_SLOT} className="hidden items-center gap-3 md:flex" />
      }
      page={{ label: joined.title, href: `/r/${room}`, tip: "" }}
    >
      <Room
        title={joined.title}
        serverUrl={joined.serverUrl}
        token={joined.token}
        endsAt={joined.endsAt}
        host={joined.host ?? false}
        note={
          <RecordingBadge
            cloud={cloud}
            group={group}
            hours={hoursLeft(joined.endsAt)}
            next={`/r/${room}`}
          />
        }
        invite
      />
    </MeetShell>
  )
}
