// When and how a finished recording is copied into its opener's cloud
// (portal issue 721): the rules alone, without the database, so they are
// tested on their own. lib/actions/cloud.ts does the copying.

/** About the most a recording takes an hour (measured: p95 0.67 GB/h). */
export const BYTES_PER_HOUR = 0.8e9

const LATE_MS = 7 * 3600_000

/** The file name in the member's cloud: the day, then the title. */
export function cloudName(title: string, startedAt: Date) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
  }).format(startedAt)
  const clean = title
    .replace(/[\p{Cc}\p{Cf}/\\]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
  return `${day} ${clean || "會議"}.mp4`
}

/** The egress uploader puts the mp4 up, then the subtitles, then the mp4
 * again with the subtitles inside. It is final once the mp4 is newer than
 * the subtitles, or hours later when no subtitles came. */
export function settled(
  files: { name: string; bytes: number; modified: Date | null }[],
  stem: string,
  filedAt: Date,
  now: number
) {
  const mp4 = files.find((f) => f.name === `${stem}.mp4`)
  if (!mp4 || mp4.bytes === 0) return null
  const srt = files.find((f) => f.name === `${stem}.srt`)
  if (srt?.modified && mp4.modified && mp4.modified > srt.modified) return mp4
  if (now - filedAt.getTime() > LATE_MS) return mp4
  return null
}

/** Wait before the next try: 5 minutes, doubling, at most 6 hours. */
export const backoff = (attempts: number) =>
  Math.min(5 * 60_000 * 2 ** Math.max(0, attempts - 1), 6 * 3600_000)
