import { Badge, badgeVariants } from "@/components/ui/badge"
import type { CloudStatus } from "@/lib/actions/cloud"

/** Whether the cloud has less room than a recording of hours is likely to
 * take (0.8 GB an hour). Unknown room is not low. */
export function lowOn(cloud: CloudStatus | null, hours: number) {
  return !!cloud?.linked && cloud.hours !== null && cloud.hours < hours
}

// Where the meeting's recording goes, as a status beside the join button
// (portal issue 721): the project it is shared with, or the opener alone,
// and the room left only when it may not fit. Without a link, the link.
export function RecordingBadge({
  cloud,
  group,
  hours,
  next,
}: {
  cloud: CloudStatus | null
  /** The project's name, or null for the opener alone. */
  group: string | null
  /** About how long the meeting runs. */
  hours: number
  /** Where linking comes back to. */
  next: string
}) {
  if (!cloud || (!cloud.linked && !cloud.available)) return null
  if (!cloud.linked)
    return (
      <a
        href={`/cloud/connect?next=${encodeURIComponent(next)}`}
        className={badgeVariants({ variant: "outline" })}
      >
        連結雲端
      </a>
    )
  const to = `錄影：${group ?? "只給自己"}`
  return lowOn(cloud, hours) ? (
    <Badge variant="warning">
      {to}，雲端剩 {cloud.hours} 小時
    </Badge>
  ) : (
    <Badge variant="outline">{to}</Badge>
  )
}
