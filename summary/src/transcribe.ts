// One chunk of speech to text through the lab's transcribe service: a WAV in,
// a job id back, the transcript once the job is done. Silence is dropped
// before it leaves, so an open microphone with nobody talking costs nothing.
// Each chunk is diarized: the speaker count tells a microphone that several
// people in one room share from a microphone one member uses alone.
import { Limiter, runWithBackoff, type Attempt } from "./limiter.js"

const base = process.env.TRANSCRIBE_URL ?? "https://transcribe.winlab.tw"
// A Transcribe service-account credential (`sa_<id>.<secret>`).
const token = process.env.TRANSCRIBE_TOKEN ?? ""
// Whisper guesses Japanese for Mandarin lectures when left to detect.
const language = process.env.SUMMARY_LANGUAGE ?? "zh"
/** A chunk quieter than this (RMS of 16-bit samples) is treated as silence. */
const quiet = Number(process.env.SUMMARY_QUIET_RMS ?? 300)
/** Less speech than this is not worth a job. */
const minMs = 2000

// Every microphone shares this: at most 2 jobs in flight, the rest wait.
const limiter = new Limiter({
  concurrency: Number(process.env.SUMMARY_TRANSCRIBE_CONCURRENCY ?? 2),
  maxQueued: Number(process.env.SUMMARY_TRANSCRIBE_MAX_QUEUE ?? 20),
  onDrop: (queued) =>
    stamp(
      "transcribe queue full, dropped the oldest chunk;",
      queued,
      "waiting"
    ),
})
const stamp = (...parts: unknown[]) =>
  console.log(new Date().toISOString(), ...parts)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** What one chunk said, and how many people said a real part of it. */
export type Heard = { text: string; speakers: number }

const nothing: Heard = { text: "", speakers: 0 }

/**
 * Why a TRANSCRIBE_TOKEN cannot be used, or null when it can. Only a
 * service-account credential honours the Idempotency-Key, so a personal `tk_`
 * token would turn every POST retry into a duplicate GPU job. A credential
 * with whitespace or control characters is refused before it reaches a header,
 * where fetch would echo the whole value in its error. Never names the value.
 */
export function credentialProblem(value: string): string | null {
  if (!value) return "TRANSCRIBE_TOKEN is not set"
  if (!value.startsWith("sa_"))
    return "TRANSCRIBE_TOKEN must be a Transcribe service-account credential (sa_...)"
  if (!/^sa_[\x21-\x7e]+$/.test(value))
    return "TRANSCRIBE_TOKEN holds whitespace or control characters"
  return null
}

const tokenProblem = credentialProblem(token)

export async function transcribeChunk(
  pcm: Buffer,
  sampleRate: number
): Promise<Heard> {
  if (tokenProblem) throw new Error(tokenProblem)
  if (pcm.byteLength < (sampleRate * 2 * minMs) / 1000) return nothing
  if (rms(pcm) < quiet) return nothing
  const form = new FormData()
  form.set(
    "file",
    new Blob([wav(pcm, sampleRate)], { type: "audio/wav" }),
    "chunk.wav"
  )
  form.set("language", language)
  form.set("diarize", "true")
  // One key for the chunk's whole life: every retry, 429 included, reuses it.
  const key = crypto.randomUUID()
  // The slot is held from the POST until the transcript is read, since the
  // service counts a job as in progress until then.
  return runWithBackoff(
    limiter,
    async () => {
      const created = await createJob(form, key, sleep)
      if (!created.done) return created
      return { done: true, value: await finish(created.value) }
    },
    { sleep, log: stamp }
  )
}

/** Tries of one POST that a lost response, a 5xx or a busy reservation may use up. */
const POST_TRIES = 3
/** The longest one chunk waits between POST tries while holding a slot. */
const MAX_WAIT_MS = 5000
/** One POST, response body included, is aborted after this long. */
const POST_TIMEOUT_MS = Number(
  process.env.SUMMARY_TRANSCRIBE_POST_TIMEOUT_MS ?? 60_000
)

class BadJob extends Error {
  constructor() {
    super("transcribe 201 without job_id")
  }
}

/**
 * POSTs the chunk and returns its job id. The service account needs an
 * Idempotency-Key; the chunk's one key goes with every try, so a lost
 * response, a timeout, a 5xx, a busy reservation (409 with Retry-After) or a
 * 429 retried later returns the same job instead of a duplicate. The 201 body
 * is read inside the loop, so a connection that drops there is a retry too.
 * A 429, or a Retry-After longer than MAX_WAIT_MS, goes back to
 * runWithBackoff, which frees the slot while it waits and calls this again.
 */
export async function createJob(
  form: FormData,
  key: string,
  wait: (ms: number) => Promise<void>
): Promise<Attempt<string>> {
  for (let tries = 1; ; tries++) {
    let created: Response | undefined
    let failure: unknown
    try {
      const signal = AbortSignal.timeout(POST_TIMEOUT_MS)
      created = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": key },
        body: form,
        signal,
      })
      if (created.ok) {
        const body = (await created.json()) as { job_id?: unknown }
        if (typeof body.job_id !== "string" || !body.job_id) throw new BadJob()
        return { done: true, value: body.job_id }
      }
    } catch (e) {
      if (e instanceof BadJob) throw e
      // A drop while reading a 201 body is a lost response: try again.
      failure = e
      created = undefined
    }
    if (created?.status === 429) {
      await created.body?.cancel()
      return { done: false, retryAfter: created.headers.get("retry-after") }
    }
    // A 409 without Retry-After is a payload conflict: retrying cannot help.
    const retryable =
      !created ||
      created.status >= 500 ||
      (created.status === 409 &&
        Boolean(created.headers.get("retry-after")?.trim()))
    if (!retryable || tries >= POST_TRIES) {
      await created?.body?.cancel()
      // The fetch error is not passed on: some carry request headers.
      if (!created)
        throw new Error(
          `transcribe POST failed: ${failure instanceof Error ? failure.name : "error"}`
        )
      throw new Error(`transcribe ${created.status}`)
    }
    const retryAfter = created?.headers.get("retry-after") ?? null
    const seconds = Number(retryAfter)
    await created?.body?.cancel()
    const delay =
      retryAfter?.trim() && seconds > 0 && Number.isFinite(seconds)
        ? seconds * 1000
        : 1000
    // Too long to sit on a slot: let the back-off wait it out, same key.
    if (delay > MAX_WAIT_MS) return { done: false, retryAfter }
    await wait(delay)
  }
}

/** GET with the bearer; a fetch error is not passed on, some carry headers. */
async function get(url: string): Promise<Response> {
  try {
    return await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    })
  } catch (e) {
    throw new Error(
      `transcribe GET failed: ${e instanceof Error ? e.name : "error"}`
    )
  }
}

async function finish(job: string): Promise<Heard> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const status = await get(`${base}/api/jobs/${job}`)
    if (!status.ok) throw new Error(`transcribe job ${status.status}`)
    const { stage } = (await status.json()) as { stage?: string }
    if (stage === "error") throw new Error("transcribe job failed")
    if (stage === "done") break
  }
  const text = await get(`${base}/api/jobs/${job}/transcript.txt`)
  if (!text.ok) throw new Error(`transcript ${text.status}`)
  return parseDiarized(await text.text())
}

/** A speaker counts when they said at least this share of the chunk. */
const SPEAKER_SHARE = 0.15

/**
 * Reads a diarized transcript ("[SPEAKER_00] text" per line) into plain text
 * and the number of speakers. A speaker with a word or two ("好", "對") is
 * not counted: diarization splits those off a single voice too.
 */
export function parseDiarized(raw: string): Heard {
  const chars = new Map<string, number>()
  const parts: string[] = []
  for (const line of raw.split("\n")) {
    const match = /^\s*\[(SPEAKER_\d+)\]\s*(.*)$/.exec(line)
    const said = (match ? match[2] : line).trim()
    if (!said) continue
    parts.push(said)
    if (match) chars.set(match[1], (chars.get(match[1]) ?? 0) + said.length)
  }
  const text = parts.join(" ").replace(/\s+/g, " ").trim()
  const total = [...chars.values()].reduce((a, b) => a + b, 0)
  const speakers = [...chars.values()].filter(
    (n) => total > 0 && n / total >= SPEAKER_SHARE
  ).length
  return { text, speakers: Math.max(speakers, text ? 1 : 0) }
}

function rms(pcm: Buffer) {
  const samples = pcm.byteLength >> 1
  if (samples === 0) return 0
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2)
    sum += s * s
  }
  return Math.sqrt(sum / samples)
}

function wav(pcm: Buffer, sampleRate: number) {
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + pcm.byteLength, 4)
  header.write("WAVE", 8)
  header.write("fmt ", 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(pcm.byteLength, 40)
  return Buffer.concat([header, pcm])
}
