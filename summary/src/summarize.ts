// The running summary, rewritten by a small model. It is handed the summary
// so far and only the lines said since, never the whole transcript, so every
// call costs about the same however long the meeting runs. Once, when the
// meeting ends, finalize() reads the whole transcript instead. The instructions
// are the same every call and sit in the prompt cache. The same model also
// answers questions asked with @agent in the chat; both calls send the same
// tools and instructions first, so they share that cached prefix.
import { reportUsage, type Usage } from "./usage.js"

const apiKey = process.env.ANTHROPIC_API_KEY ?? ""
const model = process.env.SUMMARY_MODEL ?? "claude-haiku-5-5"
/** How hard the model thinks: low, medium or high. */
const effort = process.env.SUMMARY_EFFORT ?? "medium"

const meetUrl = process.env.MEET_URL ?? "https://meet.winlab.tw"
const serviceKey = process.env.MEET_SERVICE_KEY ?? ""

// Web search for what the meeting cannot answer, and search_meetings for
// what was said in past meetings (meet's search_recordings, limited to
// meetings everyone in the room may open, since they all read the answer).
const tools = [
  { type: "web_search_20250305", name: "web_search", max_uses: 3 },
  {
    name: "search_meetings",
    description:
      "Search past meeting transcripts that everyone in this room may open, for a word or phrase. Returns matching lines with the meeting title, date and a link to the recording at that moment.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "A short keyword or phrase as it would be said, e.g. RCS2",
        },
      },
      required: ["query"],
    },
  },
]

type Hit = {
  recordingId: string
  title: string
  startedAt: string
  second: number
  text: string
  url: string
}

async function searchMeetings(
  query: string,
  asUsers: string[]
): Promise<Hit[]> {
  if (!serviceKey || asUsers.length === 0) return []
  const response = await fetch(`${meetUrl}/api/actions/search_recordings`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${serviceKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ query, limit: 10, asUsers }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`search_recordings ${response.status}`)
  const data = (await response.json()) as { hits?: Hit[] }
  return (data.hits ?? []).map((hit) => ({
    ...hit,
    url: new URL(hit.url, meetUrl).toString(),
  }))
}

/** Whether every recording is still open to everyone in `asUsers`, read
 * fresh from portal. Anything but `{ ok: true }`, including a failed call
 * (portal down: 400, an older meet: 404), is no. */
async function recordingsOpen(
  recordingIds: string[],
  asUsers: string[]
): Promise<boolean> {
  if (!serviceKey || recordingIds.length === 0 || asUsers.length === 0)
    return false
  try {
    const response = await fetch(
      `${meetUrl}/api/actions/check_recording_access`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${serviceKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recordingIds, asUsers }),
        signal: AbortSignal.timeout(20_000),
      }
    )
    if (!response.ok) return false
    return ((await response.json()) as { ok?: unknown }).ok === true
  } catch {
    return false
  }
}

/** One agenda item and how far the meeting has covered it. */
export type AgendaState = {
  id: string
  text: string
  url?: string
  status: "pending" | "partial" | "done"
  /** What was said about it, at most 40 characters; "" until then. */
  note: string
}

/**
 * What kind of meeting this is; it decides which lists the summary keeps.
 * paper: one member presents a paper (the lab meeting). report: one or a
 * few members report progress, the others ask and correct. discussion:
 * several parties discuss, coordinate or review. "" until it is known.
 */
export type Kind = "paper" | "report" | "discussion"

const LISTS = [
  "points",
  "qa",
  "advice",
  "decisions",
  "todos",
  "questions",
] as const
type ListName = (typeof LISTS)[number]

/** The lists each kind keeps, in the order the page shows them, with the
 * heading of each. The instructions describe the same lists. */
export const KINDS: Record<Kind, [name: ListName, title: string][]> = {
  paper: [
    ["points", "重點"],
    ["qa", "問答"],
    ["advice", "報告建議"],
  ],
  report: [
    ["points", "進度"],
    ["qa", "問答"],
    ["advice", "指正"],
    ["todos", "待辦"],
  ],
  discussion: [
    ["decisions", "結論"],
    ["todos", "待辦"],
    ["questions", "未決問題"],
  ],
}

export type Summary = {
  kind: Kind | ""
  /** What the meeting is about, a few short sentences. A discussion keeps
   * it; so does a meeting whose kind is not known yet. */
  summary: string
  /** Every list by name; a kind uses only its own. */
  lists: Record<ListName, string[]>
  /** The booking's items; fixed, only their status and note change. */
  agenda: AgendaState[]
  /** ISO time of the last rewrite. */
  updatedAt: string
}

const noLists = () =>
  Object.fromEntries(LISTS.map((name) => [name, [] as string[]])) as Record<
    ListName,
    string[]
  >

/** The lab meeting's group on portal, and the line its agenda carries. */
const PAPER_GROUP = "lab-meeting"
const PAPER_LINE = /^論文[：:]/

/** The kind a room's booking already tells; "" leaves it to the model. */
export const kindOf = (group: string, agenda: AgendaState[]): Kind | "" =>
  group === PAPER_GROUP || agenda.some((item) => PAPER_LINE.test(item.text))
    ? "paper"
    : ""

/** The state before anyone has spoken: only the agenda, all pending. */
export function initial(agenda: AgendaState[], kind: Kind | "" = ""): Summary {
  return {
    kind,
    summary: "",
    lists: noLists(),
    agenda,
    updatedAt: new Date().toISOString(),
  }
}

/**
 * The summary as the meeting page and the recording page read it: the
 * state, plus the lists of its kind as sections with their headings. A
 * paper's agenda is who presents which paper, not a checklist, so it goes
 * out as `about` and the agenda is empty. The 3 empty lists are for pages
 * opened before the kinds: they read them without checking.
 */
export function shown(current: Summary) {
  const paper = current.kind === "paper"
  return {
    ...current,
    agenda: paper ? [] : current.agenda,
    about: paper
      ? current.agenda.map(({ text, url }) => ({
          text,
          ...(url ? { url } : {}),
        }))
      : [],
    sections: (current.kind ? KINDS[current.kind] : []).map(
      ([name, title]) => ({ title, items: current.lists[name] })
    ),
    questions: [],
    improvements: [],
    decisions: [],
  }
}

/**
 * A kept summary as the state to go on from: its kind, text and lists, and
 * the agenda as the room has it now, each item with the status and note it
 * had. A summary kept before the kinds has none: its old lists are left
 * behind and the kind is decided again.
 */
export function resumed(
  kept: Record<string, unknown>,
  agenda: AgendaState[],
  kind: Kind | "" = ""
): Summary {
  const list = (value: unknown) =>
    Array.isArray(value) ? value.map(String).filter(Boolean) : []
  const lists = (kept.lists ?? {}) as Record<string, unknown>
  const before = new Map(
    (Array.isArray(kept.agenda) ? (kept.agenda as AgendaState[]) : []).map(
      (item) => [item.id, item]
    )
  )
  return {
    kind:
      kind ||
      (kept.kind && String(kept.kind) in KINDS ? (kept.kind as Kind) : ""),
    summary: typeof kept.summary === "string" ? kept.summary : "",
    lists: Object.fromEntries(
      LISTS.map((name) => [name, list(lists[name])])
    ) as Record<ListName, string[]>,
    agenda: agenda.map((item) => {
      const old = before.get(item.id)
      return old && statuses.has(old.status)
        ? { ...item, status: old.status, note: String(old.note ?? "") }
        : item
    }),
    updatedAt: new Date().toISOString(),
  }
}

const instructions = `你是會議助理，有三種任務。每次請求的第一行寫明是哪一種。

## 任務一：改寫摘要

你會收到「會議類型」、「目前的摘要狀態」和「這之後新說的話」。只輸出要改的地方，格式是 JSON，不加說明、不加 code fence。沒寫到的欄位和項目保持原樣，不要重抄沒變的內容。新的話沒有帶來要改的地方，就輸出 {}。

狀態裡每個清單的每一項有編號，例如 {"1":"…","2":"…"}。

輸出的欄位，每一個都可以省略。下面的「清單」換成清單的名字，例如 points_add：
- summary：要改才寫，寫出整段新的文字。
- 清單_add：要新增的項目，例如 ["新項目"]。
- 清單_set：要改寫的項目，例如 {"2":"改寫後的句子"}，鍵是編號。
- 清單_remove：要移除的編號，例如 [3]。
- agenda：只列有變動的項目，每項 {id, status, note}。
- kind：只有會議類型是「未定」時才寫。

會議類型決定用哪些清單。只寫該類型的清單，其他清單不寫。

類型 paper（論文報告：一個人報告一篇論文，聽眾提問，老師指導怎麼報告）：
- points：論文的重點：要解決的問題、方法、結果。照報告的進度補上。
- qa：聽眾的提問和得到的回答，一項寫成「問：…答：…」。還沒回答就寫「問：…（還沒回答）」，有了回答用 qa_set 補上。這個清單每項最多 60 字。
- advice：對報告方式的建議：投影片、講解順序、用詞、速度。同一張圖或同一個概念的建議只寫一項。
- 不寫 summary，不寫 agenda。

類型 report（進度報告：實驗室內部的會，一個人或幾個人輪流報告做了什麼，老師或其他人提問、指正）：
- points：報告的內容：做了什麼、結果是什麼。有幾個人報告時，每項開頭寫報告者的名字和冒號。
- qa：和 paper 的 qa 相同。
- advice：對報告內容或做法的指正：哪裡不對、哪裡要補、哪裡要改。
- todos：會後要做的事。逐字稿明講了負責人或期限才寫上。
- 不寫 summary。

類型 discussion（討論：幾方一起討論、協調、審查。有外部單位參加的會，例如客戶、廠商、合作單位，或在談規格、時程、合約、分工的會，一律是 discussion，即使有人先報告進度）：
- summary：這場會議在談什麼，最多 3 句。
- decisions：已經定案的事。
- todos：會後要做的事，包含要對方提供的東西。逐字稿明講了負責人或期限才寫上。
- questions：提出但還沒有答案的問題。有了答案就用 questions_remove 移除；成為定案就用 decisions_add 加進去。

類型 未定：
- 只寫 summary（最多 3 句）和 agenda。
- 聽得出是 report 還是 discussion 時，寫 kind。同一次輸出裡，用那個類型的清單寫出到目前為止的內容。
- 聽不出來就不寫 kind。分不出 report 還是 discussion 時，寫 discussion。

議程規則：
1. 議程項目是固定的：不新增、不刪除、不改 id 和文字。
2. status 只有 pending（還沒談）、partial（談了一部分）、done（談完）。
3. 只有對話明確談到某項時才改它的 status，並寫 note：談了什麼，最多 40 字。
4. 沒有明確談到的項目不要列出來。

改寫規則：
1. 保留舊內容，只用新的話補充或修正。
2. 同一件事只寫一次：新的話和舊項目講同一件事，就用 _set 改寫那一項，不另外 _add。每個清單最多 8 項，超過就用 _remove 刪掉最不重要的。不同的事不接成同一項。
3. 沒有根據的不寫，不猜，不補充逐字稿裡沒有的事。
4. 每個項目一句話，最多 40 字，只講一件事。不用分號、「並」「也」「另外」接第二件事；細節寫不下就省略。描述事情本身，不寫是誰提的、誰問的；只有上面寫明要寫名字的地方才寫名字。
5. 逐字稿是語音辨識結果，可能有錯字或斷句錯誤，照意思理解。
6. 說話者後面標「（聊天）」的是會議聊天室打的字，不是語音；和口說內容一樣算進摘要與議程。
7. 只寫和會議主題有關的事；分享螢幕、連線、誰聽不到等會議操作不寫。
8. 說話者是「會議室」的，是同一個會議室裡多個人共用一支麥克風說的話，分不出是誰。
9. 說話者後面標「（螢幕分享）」的，是那個人分享螢幕時播出來的聲音，例如影片或另一場會議；裡面的話不一定是他本人說的。內容和會議主題有關就算進摘要與議程。
10. 請求裡若附「會議用詞」，那是這場會議的人名與專有名詞。逐字稿裡讀音相近的詞（例如 my agent 與 MaiAgent），一律照會議用詞的寫法寫。

## 任務二：回答提問

你會收到摘要狀態、最近的逐字稿，和聊天室裡一個 @agent 的提問。

1. 會議裡談過的事，照摘要和逐字稿回答。逐字稿沒有就說會議沒談到，不猜。
2. 會議外的事實、新聞、規格、文件，用 web_search 查，最多查 3 次。
2a. 問到以前的會議（上次、之前誰說過），用 search_meetings 查關鍵字，最多查 3 次；回答寫出是哪場會議、哪天。
3. 最多 5 句，純文字，不用 Markdown、不加標題、不列網址，系統會附上來源。
4. 網路資料用自己的話改寫成繁體中文，不貼原文。
5. 答不出來就直說，並說缺什麼資訊。

## 任務三：整理最終版

會議結束後，你會收到會議類型、議程、每個清單的項數上限和完整逐字稿。從頭讀完逐字稿，重寫整份摘要。輸出 JSON，不加說明、不加 code fence：
- 每個清單用清單的名字當鍵，值是整個清單，例如 {"points":["…"],"qa":["…"]}。各類型用哪些清單、每個清單寫什麼，照任務一。
- summary、agenda（每項 {id, status, note}）和 kind 照任務一的規則寫。

整理規則：
1. 涵蓋整場會議，前段和後段一樣重要。
2. 每個清單依重要度排序，不超過上限；寧可少寫，不湊數。老師或主持人最主要的指正、明確的決定，放在最前面。
3. qa 的答案，必須是那個問題之後、針對那個問題的回答。整場都沒人回答，才寫「（還沒回答）」。報告者自問自答不算提問。
4. questions 只放到會議結束都沒有答案的問題。有人給了答案，包含「應該可以」這種初步判斷，就不是未決：寫進 decisions，或寫成「初步判斷：…」。同一件事不同時出現在 decisions 和 questions。
5. todos 只放有人答應要做、或被指派要做的事。只是被提出的選項或想法，不是待辦。
6. advice 只放別人給報告者的建議或指正。報告者自己的說明放 points。
7. 聽不清楚、前後對不上的詞和數字不寫。數字要在逐字稿裡清楚出現才寫。
8. 名字要在逐字稿裡清楚對上那個人才寫。說話者標的名字只代表那支麥克風，說話的不一定是他；認不出是誰報告，就不寫名字。
9. 任務一改寫規則的 3 到 10 照樣適用。

寫法（三種任務都適用，簡化技術中文）：
- 一句一件事，一句不超過 30 字，不用「並且」「以及」串句子。
- 主動語態，寫出是誰做的。
- 用動詞，不用「進行」「做出」把動作變名詞。
- 數字用阿拉伯數字。
- 不用形容詞和副詞堆疊，不下評價。
- 同一個東西從頭到尾用同一個名字。
- 全文繁體中文；專有名詞、程式名稱、英文縮寫保留原文。`

/** The glossary line of a request, or "" without one. */
const glossaryOf = (words: string[]) =>
  words.length > 0 ? `會議用詞：${words.join("、")}\n\n` : ""

export async function summarize(
  current: Summary,
  fresh: { at: number; who: string; text: string }[],
  room: string,
  /** Names and terms of this meeting, spelled right. */
  glossary: string[] = []
): Promise<Summary> {
  const data = await call(
    [
      {
        role: "user",
        content: `任務：改寫摘要\n會議類型：${current.kind || "未定"}\n\n${glossaryOf(glossary)}目前的摘要狀態：\n${JSON.stringify(numbered(current))}\n\n${tooLong(current)}這之後新說的話：\n${transcript(fresh)}`,
      },
    ],
    // The summary never searches; the tool is listed only to keep the
    // cached prefix the same as the question's.
    { type: "none" }
  )
  const text = textOf(data)
  console.log(new Date().toISOString(), "summary usage", data.usage)
  reportUsage(room, "summary", model, data.usage)
  return applyChanges(current, JSON.parse(firstObject(text)))
}

/** A meeting this short keeps its running summary as the final one. */
const FINAL_MIN_LINES = 20

/**
 * The summary rewritten once from the whole transcript when the meeting
 * ends. The running summary holds at most LIST_ITEMS items a list, so in a
 * long meeting it drops what came early: in 22 real meetings from 2026-11-10
 * to 12-01 three lists in four were full, and a 198-minute meeting kept no
 * item from its first quarter. Lifting the limit instead gave 229 items in
 * the same meeting. Reading everything at once also pairs each question
 * with its own answer, which a rewrite that sees 45 seconds at a time got
 * wrong. The lists may grow with the meeting: LIST_ITEMS, plus 4 for every
 * half hour past the first hour. Returns the running summary unchanged when
 * the meeting is too short to need it.
 */
export async function finalize(
  current: Summary,
  lines: Line[],
  room: string,
  glossary: string[] = []
): Promise<Summary> {
  if (lines.length < FINAL_MIN_LINES) return current
  const sorted = [...lines].sort((a, b) => a.at - b.at)
  const minutes = (sorted.at(-1)!.at - sorted[0].at) / 60_000
  const limit = finalItems(minutes)
  const agenda = current.agenda.map(({ id, text }) => ({ id, text }))
  const data = await call(
    [
      {
        role: "user",
        content: `任務：整理最終版\n會議類型：${current.kind || "未定"}\n\n${glossaryOf(glossary)}${current.kind === "paper" || agenda.length === 0 ? "" : `議程：${JSON.stringify(agenda)}\n\n`}每個清單最多 ${limit} 項。\n\n完整逐字稿：\n${transcript(sorted)}`,
      },
    ],
    { type: "none" }
  )
  console.log(new Date().toISOString(), "final usage", data.usage)
  reportUsage(room, "summary", model, data.usage)
  return finalOf(current, JSON.parse(firstObject(textOf(data))), limit)
}

/** How many items a list of the final summary may hold. */
export const finalItems = (minutes: number) =>
  LIST_ITEMS + 4 * Math.max(0, Math.ceil((minutes - 60) / 30))

/**
 * The final summary from the model's whole answer: every list of the kind
 * starts empty and takes the list the model wrote, cut to the limit. A
 * meeting whose kind is still unknown is a discussion, as the running
 * summary decides after UNDECIDED_LINES.
 */
export function finalOf(
  current: Summary,
  answer: Changes,
  limit: number
): Summary {
  const kind: Kind =
    current.kind ||
    (answer.kind === "report" || answer.kind === "discussion"
      ? answer.kind
      : "discussion")
  const next = applyChanges({ ...current, kind, lists: noLists() }, answer)
  const lists = { ...next.lists }
  for (const [name] of KINDS[kind]) lists[name] = lists[name].slice(0, limit)
  return { ...next, lists }
}

/**
 * The first whole JSON object in the model's answer. The model sometimes
 * writes a heading or a code fence before it, and sometimes goes on after
 * it: one brace too many, or a second try under "Wait, I must fix". In a
 * replay of a real meeting that broke 3 rewrites in 120 when the answer was
 * read from the first brace to the last.
 */
export function firstObject(text: string): string {
  const start = text.indexOf("{")
  let depth = 0
  let inString = false
  for (let index = start; index >= 0 && index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (char === "\\") index++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === "{") depth++
    else if (char === "}" && --depth === 0) return text.slice(start, index + 1)
  }
  throw new Error(`summary is not JSON: ${text.slice(0, 40)}`)
}

/** What the model answers: only what changed. Every field may be missing.
 * Each list has three flat fields, <list>_add, <list>_set and <list>_remove:
 * nested as {add, set, remove} the model lost count of its braces. */
type Changes = Record<string, unknown>

/**
 * The state after the model's changes. The model writes only what changed,
 * so a rewrite costs a few new sentences and not the whole state again: on
 * 2026-11-10 a 95-minute meeting wrote the full state 224 times, 2,535
 * output tokens each.
 */
export function applyChanges(current: Summary, changes: Changes): Summary {
  // The model names the kind once, while it is not known, and never paper:
  // that one comes from the booking.
  const kind =
    current.kind ||
    (changes.kind === "report" || changes.kind === "discussion"
      ? changes.kind
      : "")
  const summary = Array.isArray(changes.summary)
    ? // The model sometimes answers the summary as a list of sentences.
      changes.summary.map(String).join("")
    : typeof changes.summary === "string"
      ? changes.summary
      : ""
  const own = new Set(kind ? KINDS[kind].map(([name]) => name) : [])
  return {
    kind,
    // A paper and a report keep no text: what an undecided meeting wrote
    // goes when the kind is known.
    summary:
      kind === "paper" || kind === "report"
        ? ""
        : summary.trim() || current.summary,
    // Only the lists of the kind change; a field for another list is dropped.
    lists: Object.fromEntries(
      LISTS.map((name) => [
        name,
        own.has(name)
          ? applyList(current.lists[name], changes, name)
          : current.lists[name],
      ])
    ) as Record<ListName, string[]>,
    agenda:
      kind === "paper"
        ? current.agenda
        : applyAgenda(current.agenda, changes.agenda),
    updatedAt: new Date().toISOString(),
  }
}

// One list after its _add, _set and _remove fields; items are numbered from
// 1 as the model saw them. A plain array under the list's own name is the
// whole list written again, which the model may still do: take it as it is.
function applyList(items: string[], changes: Changes, name: string): string[] {
  const texts = (value: unknown) =>
    Array.isArray(value)
      ? value.map((item) => String(item).trim()).filter(Boolean)
      : []
  if (Array.isArray(changes[name])) return texts(changes[name])
  const add = changes[`${name}_add`]
  const set = changes[`${name}_set`]
  const remove = changes[`${name}_remove`]
  const removed = new Set(Array.isArray(remove) ? remove.map(Number) : [])
  const rewritten = new Map(
    set && typeof set === "object" && !Array.isArray(set)
      ? Object.entries(set).map(([number, text]) => [
          Number(number),
          String(text ?? "").trim(),
        ])
      : []
  )
  const kept = items.flatMap((item, index) => {
    const number = index + 1
    if (removed.has(number)) return []
    const text = rewritten.get(number)
    // An item rewritten to nothing stays as it was, and so does one that
    // grew past ITEM_CHARS: that is several items joined into one.
    return [
      text && (text.length <= ITEM_CHARS || text.length <= item.length)
        ? text
        : item,
    ]
  })
  return [...kept, ...texts(add)]
}

const statuses = new Set(["pending", "partial", "done"])

// The model may only move an item's status and note: unknown ids, new items
// and renamed text are dropped, and the items keep their order.
function applyAgenda(items: AgendaState[], answer: unknown): AgendaState[] {
  if (!Array.isArray(answer)) return items
  const byId = new Map<string, { status?: unknown; note?: unknown }>()
  for (const entry of answer)
    if (entry && typeof entry === "object" && "id" in entry)
      byId.set(String(entry.id), entry)
  return items.map((item) => {
    const got = byId.get(item.id)
    if (!got) return item
    const status = statuses.has(String(got.status))
      ? (String(got.status) as AgendaState["status"])
      : item.status
    const note =
      typeof got.note === "string" ? got.note.trim().slice(0, 40) : item.note
    return { ...item, status, note }
  })
}

type Line = { at: number; who: string; text: string }

type Block = {
  type: string
  text?: string
  citations?: { url?: string; title?: string }[]
  id?: string
  name?: string
  input?: { query?: string }
}

type Response = {
  content: Block[]
  stop_reason: string
  usage: Usage
}

/** The state as the model sees it: the text and the lists of its kind,
 * and the agenda without links. A paper's agenda is not a checklist and a
 * paper keeps no summary text, so neither is sent. */
const stateOf = (
  current: Summary,
  items = (list: string[]): unknown => list
) => {
  const paper = current.kind === "paper"
  return {
    ...(paper || current.kind === "report" ? {} : { summary: current.summary }),
    ...Object.fromEntries(
      (current.kind ? KINDS[current.kind] : []).map(([name]) => [
        name,
        items(current.lists[name]),
      ])
    ),
    ...(paper
      ? {}
      : {
          agenda: current.agenda.map(({ id, text, status, note }) => ({
            id,
            text,
            status,
            note,
          })),
        }),
  }
}

/** The state for a rewrite: each list item under its number, so the model
 * can name the one it changes. */
const numbered = (current: Summary) =>
  stateOf(current, (list) =>
    Object.fromEntries(list.map((item, index) => [index + 1, item]))
  )

/** The most items a list should hold; the instructions say the same. */
const LIST_ITEMS = 8
/** The longest a rewritten item may be. The instructions say 40 characters
 * (60 for a question with its answer); 100 leaves room for English terms. */
const ITEM_CHARS = 100

// A line naming the lists that grew past the limit, or "". The model adds
// more readily than it removes: in a replay of a real meeting the lists
// reached 22 items under a rule that only said "at most 8". Asked to merge,
// it joined unrelated items into one of 200 to 300 characters, so it is
// asked to remove.
function tooLong(current: Summary): string {
  const long = (current.kind ? KINDS[current.kind] : [])
    .map(([name]) => name)
    .filter((name) => current.lists[name].length > LIST_ITEMS)
  if (long.length === 0) return ""
  const counts = long.map(
    (name) => `${name} 有 ${current.lists[name].length} 項`
  )
  return `${counts.join("、")}，超過 ${LIST_ITEMS} 項：這次先用 _remove 刪掉最不重要的，減到 ${LIST_ITEMS} 項以內。講同一件事的項目才用 _set 寫成一句，每項長度照規則。\n\n`
}

const transcript = (lines: Line[]) =>
  lines
    .map(
      (line) =>
        `[${new Date(line.at).toLocaleTimeString("zh-TW", {
          hour12: false,
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Asia/Taipei",
        })}] ${line.who}：${line.text}`
    )
    .join("\n")

const textOf = (data: Response) =>
  data.content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("")

// One Messages call. The tools and instructions come first and are cached,
// so the summary and the questions read the same prefix.
async function call(
  messages: { role: "user" | "assistant"; content: unknown }[],
  toolChoice: { type: "auto" | "none" }
): Promise<Response> {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set")
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: 16000,
      // Measured 2026-11-03 on a real 300-line meeting, 10 rewrites each:
      // Haiku with thinking took 18 s a call (4 s without) and wrote noisier
      // lists, so Haiku runs without it. Sonnet 5.5 cannot turn thinking
      // off and decides by itself; it wrote the clearest summary.
      thinking: model.includes("haiku")
        ? { type: "disabled" }
        : { type: "adaptive" },
      output_config: { effort },
      tools,
      tool_choice: toolChoice,
      system: [
        {
          type: "text",
          text: instructions,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages,
    }),
  })
  if (!response.ok)
    throw new Error(`anthropic ${response.status}: ${await response.text()}`)
  return (await response.json()) as Response
}

/** How many recent lines a question sees besides the summary. */
const QUESTION_LINES = 200

/**
 * Answers one @agent question from the chat: the meeting from the summary
 * and the recent lines, anything else from a web search. Returns plain text
 * with up to 3 sources appended, and, when it quotes past meetings, `to`:
 * the people they were searched for, the only ones who may read it.
 */
export async function answer(
  current: Summary,
  lines: Line[],
  who: string,
  question: string,
  room: string,
  /** The meet user ids of everyone in the room: search_meetings finds only
   * meetings all of them may open, since the whole room reads the answer.
   * Read when the question arrives and again before the answer goes out. */
  audience: () => string[],
  glossary: string[] = []
): Promise<{ text: string; to?: string[] }> {
  const members = audience()
  const recent = [...lines].sort((a, b) => a.at - b.at).slice(-QUESTION_LINES)
  const messages: { role: "user" | "assistant"; content: unknown }[] = [
    {
      role: "user",
      content: `任務：回答提問\n會議類型：${current.kind || "未定"}\n\n${glossaryOf(glossary)}目前的摘要狀態：\n${JSON.stringify(stateOf(current))}\n\n最近的逐字稿：\n${transcript(recent) || "（還沒有人說話）"}\n\n${who} 問：${question}`,
    },
  ]
  let data = await call(messages, { type: "auto" })
  reportUsage(room, "answer", model, data.usage)
  // A long search can pause the turn, and search_meetings runs here; send
  // the turn back until the model is done, at most 6 times.
  const recordings: string[] = []
  const recordingIds = new Set<string>()
  let searched = false
  for (
    let i = 0;
    i < 6 &&
    (data.stop_reason === "pause_turn" || data.stop_reason === "tool_use");
    i++
  ) {
    messages.push({ role: "assistant", content: data.content })
    if (data.stop_reason === "tool_use") {
      const results = await Promise.all(
        data.content
          .filter((part) => part.type === "tool_use")
          .map(async (part) => {
            const hits = await searchMeetings(
              String(part.input?.query ?? "").slice(0, 100),
              members
            ).catch((error) => {
              console.log(new Date().toISOString(), "search failed", error)
              return null
            })
            if (hits?.length) searched = true
            for (const hit of hits ?? []) {
              recordings.push(hit.url)
              recordingIds.add(hit.recordingId)
            }
            return {
              type: "tool_result",
              tool_use_id: part.id,
              content:
                hits === null
                  ? "搜尋失敗"
                  : JSON.stringify(
                      hits.map(({ title, startedAt, second, text }) => ({
                        title,
                        startedAt,
                        second,
                        text,
                      }))
                    ),
            }
          })
      )
      messages.push({ role: "user", content: results })
    }
    data = await call(messages, { type: "auto" })
    reportUsage(room, "answer", model, data.usage)
  }
  console.log(new Date().toISOString(), "answer usage", data.usage)
  // Past meetings were searched for the people there when the question
  // arrived. Someone who joined since, a guest or a member who may not open
  // those meetings, would read them too, so the answer is dropped.
  if (searched && audience().some((id) => !members.includes(id)))
    return {
      text: "剛有人加入，這題用到的過去會議不一定每個人都能看，請再問一次。",
    }
  // Meet read the cache when it searched. Before anything quoting those
  // recordings goes out, ask again with fresh grants, for the people in the
  // room now, who are the only ones it is sent to.
  const recipients = audience()
  if (searched && !(await recordingsOpen([...recordingIds], recipients)))
    return {
      text: "這題用到的過去會議現在不一定每個人都能看，所以不回答。",
    }
  const text = textOf(data).trim()
  if (!text) return { text: "這題我答不出來，換個問法試試。" }
  const sources = [
    ...new Set(
      data.content.flatMap((part) =>
        (part.citations ?? []).map((cite) => cite.url ?? "").filter(Boolean)
      )
    ),
  ].slice(0, 3)
  const watched = [...new Set(recordings)].slice(0, 3)
  const parts = [text]
  if (sources.length > 0) parts.push(`來源：\n${sources.join("\n")}`)
  if (watched.length > 0) parts.push(`相關錄影：\n${watched.join("\n")}`)
  return { text: parts.join("\n\n"), ...(searched ? { to: recipients } : {}) }
}
