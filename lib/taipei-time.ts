// Taipei has no DST (UTC+8), so plain arithmetic gives the same text in Node
// and in every browser. Intl output differs between ICU versions, which made
// the room list fail to hydrate.
const OFFSET_MS = 8 * 60 * 60 * 1000

const pad = (n: number) => String(n).padStart(2, "0")

/** "HH:mm" in Asia/Taipei. */
export function taipeiTime(date: Date): string {
  const d = new Date(date.getTime() + OFFSET_MS)
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** "M/D HH:mm" in Asia/Taipei. */
export function taipeiDay(date: Date): string {
  const d = new Date(date.getTime() + OFFSET_MS)
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${taipeiTime(date)}`
}
