import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { complete } from "../../src/standalone/provider.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  model: "scripted-model",
  baseURL: "http://127.0.0.1:8000/v1",
  credential: { kind: "none" },
  updatedAt: "2026-12-16T00:00:00.000Z",
}
const textReply = (text: string) => ({
  text,
  finishReason: "stop" as const,
  toolCalls: [],
  toolInputErrors: [],
})

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-usage-"))
  const workspace = path.join(dir, "project")
  const home = path.join(dir, "profile")
  mkdirSync(workspace)
  mkdirSync(home)
  const resolved = paths({ BASHWINK_HOME: home })
  grantWorkspaceTrust(resolved.config, workspace, "usage-fixture")
  const run = (
    completeImpl: (request: unknown) => Promise<unknown>,
    options: Record<string, unknown> = {},
  ) =>
    runTask(
      {
        workspace,
        prompt: "Check whether all tests pass.",
        trusted: true,
        config,
        permissionMode: "manual",
        ...options,
      } as never,
      {
        paths: resolved,
        env: { HOME: home, PATH: process.env.PATH },
        confirmAction: async () => false,
        completeImpl,
      } as never,
    )
  return { run, workspace, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test("T04: contradictory partial usage never undercharges the known components (check 5)", async () => {
  const f = fixture()
  try {
    const r = await f.run((req) =>
      complete({
        ...(req as Record<string, unknown>),
        fetchImpl: async () =>
          Response.json({
            choices: [
              { message: { role: "assistant", content: "Hello world" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 55, total_tokens: 1 },
          }),
      } as never),
    )
    assert.equal(r.outcome, "completed")
    assert.ok(
      r.usage.totalTokens >= r.usage.inputTokens + r.usage.outputTokens,
      "Usage = " + JSON.stringify(r.usage),
    )
    assert.ok(r.usage.totalTokens >= 59, "charged total must be at least 55 + estimated 4")
  } finally {
    f.cleanup()
  }
})

test("T04: an empty tool_calls finish cannot silently complete the task (check 6)", async () => {
  const f = fixture()
  try {
    const r = await f.run(async () => ({ ...textReply(""), finishReason: "tool_calls" }))
    assert.notEqual(r.outcome, "completed", "Reported completion with no tool and no answer")
    assert.match(r.stopReason ?? "", /tool/i)
  } finally {
    f.cleanup()
  }
})

test("T04: complete usage is charged exactly once from the reported counters", async () => {
  const f = fixture()
  try {
    const r = await f.run(async () => ({
      ...textReply("Done"),
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }))
    assert.equal(r.usage.inputTokens, 10)
    assert.equal(r.usage.outputTokens, 5)
    assert.equal(r.usage.totalTokens, 15)
  } finally {
    f.cleanup()
  }
})

test("T04: corrected usage crossing the limit stops before the next call", async () => {
  const f = fixture()
  try {
    const r = await f.run(
      async () => ({
        ...textReply("Done"),
        usage: { inputTokens: 100000, outputTokens: 0, totalTokens: 100000 },
      }),
      { budgets: { maxTotalTokens: 10000 } } as never,
    )
    assert.equal(r.outcome, "budget_stopped")
    assert.equal(r.requests, 1)
  } finally {
    f.cleanup()
  }
})
