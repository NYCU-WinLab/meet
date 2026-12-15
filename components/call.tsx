"use client"

import { MicOffIcon, PhoneOffIcon, SignalLowIcon } from "lucide-react"
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Toggle } from "@/components/ui/toggle"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

// The pieces of a voice and video call, shared by meet.winlab.tw and portal
// chat: the tiles of the people in it, the grid they sit in, and the bar of
// controls. They hold no media library: the app passes the video element
// and the states it reads from its own (LiveKit) hooks, so the look stays
// one copy while each app keeps its own behavior (raised hands, reactions,
// moderation) in the slots.

/** Tiles side by side on a wide screen, stacked on a phone held upright. */
function callColumns(count: number) {
  if (count <= 1) return "grid-cols-1"
  if (count <= 2) return "grid-cols-1 landscape:grid-cols-2"
  if (count <= 4) return "grid-cols-2"
  if (count <= 9) return "grid-cols-2 landscape:grid-cols-3"
  return "grid-cols-2 landscape:grid-cols-4"
}

/** The call's tiles, filling the space it is given, in equal rows. */
function CallGrid({
  count,
  className,
  children,
}: {
  /** How many tiles: picks the columns. */
  count: number
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      data-slot="call-grid"
      className={cn(
        "grid min-h-0 flex-1 auto-rows-fr gap-4",
        callColumns(count),
        className
      )}
    >
      {children}
    </div>
  )
}

/**
 * One person in a call, or one shared screen: their video when it is on,
 * the first letter of their name when it is not, a ring while they speak,
 * and a chip with the name, a mark when the microphone is off and one when
 * the connection is weak.
 */
function CallTile({
  name,
  video,
  screen = false,
  speaking = false,
  micOff = false,
  weak = false,
  chip,
  action,
  className,
  children,
}: {
  name: string
  /** The video element, or nothing when the camera is off. */
  video?: React.ReactNode
  /** A shared screen: shown whole, named after its owner, no ring. */
  screen?: boolean
  speaking?: boolean
  micOff?: boolean
  /** The connection is poor or lost. */
  weak?: boolean
  /** More marks in the name chip, after the name. */
  chip?: React.ReactNode
  /** A button in the top-right corner, such as pin. */
  action?: React.ReactNode
  className?: string
  /** Overlays over the tile (a raised hand, reactions). */
  children?: React.ReactNode
}) {
  return (
    <div
      data-slot="call-tile"
      className={cn(
        // Concentric corners: the tile is rounded-menu, its chips are
        // rounded-control and sit 4px in, like rows in a menu.
        "relative overflow-hidden rounded-menu bg-muted transition-all duration-state",
        !screen && "min-h-0",
        className
      )}
    >
      {video ?? (
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="flex size-16 items-center justify-center rounded-full bg-primary text-title font-medium text-primary-foreground">
            {Array.from(name.trim())[0] ?? "?"}
          </span>
        </div>
      )}
      <div className="absolute right-1 bottom-1 left-1 flex w-fit max-w-full items-center gap-2 rounded-control bg-overlay px-3 py-1 backdrop-blur-md">
        <span className="truncate">{screen ? `${name} 的螢幕` : name}</span>
        {!screen && micOff && (
          <MicOffIcon aria-label="麥克風已關" className="size-4 shrink-0" />
        )}
        {!screen && weak && (
          <SignalLowIcon
            aria-label="連線不穩"
            className="size-4 shrink-0 text-destructive"
          />
        )}
        {chip}
      </div>
      {children}
      {/* Drawn inside the tile and over the video: a ring outside it is cut
          off by whatever scrolls or clips around the grid. */}
      {!screen && (
        <span
          aria-hidden
          data-slot="call-speaking"
          data-speaking={speaking}
          className={cn(
            "pointer-events-none absolute inset-0 rounded-menu ring-2 ring-primary transition-opacity duration-state ring-inset",
            !speaking && "opacity-0"
          )}
        />
      )}
      {action && <div className="absolute top-1 right-1">{action}</div>}
    </div>
  )
}

/** Class for the video element inside a tile: fills it, a camera cropped
 * to fit, a screen shown whole, your own camera mirrored. */
function callVideoClass({
  screen = false,
  mirrored = false,
}: {
  screen?: boolean
  mirrored?: boolean
}) {
  return cn(
    "absolute inset-0 size-full",
    screen ? "object-contain" : "object-cover",
    mirrored && !screen && "-scale-x-100"
  )
}

/** The row of controls. On a phone its ends line up with the stage's edges
 * and the controls share what is left. */
function CallControls({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      data-slot="call-controls"
      className={cn(
        "flex items-center gap-1 max-md:w-full max-md:justify-between md:gap-3",
        className
      )}
    >
      {children}
    </div>
  )
}

/** A thin line between groups of controls, hidden on a phone. */
function CallDivider() {
  return (
    <span
      aria-hidden
      className="mx-1 h-6 w-px shrink-0 bg-border max-md:hidden"
    />
  )
}

/**
 * One control: a toggle whose fill and icon say its state, with a tip that
 * names what pressing it does. "alert" is for a device (microphone,
 * camera), where off is the state that stands out.
 */
function CallControl({
  label,
  pressed,
  variant,
  pending,
  badge,
  onClick,
  offIcon,
  children,
}: {
  label: string
  pressed: boolean
  variant?: "default" | "alert"
  pending?: boolean
  /** A count in the corner, such as unread messages; 0 hides it. */
  badge?: number
  onClick: () => void
  /** The icon while off, when the two states have their own. */
  offIcon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle
            variant={variant}
            pressed={pressed}
            aria-label={label}
            disabled={pending}
            onPressedChange={() => onClick()}
            offIcon={offIcon}
            className={badge === undefined ? undefined : "relative"}
          />
        }
      >
        {children}
        {badge !== undefined && (
          <CallBadge count={badge} className="absolute -top-2 -right-2" />
        )}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** The red button that leaves (or ends) the call. */
function CallLeave({
  label = "離開通話",
  onClick,
  children,
}: {
  label?: string
  onClick: () => void
  /** The icon; a hung-up phone by default. */
  children?: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="destructive"
            size="icon"
            aria-label={label}
            onClick={onClick}
          />
        }
      >
        {children ?? <PhoneOffIcon />}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** A count that grows in and shrinks out. It keeps the last number while
 * it leaves, so the digit does not vanish before the dot does. */
function CallBadge({
  count,
  label,
  className,
}: {
  count: number
  /** Read aloud instead of the bare number. */
  label?: string
  className?: string
}) {
  const [shown, setShown] = React.useState(count)
  if (count > 0 && count !== shown) setShown(count)
  return (
    <span
      aria-hidden={label === undefined || count === 0}
      aria-label={count > 0 ? label : undefined}
      className={cn(
        "flex size-5 items-center justify-center rounded-full bg-destructive text-primary-foreground tabular-nums transition-all duration-state motion-reduce:scale-100",
        count === 0 && "scale-0 opacity-0",
        className
      )}
    >
      {shown}
    </span>
  )
}

/**
 * Moves an element with a microphone: its scale along one axis follows the
 * loudest sample, rising at once and falling slowly so speech reads as a
 * level and not a flicker. The element is written directly, never through
 * React state, and only when the value moves a whole step.
 */
function useMicLevel(
  track: MediaStreamTrack | undefined,
  bar: React.RefObject<HTMLElement | null>,
  axis: "x" | "y"
) {
  React.useEffect(() => {
    const element = bar.current
    if (!track || !element) return
    const context = new AudioContext()
    const source = context.createMediaStreamSource(new MediaStream([track]))
    const analyser = context.createAnalyser()
    analyser.fftSize = 512
    source.connect(analyser)
    const samples = new Uint8Array(analyser.fftSize)
    const scale = axis === "x" ? "scaleX" : "scaleY"
    let level = 0
    let written = -1
    let frame = 0
    const draw = () => {
      analyser.getByteTimeDomainData(samples)
      let peak = 0
      for (const sample of samples)
        peak = Math.max(peak, Math.abs(sample - 128))
      level = Math.max(Math.min(1, (peak / 128) * 2.5), level * 0.9)
      const next = Math.round(level * 50) / 50
      if (next !== written) {
        element.style.transform = `${scale}(${next})`
        written = next
      }
      frame = requestAnimationFrame(draw)
    }
    draw()
    return () => {
      cancelAnimationFrame(frame)
      void context.close()
      element.style.transform = ""
    }
  }, [track, bar, axis])
}

/** Your own voice as a tint that rises inside the microphone control:
 * proof the right microphone is picked up. Put it in a `relative` wrapper
 * with the control. */
function CallMicLevel({ track }: { track?: MediaStreamTrack }) {
  const bar = React.useRef<HTMLSpanElement>(null)
  useMicLevel(track, bar, "y")
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-control"
    >
      <span
        ref={bar}
        data-slot="mic-level"
        className="absolute inset-0 origin-bottom scale-y-0 bg-primary/25"
      />
    </span>
  )
}

export {
  CallBadge,
  CallControl,
  CallControls,
  CallDivider,
  CallGrid,
  CallLeave,
  CallMicLevel,
  CallTile,
  callColumns,
  callVideoClass,
  useMicLevel,
}
