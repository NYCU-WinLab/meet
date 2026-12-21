"use client"

import * as React from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"

import { retryCopyAction } from "../../actions"

// Tries again to save a recording to the opener's cloud, after they made
// room or linked it.
export function RetryCopy({ id }: { id: string }) {
  const [pending, start] = React.useTransition()
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const result = await retryCopyAction(id)
          if (!result.ok) toast.error(result.error)
          else toast.success("會再存一次")
        })
      }
    >
      再存一次
    </Button>
  )
}
