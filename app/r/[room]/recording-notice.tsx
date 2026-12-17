"use client"

import { useIsRecording, useRoomInfo } from "@livekit/components-react"
import { useParams } from "next/navigation"
import * as React from "react"
import { toast } from "sonner"

import { callMeetingAction } from "@/lib/meeting-actions"
import { noticeIn, type RecordingNotice } from "@/lib/recording-rules"

// Tells everyone in the room that its recording is about to stop by itself,
// or has, and why. The server keeps the notice in the room's metadata
// (lib/recording-watch.ts), so a page opened later shows it too. A toast, so
// it is seen with the panel open on a phone.
const TOAST = "recording-notice"

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("zh-TW", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })

const length = (minutes: number) =>
  minutes >= 60 && minutes % 60 === 0
    ? `${minutes / 60} 小時`
    : `${minutes} 分鐘`

function words({ state, reason, at, minutes }: RecordingNotice) {
  if (state === "warning")
    return reason === "max"
      ? `錄影快滿 ${length(minutes)}，${clock(at)} 停止`
      : `${length(minutes)}沒人說話，錄影 ${clock(at)} 停止`
  if (reason === "max") return `錄影滿 ${length(minutes)}，已停止`
  if (reason === "empty") return "會議室沒人，錄影已停止"
  return "太久沒人說話，錄影已停止"
}

export function RecordingNoticeListener({ guest }: { guest: boolean }) {
  const { room } = useParams<{ room: string }>()
  const { metadata } = useRoomInfo()
  const recording = useIsRecording()
  const notice = noticeIn(metadata)
  // A recording that runs again has not stopped, whatever was said before.
  const shown = notice && !(notice.state === "stopped" && recording)
  const key = shown ? JSON.stringify(notice) : null

  React.useEffect(() => {
    if (!key) return
    const notice = JSON.parse(key) as RecordingNotice
    const keep = async () => {
      const result = await callMeetingAction("keep_recording", { name: room })
      if (!result.ok) toast.error(result.error)
    }
    // Nothing makes one recording longer than the longest allowed, and a
    // guest has no account to ask with.
    const canKeep =
      !guest && !(notice.state === "warning" && notice.reason === "max")
    toast(words(notice), {
      id: TOAST,
      duration: Infinity,
      // It stays until answered, and a phone's controls are at the bottom.
      position: window.matchMedia("(max-width: 767px)").matches
        ? "top-center"
        : undefined,
      action: canKeep
        ? {
            label: notice.state === "warning" ? "繼續錄影" : "再開始錄",
            onClick: () => void keep(),
          }
        : undefined,
    })
    return () => {
      toast.dismiss(TOAST)
    }
  }, [key, room, guest])
  return null
}
