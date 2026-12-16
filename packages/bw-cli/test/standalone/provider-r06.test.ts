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
