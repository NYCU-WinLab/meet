// When a recording stops by itself, worked out from what is known about its
// room. Pure: lib/recording-watch.ts gathers the facts and acts on the
// answer, and the meeting page reads the notice from the room's metadata.

/** Why a recording stops: nobody is in the room, nobody has spoken or
 * shared a screen for a long time, or it reached the longest allowed. */
export type StopReason = "empty" | "quiet" | "max"

/** What the people in the room are told, kept in the room's metadata so a
 * page opened later shows it too. */
export type RecordingNotice = {
  state: "warning" | "stopped"
  reason: StopReason
  /** When it stops, or when it stopped, in ms. */
  at: number
  /** The limit that was reached, in minutes. */
  minutes: number
}

export type Limits = {
  /** Minutes without a member before the recording stops. */
  empty: number
  /** Minutes without speech or a shared screen before the warning. */
  quiet: number
  /** Minutes between a warning and the stop. */
  warn: number
  /** The longest one recording runs, in minutes. */
  max: number
}

const minutes = (value: string | undefined, fallback: number) => {
  const number = Number(value)
  return value?.trim() && Number.isFinite(number) && number > 0
    ? number
    : fallback
}

export const limitsFrom = (
  env: Record<string, string | undefined>
): Limits => ({
  empty: minutes(env.RECORDING_EMPTY_MINUTES, 5),
  quiet: minutes(env.RECORDING_QUIET_MINUTES, 15),
  warn: minutes(env.RECORDING_WARN_MINUTES, 5),
  max: minutes(env.RECORDING_MAX_MINUTES, 480),
})

export type Facts = {
  now: number
  startedAt: number
  /** Since when no member has been in the room; null while one is. */
  emptySince: number | null
  /** The last speech, shared screen or press of "keep recording"; null when nobody can tell
   * (the summary service is down), and then quiet never stops anything. */
  activeAt: number | null
  /** The warning the room is showing, if any. */
  warning: RecordingNotice | null
}

export type Verdict =
  | { do: "nothing" }
  | { do: "stop"; reason: StopReason; minutes: number }
  | { do: "warn"; notice: RecordingNotice }
  /** The warning no longer holds: someone spoke. */
  | { do: "clear" }

const MINUTE = 60_000

export function judge(facts: Facts, limits: Limits): Verdict {
  const { now, startedAt, emptySince, activeAt, warning } = facts
  const stop = (reason: StopReason, minutes: number): Verdict => ({
    do: "stop",
    reason,
    minutes,
  })
  const warn = (reason: StopReason, at: number, minutes: number): Verdict =>
    warning?.reason === reason
      ? { do: "nothing" }
      : { do: "warn", notice: { state: "warning", reason, at, minutes } }

  const end = startedAt + limits.max * MINUTE
  if (now >= end) return stop("max", limits.max)
  if (emptySince !== null && now - emptySince >= limits.empty * MINUTE)
    return stop("empty", limits.empty)

  const quiet =
    activeAt !== null &&
    now - Math.max(activeAt, startedAt) >= limits.quiet * MINUTE
  // The stop waits for the warning's own time, so the room always gets it.
  if (quiet && warning?.reason === "quiet" && now >= warning.at)
    return stop("quiet", limits.quiet)
  if (now >= end - limits.warn * MINUTE) return warn("max", end, limits.max)
  if (quiet) return warn("quiet", now + limits.warn * MINUTE, limits.quiet)
  return warning ? { do: "clear" } : { do: "nothing" }
}

/** The notice in a room's metadata, or null. */
export function noticeIn(metadata: string | undefined): RecordingNotice | null {
  try {
    const { notice } = JSON.parse(metadata || "{}") as {
      notice?: Partial<RecordingNotice>
    }
    if (!notice) return null
    const { state, reason, at, minutes } = notice
    if (state !== "warning" && state !== "stopped") return null
    if (reason !== "empty" && reason !== "quiet" && reason !== "max")
      return null
    if (typeof at !== "number" || typeof minutes !== "number") return null
    return { state, reason, at, minutes }
  } catch {
    return null
  }
}

/** The room's metadata with the notice set or taken out, all else kept. */
export function withNotice(metadata: string, notice: RecordingNotice | null) {
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(metadata || "{}") as Record<string, unknown>
  } catch {
    // Not ours to keep: meet writes every meeting room's metadata as JSON.
  }
  delete data.notice
  return JSON.stringify(notice ? { ...data, notice } : data)
}
