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

// The MCP SDK parses a call's arguments with the action's schema, then the
// handler gives them to runAction. A decoded Date must not be parsed again.
test("runAction takes input the MCP SDK already parsed", async () => {
  const { z } = await import("zod")
  const { runAction } = await import("@/lib/actions/define")
  const input = z.object({ at: dateInput() })
  const action = {
    name: "stub",
    title: "測試",
    description: "A stub action for the date round trip test.",
    kind: "query" as const,
    input,
    run: async (_actor: unknown, { at }: { at: Date }) => at.toISOString(),
  }
  const actor = { userId: "u", via: "mcp" as const }
  const parsed = input.parse({ at: "2026-12-17T01:30:00Z" })
  expect(
    await runAction(action as never, actor, parsed, { parsed: true })
  ).toBe("2026-12-17T01:30:00.000Z")
  expect(
    await runAction(action as never, actor, { at: "2026-12-17T01:30:00Z" })
  ).toBe("2026-12-17T01:30:00.000Z")
})
