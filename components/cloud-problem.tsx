"use client"

import * as React from "react"
import { toast } from "sonner"

// /cloud/callback sends the member back with ?cloud=<reason> when linking
// failed: says why once, and drops it from the address so a reload does
// not say it again. Rendered after the Toaster, which must listen first.
export function CloudProblem() {
  React.useEffect(() => {
    const url = new URL(window.location.href)
    const reason = url.searchParams.get("cloud")
    if (!reason) return
    toast.error(reason, { duration: 15_000 })
    url.searchParams.delete("cloud")
    window.history.replaceState(null, "", url)
  }, [])
  return null
}
