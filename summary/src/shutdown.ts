// What the service does on SIGTERM/SIGINT: save each meeting's state, then
// disconnect. Docker kills the container when its stop grace period ends, so
// every wait here is bounded and the whole stop fits in `budgetMs`.
export type StopPlan<M> = {
  meetings: M[]
  /** The whole stop, flush to disconnect, must end within this. */
  budgetMs: number
  /** How long to wait for audio already sent to transcribe to come back. */
  settleMs: number
  /** Sends the audio a microphone has buffered but not yet sent. */
  flush: (meeting: M) => void
  /** True once no chunk is with transcribe and no rewrite is running. */
  settled: (meeting: M) => boolean
  /** Saves the meeting's summary and lines in meet. */
  save: (meeting: M) => Promise<void>
  disconnect: (meeting: M) => Promise<void>
  log: (...parts: unknown[]) => void
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Resolves with `work` or, when it takes longer than `ms`, with "late". */
async function within(work: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), Math.max(0, ms))
  })
  try {
    return await Promise.race([work.then(() => "done" as const), late])
  } finally {
    clearTimeout(timer)
  }
}

export async function stopMeetings<M>(plan: StopPlan<M>) {
  const deadline = Date.now() + plan.budgetMs
  const left = () => deadline - Date.now()
  const { meetings, log } = plan

  for (const meeting of meetings) plan.flush(meeting)

  // The last words are worth a short wait, not a long one: a chunk transcribe
  // has not answered by then is lost, as it would have been without this.
  const settleBy = Math.min(Date.now() + plan.settleMs, deadline)
  while (!meetings.every(plan.settled) && Date.now() < settleBy)
    await sleep(Math.min(100, Math.max(0, settleBy - Date.now())))
  if (!meetings.every(plan.settled)) log("stop: chunks still pending, saving")

  // A save that hangs must not hold the exit: it ends at the deadline.
  const saved = await within(
    Promise.allSettled(
      meetings.map((meeting) =>
        plan.save(meeting).catch((error) => log("stop: save failed", error))
      )
    ),
    left()
  )
  if (saved === "late") log("stop: save did not finish in time")

  // Disconnect only after the save was sent, so the room is left with the
  // service's state already in meet.
  await within(
    Promise.allSettled(
      meetings.map((meeting) =>
        plan
          .disconnect(meeting)
          .catch((error) => log("stop: disconnect failed", error))
      )
    ),
    left()
  )
}
