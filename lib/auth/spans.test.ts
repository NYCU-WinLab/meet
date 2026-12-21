import { SpanStatusCode, trace, type Attributes } from "@opentelemetry/api"
import { betterAuth } from "better-auth"
import { APIError, createAuthEndpoint } from "better-auth/api"
import { afterEach, beforeAll, describe, expect, test } from "bun:test"

// Guards patches/@better-auth%2Fcore@*.patch: a better-auth upgrade that
// drops the patch turns every refused request back into an error span.
type Recorded = {
  name: string
  status?: SpanStatusCode
  attributes: Attributes
  exceptions: number
  ended: boolean
}

const options = {
  baseURL: "http://localhost:3000",
  secret: "a-test-secret-that-is-at-least-32-characters",
  logger: { disabled: true },
}

/** Sends one request through Better Auth and returns the endpoint's span. */
async function handlerSpan(error: Error) {
  const spans: Recorded[] = []
  const startSpan = (name: string) => {
    const seen: Recorded = { name, attributes: {}, exceptions: 0, ended: false }
    spans.push(seen)
    return {
      setAttribute: (key: string, value: string | number) => {
        seen.attributes[key] = value
      },
      setStatus: ({ code }: { code: SpanStatusCode }) => {
        seen.status = code
      },
      recordException: () => {
        seen.exceptions += 1
      },
      end: () => {
        seen.ended = true
      },
    }
  }
  const tracer = {
    startSpan,
    startActiveSpan: (name: string, ...rest: unknown[]) =>
      (rest.at(-1) as (span: unknown) => unknown)(startSpan(name)),
  }
  trace.setGlobalTracerProvider({
    getTracer: () => tracer,
  } as unknown as Parameters<typeof trace.setGlobalTracerProvider>[0])

  const auth = betterAuth({
    ...options,
    plugins: [
      {
        id: "refusal-test",
        endpoints: {
          refuse: createAuthEndpoint("/refuse", { method: "GET" }, async () => {
            throw error
          }),
        },
      },
    ],
  })
  const response = await auth.handler(
    new Request("http://localhost:3000/api/auth/refuse")
  )
  const span = spans.find((s) => s.name === "handler /refuse")
  if (!span) throw new Error("Better Auth made no handler span")
  expect(span.ended).toBe(true)
  return { http: response.status, span }
}

describe("Better Auth handler spans", () => {
  // Better Auth starts loading the OpenTelemetry API at the first span and
  // records nothing until it is there.
  beforeAll(async () => {
    await betterAuth(options).handler(
      new Request("http://localhost:3000/api/auth/ok")
    )
    await import("@opentelemetry/api")
  })
  afterEach(() => trace.disable())

  test.each([
    ["BAD_REQUEST", 400],
    ["UNAUTHORIZED", 401],
  ] as const)("a refusal (%s) is not an error span", async (status, code) => {
    const { http, span } = await handlerSpan(new APIError(status))
    expect(http).toBe(code)
    expect(span.status).toBeUndefined()
    expect(span.exceptions).toBe(0)
    expect(span.attributes["http.response.status_code"]).toBe(code)
  })

  test("a 500 is an error span", async () => {
    const { http, span } = await handlerSpan(
      new APIError("INTERNAL_SERVER_ERROR")
    )
    expect(http).toBe(500)
    expect(span.status).toBe(SpanStatusCode.ERROR)
    expect(span.exceptions).toBe(1)
  })

  test("an unexpected exception is an error span", async () => {
    const { http, span } = await handlerSpan(new Error("connection refused"))
    expect(http).toBe(500)
    expect(span.status).toBe(SpanStatusCode.ERROR)
    expect(span.exceptions).toBe(1)
  })
})
