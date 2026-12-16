import assert from "node:assert/strict"
import test from "node:test"
import { complete, modelUsesMaxCompletionTokens } from "../../src/standalone/provider.ts"

const baseConfig = {
  version: 1 as const,
  endpointType: "hosted" as const,
  baseURL: "https://api.example.test/v1",
  credential: { kind: "env" as const, variable: "BW_R06_TEST_KEY" },
  updatedAt: "2026-12-17T00:00:00.000Z",
}

async function captureBody(model: string): Promise<Record<string, unknown>> {
  let body = ""
  await complete({
    config: { ...baseConfig, model },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    maxOutputTokens: 123,
    env: { BW_R06_TEST_KEY: "test-key" },
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      body = String(init?.body ?? "")
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }) as typeof fetch,
  })
  return JSON.parse(body) as Record<string, unknown>
}

test("R06: o-series models use max_completion_tokens; legacy models keep max_tokens", async () => {
  assert.equal(modelUsesMaxCompletionTokens("o4-mini"), true)
  assert.equal(modelUsesMaxCompletionTokens("openai/o1-preview"), true)
  assert.equal(modelUsesMaxCompletionTokens("gpt-4o-mini"), false)
  assert.equal(modelUsesMaxCompletionTokens("gpt-4.1"), false)

  const modern = await captureBody("o4-mini")
  assert.equal(modern["max_completion_tokens"], 123)
  assert.equal(modern["max_tokens"], undefined)

  const legacy = await captureBody("gpt-4o-mini")
  assert.equal(legacy["max_tokens"], 123)
  assert.equal(legacy["max_completion_tokens"], undefined)
})

async function captureWire(options: {
  model: string
  wireProtocol?: "openai-chat" | "anthropic-messages"
  endpointType?: "local" | "hosted"
  baseURL?: string
  tools?: unknown[]
}): Promise<Record<string, unknown>> {
  let body = ""
  const anthropic = options.wireProtocol === "anthropic-messages"
  await complete({
    config: {
      ...baseConfig,
      endpointType: options.endpointType ?? "hosted",
      baseURL: options.baseURL ?? baseConfig.baseURL,
      model: options.model,
      ...(options.wireProtocol ? { wireProtocol: options.wireProtocol } : {}),
    },
    messages: [{ role: "user", content: "hi" }],
    tools: (options.tools ?? []) as never[],
    maxOutputTokens: 123,
    env: { BW_R06_TEST_KEY: "test-key" },
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      body = String(init?.body ?? "")
      if (anthropic) {
        return Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }) as typeof fetch,
  })
  return JSON.parse(body) as Record<string, unknown>
}

test("R06: anthropic-messages keeps max_tokens and never sends max_completion_tokens (even for o-series names)", async () => {
  const body = await captureWire({
    model: "o4-mini",
    wireProtocol: "anthropic-messages",
    baseURL: "https://api.example.test/anthropic",
  })
  assert.equal(body["max_tokens"], 123)
  assert.equal(body["max_completion_tokens"], undefined)
  assert.equal(
    "tools" in body,
    false,
    "empty tool list must not send a tools key (text-only request)",
  )
  assert.equal(body["stream"], false)
})

test("R06: local compatible endpoint uses the same model-specific output-limit field", async () => {
  const localBase = "http://127.0.0.1:11434/v1"
  const legacy = await captureWire({
    model: "gpt-4o-mini",
    endpointType: "local",
    baseURL: localBase,
  })
  assert.equal(legacy["max_tokens"], 123)
  assert.equal(legacy["max_completion_tokens"], undefined)
  const modern = await captureWire({ model: "o4-mini", endpointType: "local", baseURL: localBase })
  assert.equal(modern["max_completion_tokens"], 123)
  assert.equal(modern["max_tokens"], undefined)
})

test("R06: unknown model names default conservatively to max_tokens; text-only chat omits tools", async () => {
  const unknown = await captureWire({ model: "acme/coder-7b-instruct" })
  assert.equal(unknown["max_tokens"], 123)
  assert.equal(unknown["max_completion_tokens"], undefined)
  assert.equal("tools" in unknown, false)
  const gpt5 = await captureWire({ model: "openai/gpt-5" })
  assert.equal(gpt5["max_completion_tokens"], 123)
  assert.equal(gpt5["max_tokens"], undefined)
})

test("R06: missing usage is undefined, zero usage is zeros, and unknown endpoints are never asked for stream usage", async () => {
  let rawBody = ""
  let capturedUrl = ""
  const call = async (payload: unknown, stream: boolean) => {
    let seenBody = ""
    const completion = await complete({
      config: { ...baseConfig, model: "gpt-4o-mini" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      maxOutputTokens: 10,
      stream,
      env: { BW_R06_TEST_KEY: "test-key" },
      fetchImpl: (async (url: string, init?: RequestInit) => {
        capturedUrl = String(url)
        seenBody = String(init?.body ?? "")
        return Response.json(payload)
      }) as typeof fetch,
    })
    rawBody = seenBody
    return completion
  }

  const missing = await call(
    {
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    },
    false,
  )
  assert.equal(missing.usage, undefined, "absent usage must stay unknown, never zero")

  const zeros = await call(
    {
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    },
    false,
  )
  assert.deepEqual(zeros.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })
  assert.equal((zeros.usage as { usageInvalid?: boolean } | undefined)?.usageInvalid, undefined)

  await call(
    {
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    },
    true,
  )
  const streamed = JSON.parse(rawBody) as Record<string, unknown>
  assert.equal(streamed["stream"], true)
  assert.equal(
    "stream_options" in streamed,
    false,
    "unknown endpoints must not be asked for stream usage",
  )
  assert.match(capturedUrl, /\/chat\/completions$/)
})
