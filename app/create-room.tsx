"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"

import { FormDialog, FormField } from "@/components/form-dialog"
import { lowOn, recordable } from "@/components/recording-badge"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { CloudStatus } from "@/lib/actions/cloud"
import type { ProjectGroup } from "@/lib/portal"

import { createRoom } from "./actions"

// Opens a room and goes straight into it. The title starts filled in, so
// the start button is the one press needed. The group names where the
// recording is filed in GitLab; without one it goes under the member.
/** The select's value for no project: a real value, so it reads as chosen. */
const SELF = "~self"

export function CreateRoom({
  groups,
  name,
  cloud,
}: {
  groups: ProjectGroup[]
  /** Where the member's recordings go; null when unknown. */
  cloud: CloudStatus | null
  /** The member's name, used in the default title. */
  name: string
}) {
  const router = useRouter()
  const [group, setGroup] = React.useState(SELF)
  // A room opened now runs about an hour.
  const low = cloud?.linked && lowOn(cloud, 1) ? cloud.hours : null
  const items = [
    { value: SELF, label: "只給自己" },
    ...groups.map((group) => ({ value: group.name, label: group.label })),
  ]
  return (
    <FormDialog
      trigger={<Button>開會議室</Button>}
      title="開會議室"
      submitLabel="開始"
      onSubmit={async (data) => {
        const picked = String(data.get("group") ?? SELF)
        const group = picked === SELF ? "" : picked
        const agenda = String(data.get("agenda") ?? "")
          .split("\n")
          .map((line) =>
            line.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, "").trim()
          )
          .filter(Boolean)
        const result = await createRoom(
          String(data.get("title") ?? "").trim() || undefined,
          group || undefined,
          agenda.length > 0 ? agenda : undefined
        )
        if (!result.ok) {
          toast.error(result.error)
          throw new Error(result.error)
        }
        router.push(`/r/${result.name}`)
      }}
    >
      <FormField label="會議名稱">
        <Input
          name="title"
          maxLength={80}
          defaultValue={`${name} 的會議`}
          autoFocus
        />
      </FormField>
      <FormField label="錄影">
        <div className="flex gap-3">
          <GroupSelect
            items={items}
            value={group}
            onChange={setGroup}
            low={low}
          />
          {cloud && !cloud.linked && cloud.available && (
            <a
              href="/cloud/connect?next=/"
              className={buttonVariants({ variant: "outline" })}
            >
              連結雲端
            </a>
          )}
        </div>
      </FormField>
      <FormField label="議程">
        <Textarea name="agenda" rows={4} placeholder="一行一項" />
      </FormField>
    </FormDialog>
  )
}

function GroupSelect({
  id,
  items,
  value,
  onChange,
  low,
}: {
  id?: string
  items: { value: string; label: string }[]
  value: string
  onChange: (value: string) => void
  /** Hours left in the cloud when a recording may not fit. */
  low: number | null
}) {
  return (
    <Select
      name="group"
      value={value}
      onValueChange={(next) => onChange(String(next ?? ""))}
      items={items}
    >
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
        {low !== null && (
          <Badge variant="warning" className="ml-auto">
            還能錄 {recordable(low)}
          </Badge>
        )}
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
