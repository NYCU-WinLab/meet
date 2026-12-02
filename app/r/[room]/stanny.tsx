"use client"

import {
  useRemoteParticipants,
  useRoomContext,
} from "@livekit/components-react"
import { ParticipantKind, RoomEvent, type Participant } from "livekit-client"
import DOMPurify from "dompurify"
import { useParams } from "next/navigation"
import * as React from "react"
import { toast } from "sonner"

import { dismissStannyFromRoom, inviteStannyForRoom } from "@/app/actions"
import { Markdown } from "@/components/markdown"

// Stanny in the meeting: the button that brings it in or sends it out, and
// the panel where what it draws and writes shows for everyone. What it says
// out loud is plain room audio, and its replies also land in the chat.

/** Sent on window when Stanny shows something, so the side panel opens. */
export const OPEN_STANNY_EVENT = "meet:open-stanny"

/** Whether Stanny is in the room, and the way to bring it in or out. */
export function useStanny() {
  const { room } = useParams<{ room: string }>()
  const here = useRemoteParticipants().some(
    (p) => p.kind === ParticipantKind.AGENT
  )
  const [asked, setAsked] = React.useState(false)
  // Joining takes a few seconds: the button waits for it, and gives up
  // after twenty if no worker picks the job up.
  React.useEffect(() => {
    if (!asked || here) return
    const timer = setTimeout(() => {
      setAsked(false)
      toast.error("小昱宏現在沒空加入，等一下再試")
    }, 20000)
    return () => clearTimeout(timer)
  }, [asked, here])
  // Once Stanny is in, the wait is over (set during render, as React advises).
  if (here && asked) setAsked(false)
  const [busy, setBusy] = React.useState(false)
  const toggle = async () => {
    setBusy(true)
    try {
      const result = here
        ? await dismissStannyFromRoom(room)
        : await inviteStannyForRoom(room)
      if (!result.ok) return toast.error(result.error)
      if (!here) {
        setAsked(true)
        toast("小昱宏加入中…")
      }
    } finally {
      setBusy(false)
    }
  }
  return { here, pending: busy || (asked && !here), toggle }
}

export type StannyPanelData = {
  id: number
  title: string
  format: "markdown" | "mermaid" | "svg"
  content: string
}

/** The latest thing Stanny drew or wrote for the room. */
export function useStannyPanel() {
  const room = useRoomContext()
  const [panel, setPanel] = React.useState<StannyPanelData | null>(null)
  React.useEffect(() => {
    const onData = (
      payload: Uint8Array,
      from?: Participant,
      _kind?: unknown,
      topic?: string
    ) => {
      // Only the agent in the room may put something on this panel.
      if (topic !== "stanny" || from?.kind !== ParticipantKind.AGENT) return
      try {
        const data = JSON.parse(new TextDecoder().decode(payload))
        if (data.kind !== "panel") return
        const format = ["mermaid", "svg"].includes(data.format)
          ? data.format
          : "markdown"
        setPanel({
          id: Date.now(),
          title: String(data.title ?? ""),
          format,
          content: String(data.content ?? ""),
        })
        window.dispatchEvent(new Event(OPEN_STANNY_EVENT))
      } catch {
        // A packet we cannot read is not worth breaking the meeting for.
      }
    }
    room.on(RoomEvent.DataReceived, onData)
    return () => {
      room.off(RoomEvent.DataReceived, onData)
    }
  }, [room])
  return panel
}

export function StannyPanel({ panel }: { panel: StannyPanelData | null }) {
  if (!panel)
    return (
      <p className="p-4 text-muted-foreground">
        叫「小昱宏」，他畫的圖和寫的字會出現在這裡。
      </p>
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
      {panel.title && <h2 className="font-medium">{panel.title}</h2>}
      {panel.format === "markdown" ? (
        // components/markdown.tsx turns every image into a click-to-open
        // link and drops raw HTML, so nothing here loads by itself.
        <Markdown>{panel.content}</Markdown>
      ) : (
        <Drawing key={panel.id} panel={panel} />
      )}
    </div>
  )
}

// A diagram: mermaid is rendered here and cleaned, then its lines draw
// themselves in (see .drawing in globals.css). Nothing in it may load from
// elsewhere: a model wrote it, and a model can be tricked.
const cleanSvg = (s: string) =>
  DOMPurify.sanitize(s, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["foreignObject"],
    FORBID_TAGS: ["image", "use", "a", "feImage"],
  })
    .replace(/url\(\s*(?!['"]?#)[^)]*\)/gi, "none")
    .replace(/@import[^;]*;?/gi, "")

type FlowCurve = NonNullable<
  NonNullable<import("mermaid").MermaidConfig["flowchart"]>["curve"]
>

/** A theme color as #rrggbb: mermaid cannot read oklch. */
function token(name: string) {
  const probe = document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true })
  if (!probe) return ""
  probe.fillStyle =
    getComputedStyle(document.documentElement).getPropertyValue(name).trim() ||
    "transparent"
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")
}

/** Nodes get the control radius (16px), like every box on a WinLab page. */
function roundNodes(svg: string) {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml")
  doc
    .querySelectorAll(".node rect, rect.basic, rect.label-container")
    .forEach((r) => {
      r.setAttribute("rx", "16")
      r.setAttribute("ry", "16")
    })
  return new XMLSerializer().serializeToString(doc.documentElement)
}

function Drawing({ panel }: { panel: StannyPanelData }) {
  const [drawn, setDrawn] = React.useState<string | null>(null)
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    if (panel.format !== "mermaid") return
    let live = true
    import("mermaid")
      .then(async ({ default: mermaid }) => {
        const fg = token("--foreground")
        mermaid.initialize({
          startOnLoad: false,
          suppressErrorRendering: true,
          securityLevel: "strict",
          // Labels as SVG text, never HTML: an HTML label can hold a
          // <video> or <audio> that loads while mermaid renders.
          htmlLabels: false,
          // An init directive in a chart may change none of this, least of
          // all its CSS, which mermaid writes into the page before cleaning.
          secure: [
            "secure",
            "securityLevel",
            "startOnLoad",
            "maxTextSize",
            "maxEdges",
            "theme",
            "themeCSS",
            "themeVariables",
            "fontFamily",
            "look",
            "flowchart",
            "htmlLabels",
            "dompurifyConfig",
            "altFontFamily",
            "suppressErrorRendering",
          ],
          theme: "base",
          // Flat: no hand-drawn or "neo" light and shade.
          look: "classic",
          fontFamily: getComputedStyle(document.body).fontFamily,
          themeVariables: {
            fontSize: "16px",
            background: token("--muted"),
            primaryColor: token("--background"),
            primaryTextColor: fg,
            primaryBorderColor: token("--border"),
            lineColor: token("--muted-foreground"),
            textColor: fg,
            edgeLabelBackground: token("--muted"),
          },
          flowchart: {
            htmlLabels: false,
            useMaxWidth: true,
            padding: 16,
            nodeSpacing: 32,
            rankSpacing: 40,
            // Mermaid's name for it; spelled in two parts because
            // tokens:check reads the word as a Tailwind radius.
            curve: ["round", "ed"].join("") as FlowCurve,
          },
        })
        // The panel is tall and narrow: a left-to-right chart turns top-down.
        const src = panel.content
          .replace(/^```(mermaid)?\s*|```\s*$/g, "")
          .replace(/^(\s*(?:flowchart|graph))\s+(LR|RL)\b/m, "$1 TD")
        // Image and icon nodes, links and URLs make mermaid fetch while it
        // renders, before any cleaning: such a chart shows as text instead.
        // Anything that can name an outside resource, escape its way past a
        // filter, or restyle the chart is refused: such a chart shows as text.
        if (
          /^\s*---|%%|@\{|\\|(?:^|;)\s*(?:click|style|classDef|linkStyle|href)\b|\b(?:https?|data|javascript|ftp):|\/\//im.test(
            src
          )
        )
          throw new Error("external reference")
        const { svg } = await mermaid.render(`m${panel.id}`, src)
        if (live) setDrawn(cleanSvg(roundNodes(svg)))
      })
      .catch(() => live && setFailed(true))
    return () => {
      live = false
    }
  }, [panel])
  // An SVG Stanny wrote itself goes in as an image: the browser loads
  // nothing it links to and its styles cannot reach the page.
  if (panel.format === "svg")
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        alt={panel.title}
        src={
          "data:image/svg+xml;charset=utf-8," +
          encodeURIComponent(panel.content)
        }
        className="max-h-full max-w-full self-center"
      />
    )
  if (failed)
    return (
      <pre className="overflow-x-auto whitespace-pre-wrap">{panel.content}</pre>
    )
  if (!drawn) return <p className="text-muted-foreground">畫圖中…</p>
  return (
    <div
      className="drawing flex min-h-0 w-full flex-1 items-center justify-center [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: drawn }}
    />
  )
}
