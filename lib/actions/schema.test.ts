import { expect, test } from "bun:test"

import { actions } from "@/lib/actions/registry"
import { dateInput } from "@/lib/actions/schema"

// One input that cannot be written as JSON Schema makes `tools/list` fail
// for every MCP tool, so each action that is on MCP must convert. This is the
// conversion the MCP SDK runs.
test("every MCP action's input converts to JSON Schema", () => {
  const failures: string[] = []
  for (const action of actions) {
    if (action.mcpExcludedBecause) continue
    try {
      const json = (
        action.input as unknown as {
          "~standard": {
            jsonSchema: { input: (o: { target: string }) => unknown }
          }
        }
      )["~standard"].jsonSchema.input({ target: "draft-2020-12" })
      expect(json).toBeObject()
    } catch (error) {
      failures.push(`${action.name}: ${(error as Error).message}`)
    }
  }
  expect(failures).toEqual([])
})

test("dateInput reads ISO strings and epoch milliseconds as a Date", () => {
  const schema = dateInput()
  const iso = "2026-12-17T09:30:00+08:00"
  expect(schema.parse(iso)).toEqual(new Date(iso))
  expect(schema.parse(1_800_000_000_000)).toEqual(new Date(1_800_000_000_000))
  expect(schema.parse("2026-12-17")).toBeInstanceOf(Date)
})

test("dateInput rejects what is not a date", () => {
  const schema = dateInput()
  expect(schema.safeParse("not a date").success).toBe(false)
  expect(schema.safeParse(null).success).toBe(false)
  expect(schema.safeParse({}).success).toBe(false)
})
