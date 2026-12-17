import { z } from "zod"

/**
 * A moment in time. Accepts what `z.coerce.date()` did (an ISO 8601 string or
 * epoch milliseconds, anything `new Date()` reads) and hands `run` a Date.
 *
 * Use this instead of `z.coerce.date()` in an action's input: a bare Date
 * has no JSON Schema, so one such field made `tools/list` fail for every MCP
 * tool. Here the input side is a string or a number, which MCP can describe.
 */
export const dateInput = () =>
  z.codec(
    z.union([z.string(), z.number()]).meta({
      description: "ISO 8601 date-time, e.g. 2026-12-17T09:30:00+08:00",
    }),
    z.date(),
    {
      decode: (value, ctx) => {
        const date = new Date(value)
        if (Number.isNaN(date.getTime()))
          ctx.issues.push({
            code: "invalid_type",
            expected: "date",
            input: value,
          })
        return date
      },
      encode: (date) => date.toISOString(),
    }
  )
