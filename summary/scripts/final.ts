// Writes the final summary of a past meeting from its saved lines, to check
// the final rewrite on real speech before it ships.
//
//   ANTHROPIC_API_KEY=... bun scripts/final.ts lines.json [kind] [out.json]
//
// lines.json is the `lines` column of live_summaries: [{at, who, text}].
import { readFileSync, writeFileSync } from "node:fs"
import { finalize, initial, shown, type Kind } from "../src/summarize.js"

const [file, kind = "", out] = process.argv.slice(2)
if (!file) throw new Error("usage: final.ts lines.json [kind] [out.json]")
const lines = JSON.parse(readFileSync(file, "utf8"))
const started = Date.now()
const log = console.log
let usage: unknown
console.log = (...parts: unknown[]) => {
  if (parts[1] === "final usage") usage = parts[2]
}
const state = await finalize(initial([], kind as Kind | ""), lines, "replay")
console.log = log
if (out) writeFileSync(out, JSON.stringify(shown(state), null, 2))
console.log(
  JSON.stringify({
    lines: lines.length,
    seconds: Math.round((Date.now() - started) / 1000),
    usage,
    kind: state.kind,
    items: Object.fromEntries(
      shown(state).sections.map(({ title, items }) => [title, items.length])
    ),
    longest: Math.max(
      0,
      ...shown(state).sections.flatMap(({ items }) =>
        items.map((item) => item.length)
      )
    ),
  })
)
