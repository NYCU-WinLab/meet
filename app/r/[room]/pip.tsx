"use client"

import {
  useIsSpeaking,
  useLocalParticipant,
  useRoomContext,
  useTrackToggle,
  useTracks,
  VideoTrack,
  type TrackReference,
  type TrackReferenceOrPlaceholder,
} from "@livekit/components-react"
import { RoomEvent, Track, type Participant } from "livekit-client"
import {
  LogOutIcon,
  MicIcon,
  MicOffIcon,
  SquareArrowOutUpLeftIcon,
  VideoIcon,
  VideoOffIcon,
} from "lucide-react"
import * as React from "react"
import { createPortal } from "react-dom"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Toggle } from "@/components/ui/toggle"
import { cn } from "@/lib/utils"

// The mini window: the meeting stays on top while the member works in
// another app or tab. It shows the shared screen when someone shares, else
// the person who spoke last, a few others as small tiles, and the member's
// microphone, camera, back to the tab and leave.
//
// Where the browser has Document Picture-in-Picture (Chromium, Firefox 151)
// the window is ours: React renders into it through a portal while the
// call, its audio and every track stay in this tab, so opening or closing
// it never touches a track. Elsewhere (Safari on macOS and iOS) the browser
// floats 1 video element: the shared screen or the speaker.

type DocumentPip = {
  requestWindow: (options: { width: number; height: number }) => Promise<Window>
  window: Window | null
}

const documentPip = () =>
  (window as unknown as { documentPictureInPicture?: DocumentPip })
    .documentPictureInPicture

const supported = () =>
  documentPip() !== undefined || document.pictureInPictureEnabled === true

/** Opening the mini window by itself when the tab is hidden: off unless the
 * member turns it on, kept in this browser. */
const AUTO_KEY = "meet.pip-auto"

const OTHERS = 3

/** Browser support never changes while the page is open. */
const noStore = () => () => {}

const hasVideo = (t: TrackReferenceOrPlaceholder | undefined) =>
  t?.publication?.track !== undefined && !t.publication.isMuted

/** What the mini window shows: someone else's shared screen first, else the
 * last remote person who spoke (else the first remote, else me); then the
 * others' cameras. */
function useMiniStage() {
  const room = useRoomContext()
  const [lastSpeaker, setLastSpeaker] = React.useState<string | null>(null)
  React.useEffect(() => {
    const onSpeakers = (speakers: Participant[]) => {
      const remote = speakers.find((p) => !p.isLocal)
      if (remote) setLastSpeaker(remote.identity)
    }
    room.on(RoomEvent.ActiveSpeakersChanged, onSpeakers)
    return () => {
      room.off(RoomEvent.ActiveSpeakersChanged, onSpeakers)
    }
  }, [room])
  const tracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { onlySubscribed: false }
  )
  const cameras = tracks.filter((t) => t.source === Track.Source.Camera)
  const share = tracks.find(
    (t) =>
      t.source === Track.Source.ScreenShare &&
      !t.participant.isLocal &&
      hasVideo(t)
  )
  const remotes = cameras.filter((t) => !t.participant.isLocal)
  // Empty for a moment while the member is still joining.
  const featured: TrackReferenceOrPlaceholder | undefined =
    share ??
    remotes.find((t) => t.participant.identity === lastSpeaker) ??
    remotes[0] ??
    cameras[0]
  const others = cameras.filter((t) => t !== featured)
  return { featured, others }
}

/** Copies the page's styles into the mini window. */
function copyStyles(target: Window) {
  for (const sheet of [...document.styleSheets]) {
    try {
      const style = target.document.createElement("style")
      style.textContent = [...sheet.cssRules].map((r) => r.cssText).join("\n")
      target.document.head.append(style)
    } catch {
      if (!sheet.href) continue
      const link = target.document.createElement("link")
      link.rel = "stylesheet"
      link.href = sheet.href
      target.document.head.append(link)
    }
  }
  target.document.title = document.title
  target.document.documentElement.className = document.documentElement.className
  target.document.body.className = "bg-background text-foreground"
}

type Pip = ReturnType<typeof usePipState>

const PipContext = React.createContext<Pip | null>(null)

/** The mini window for the whole meeting: one per room, however many
 * control bars show its menu item. */
export function PipProvider({ children }: { children: React.ReactNode }) {
  const pip = usePipState()
  return (
    <PipContext.Provider value={pip}>
      {children}
      {pip.element}
    </PipContext.Provider>
  )
}

/** The mini window for the More menu: whether this browser has one, whether
 * it is open, the way to open or close it, and the auto-open setting. */
export function usePip() {
  const pip = React.useContext(PipContext)
  if (!pip) throw new Error("usePip outside PipProvider")
  return pip
}

function usePipState() {
  const room = useRoomContext()
  const stage = useMiniStage()
  const canPip = React.useSyncExternalStore(noStore, supported, () => false)
  // Only a browser without Document PiP floats a video; elsewhere the
  // hidden element would decode a track nobody sees.
  const floats = React.useSyncExternalStore(
    noStore,
    () => documentPip() === undefined && document.pictureInPictureEnabled,
    () => false
  )
  const canAuto = React.useSyncExternalStore(
    noStore,
    () => documentPip() !== undefined && "mediaSession" in navigator,
    () => false
  )
  const [auto, setAutoState] = React.useState(() => {
    try {
      return localStorage.getItem(AUTO_KEY) === "on"
    } catch {
      return false
    }
  })
  const [pipWindow, setPipWindow] = React.useState<Window | null>(null)
  const [floating, setFloating] = React.useState(false)
  const video = React.useRef<HTMLVideoElement>(null)

  const setAuto = (on: boolean) => {
    setAutoState(on)
    try {
      localStorage.setItem(AUTO_KEY, on ? "on" : "off")
    } catch {}
  }

  const open = React.useCallback(async () => {
    const api = documentPip()
    if (api) {
      if (api.window) return
      try {
        const opened = await api.requestWindow({ width: 420, height: 320 })
        copyStyles(opened)
        opened.addEventListener("pagehide", () => setPipWindow(null))
        setPipWindow(opened)
      } catch {
        toast.error("開不了子母畫面")
      }
      return
    }
    // Safari: float the shared screen or the speaker.
    const element = video.current
    if (!element || !document.pictureInPictureEnabled) {
      toast.error("這個瀏覽器不支援子母畫面")
      return
    }
    try {
      await element.requestPictureInPicture()
      setFloating(true)
    } catch {
      toast.error("沒有可以浮動的畫面")
    }
  }, [])

  const close = React.useCallback(() => {
    documentPip()?.window?.close()
    if (document.pictureInPictureElement)
      void document.exitPictureInPicture().catch(() => {})
  }, [])

  // Leaving the room, or the meeting going away, closes the mini window.
  React.useEffect(() => {
    room.on(RoomEvent.Disconnected, close)
    return () => {
      room.off(RoomEvent.Disconnected, close)
      close()
    }
  }, [room, close])

  // The floating video follows what the mini window would show. The new
  // track goes in before the old one comes out, so the element never loses
  // its stream and Safari keeps it floating.
  const featuredTrack =
    floats && hasVideo(stage.featured)
      ? stage.featured?.publication?.track
      : undefined
  const attached = React.useRef<Track | null>(null)
  React.useEffect(() => {
    const element = video.current
    if (!element || attached.current === featuredTrack) return
    if (!featuredTrack) {
      // Nobody with video is featured: drop the old track instead of
      // leaving a frozen or wrong frame in the floating window.
      attached.current?.detach(element)
      attached.current = null
      return
    }
    featuredTrack.attach(element)
    attached.current?.detach(element)
    attached.current = featuredTrack
  }, [featuredTrack])
  React.useEffect(() => {
    const element = video.current
    if (!element) return
    const left = () => setFloating(false)
    element.addEventListener("leavepictureinpicture", left)
    return () => {
      element.removeEventListener("leavepictureinpicture", left)
      attached.current?.detach(element)
      attached.current = null
    }
  }, [floats])

  // With the setting on, Chromium opens the mini window when the tab is
  // hidden mid-call (the enterpictureinpicture media action).
  React.useEffect(() => {
    if (!auto || !canAuto) return
    const action = "enterpictureinpicture" as MediaSessionAction
    try {
      navigator.mediaSession.setActionHandler(action, () => void open())
    } catch {
      return
    }
    return () => {
      try {
        navigator.mediaSession.setActionHandler(action, null)
      } catch {}
    }
  }, [auto, canAuto, open])

  const active = pipWindow !== null || floating
  const toggle = () => (active ? close() : void open())
  const element = (
    <>
      {/* Sized like a real tile: adaptive stream picks the video layer
          from the element's size, and a 1px element would get the lowest. */}
      {floats && (
        <video
          ref={video}
          muted
          playsInline
          autoPlay
          aria-hidden
          width={640}
          height={360}
          className="pointer-events-none fixed top-0 left-0 -z-10 h-90 w-160 max-w-none opacity-0"
        />
      )}
      {pipWindow &&
        createPortal(
          <MiniWindow
            stage={stage}
            onBack={() => {
              window.focus()
              pipWindow.close()
            }}
          />,
          pipWindow.document.body
        )}
    </>
  )
  return {
    supported: canPip,
    active,
    toggle,
    element,
    auto: canAuto ? { on: auto, set: setAuto } : null,
  }
}

function MiniWindow({
  stage,
  onBack,
}: {
  stage: ReturnType<typeof useMiniStage>
  onBack: () => void
}) {
  const room = useRoomContext()
  const { isMicrophoneEnabled, isCameraEnabled } = useLocalParticipant()
  const mic = useTrackToggle({ source: Track.Source.Microphone })
  const camera = useTrackToggle({ source: Track.Source.Camera })
  const shown = stage.others.slice(0, OTHERS)
  const more = stage.others.length - shown.length
  return (
    <div className="fixed inset-0 flex flex-col gap-2 bg-background p-2">
      {stage.featured ? (
        <MiniTile trackRef={stage.featured} className="min-h-0 flex-1" />
      ) : (
        <div className="min-h-0 flex-1 rounded-menu bg-muted" />
      )}
      {shown.length > 0 && (
        // A short window keeps the featured video and the controls only.
        <div className="flex h-16 shrink-0 gap-2 [@media(max-height:239px)]:hidden">
          {shown.map((t) => (
            <MiniTile
              key={t.participant.identity}
              trackRef={t}
              small
              className="aspect-video h-full"
            />
          ))}
          {more > 0 && (
            <span className="flex aspect-video h-full items-center justify-center rounded-control bg-muted text-muted-foreground">
              +{more}
            </span>
          )}
        </div>
      )}
      <div className="flex shrink-0 items-center gap-2">
        <Toggle
          variant="alert"
          pressed={isMicrophoneEnabled}
          aria-label={isMicrophoneEnabled ? "關麥克風" : "開麥克風"}
          title={isMicrophoneEnabled ? "關麥克風" : "開麥克風"}
          disabled={mic.pending}
          onPressedChange={() => void mic.toggle()}
          offIcon={<MicOffIcon />}
        >
          <MicIcon />
        </Toggle>
        <Toggle
          variant="alert"
          pressed={isCameraEnabled}
          aria-label={isCameraEnabled ? "關鏡頭" : "開鏡頭"}
          title={isCameraEnabled ? "關鏡頭" : "開鏡頭"}
          disabled={camera.pending}
          onPressedChange={() => void camera.toggle()}
          offIcon={<VideoOffIcon />}
        >
          <VideoIcon />
        </Toggle>
        <span className="flex-1" />
        <Button
          variant="outline"
          size="icon"
          aria-label="回到會議分頁"
          title="回到會議分頁"
          onClick={onBack}
        >
          <SquareArrowOutUpLeftIcon />
        </Button>
        <Button
          variant="destructive"
          size="icon"
          aria-label="離開會議"
          title="離開會議"
          onClick={() => room.disconnect()}
        >
          <LogOutIcon />
        </Button>
      </div>
    </div>
  )
}

/** One participant in the mini window: their video or their initial, their
 * name, and a ring while they speak. */
function MiniTile({
  trackRef,
  small = false,
  className,
}: {
  trackRef: TrackReferenceOrPlaceholder
  small?: boolean
  className?: string
}) {
  const { participant } = trackRef
  const screen = trackRef.source === Track.Source.ScreenShare
  const speaking = useIsSpeaking(participant)
  const name = participant.name || participant.identity
  return (
    <div
      className={cn(
        "relative overflow-hidden bg-muted transition-all duration-state",
        small ? "rounded-control" : "rounded-menu",
        className
      )}
    >
      {hasVideo(trackRef) ? (
        <VideoTrack
          trackRef={trackRef as TrackReference}
          className={cn(
            "absolute inset-0 size-full",
            screen ? "object-contain" : "object-cover",
            participant.isLocal && !screen && "-scale-x-100"
          )}
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          <span
            className={cn(
              "flex items-center justify-center rounded-full bg-primary font-medium text-primary-foreground",
              small ? "size-8" : "size-14 text-title"
            )}
          >
            {name.slice(0, 1)}
          </span>
        </div>
      )}
      <div
        className={cn(
          "absolute flex w-fit max-w-full rounded-control bg-overlay backdrop-blur-md",
          small
            ? "right-0.5 bottom-0.5 left-0.5 px-2"
            : "right-1 bottom-1 left-1 px-3 py-1"
        )}
      >
        <span className="truncate">{screen ? `${name} 的螢幕` : name}</span>
      </div>
      {/* Inside the tile, as in components/call.tsx: nothing can cut it off. */}
      {speaking && !screen && (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 ring-2 ring-primary ring-inset",
            small ? "rounded-control" : "rounded-menu"
          )}
        />
      )}
    </div>
  )
}
