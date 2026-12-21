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
      <p className="text-muted-foreground">
        錄影只留在實驗室的錄影資料夾。
        <a
          href={`/cloud/connect?next=${encodeURIComponent(next)}`}
          className="text-foreground underline underline-offset-4"
        >
          連結雲端
        </a>
        之後，錄影會存進你的雲端。
      </p>
    )
  const told = group ? `分享到「${group}」頻道` : "發到你的私訊"
  if (cloud.hours === null)
    return (
      <p className="text-muted-foreground">錄影會存進你的雲端，並{told}。</p>
    )
  if (cloud.hours < 1)
    return (
      <p className="text-destructive">
        你的雲端只剩約 {cloud.hours} 小時的空間。錄影放得下會存進雲端並{told}
        ，放不下就留在實驗室的錄影資料夾，錄完會通知你。
      </p>
    )
  return (
    <p className="text-muted-foreground">
      錄影會存進你的雲端（還能存約 {cloud.hours} 小時），並{told}。
    </p>
  )
}
