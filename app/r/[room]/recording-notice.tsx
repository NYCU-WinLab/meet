"use client"

import { useIsRecording, useRoomInfo } from "@livekit/components-react"
import { useParams } from "next/navigation"
import * as React from "react"
import { toast } from "sonner"

import { keepRecordingInRoom } from "@/app/actions"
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
      ? {
          title: `錄影 ${clock(at)} 會停止`,
          description: `一段錄影最長 ${length(minutes)}`,
        }
      : {
          title: `錄影 ${clock(at)} 會停止`,
          description: `已經 ${length(minutes)}沒有人說話，有人說話就會繼續錄`,
        }
  const kept = "，已錄的部分會保留"
  if (reason === "max")
    return {
      title: "錄影已停止",
      description: `一段錄影最長 ${length(minutes)}${kept}`,
    }
  if (reason === "empty")
    return { title: "錄影已停止", description: `會議室沒有人${kept}` }
  return {
    title: "錄影已停止",
    description: `太久沒有人說話${kept}。有人說話會再開始錄`,
  }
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
    const { title, description } = words(notice)
    const keep = async () => {
      const result = await keepRecordingInRoom(room)
      if (!result.ok) toast.error(result.error)
    }
    // Nothing makes one recording longer than the longest allowed, and a
    // guest has no account to ask with.
    const canKeep =
      !guest && !(notice.state === "warning" && notice.reason === "max")
    toast(title, {
      id: TOAST,
      description,
      duration: Infinity,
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
