import type { CloudStatus } from "@/lib/actions/cloud"

// Says, before a meeting, where its recording goes (portal issue 721): the
// opener's own cloud and which channel hears of it, how much fits, or that
// it stays in the lab's recording folder until the cloud is linked.
export function CloudNote({
  cloud,
  group,
  next,
}: {
  cloud: CloudStatus | null
  /** The project's name, or null for the opener alone. */
  group: string | null
  /** Where linking comes back to. */
  next: string
}) {
  if (!cloud || (!cloud.linked && !cloud.available)) return null
  if (!cloud.linked)
    return (
      <a
        href={`/cloud/connect?next=${encodeURIComponent(next)}`}
        className="self-start underline underline-offset-4"
      >
        把錄影存進雲端
      </a>
    )
  const told = group ? `錄影分享到「${group}」頻道` : "錄影發到你的私訊"
  if (cloud.hours === null)
    return <p className="text-muted-foreground">{told}</p>
  return (
    <p
      className={cloud.hours < 1 ? "text-destructive" : "text-muted-foreground"}
    >
      {told}，雲端剩約 {cloud.hours} 小時
    </p>
  )
}
