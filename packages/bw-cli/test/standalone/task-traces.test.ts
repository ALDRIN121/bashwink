import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { ProviderCompletion, StandaloneConfig, TaskEvent } from "../../src/standalone/types.ts"

function setup(files: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-trace-test-"))
  const home = path.join(root, "profile")
  const workspace = path.join(root, "workspace")
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  for (const [rel, content] of Object.entries(files))
    writeFileSync(path.join(workspace, rel), content, "utf8")
  const resolved = paths({ BASHWINK_HOME: home })
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  const config: StandaloneConfig = {
    version: 1,
    endpointType: "local",
    baseURL: "http://127.0.0.1:8080/v1",
    model: "trace-model",
    credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
    updatedAt: "2026-11-25T00:00:00.000Z",
  }
  return {
    root,
    workspace,
    paths: resolved,
    config,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function reply(partial: Partial<ProviderCompletion> = {}): ProviderCompletion {
  return { text: "", finishReason: "stop", toolCalls: [], toolInputErrors: [], ...partial }
}

/** Normalize lifecycle events: drop streaming text, temp paths and volatile identifiers. */
function project(events: TaskEvent[]): string[] {
  const out: string[] = []
  for (const event of events) {
    switch (event.type) {
      case "task_started":
      case "turn_started":
      case "model_requested":
      case "model_responded":
      case "assistant_text":
        out.push(`${event.type}:${"step" in event ? event.step : ""}`)
        break
      case "tool_proposed":
        out.push(`tool_proposed:${event.tool}`)
        break
      case "tool_approved":
        out.push(`tool_approved:${event.tool}:${event.relativePath ?? ""}`)
        break
      case "tool_denied":
        out.push(`tool_denied:${event.tool}`)
        break
      case "tool_completed":
        out.push(`tool_completed:${event.result.status}`)
        break
      case "task_finished":
        out.push(
          `task_finished:${event.result.outcome}:${event.result.changedFiles.join(",")}:${event.result.commands.length}`,
        )
        break
      default:
        break
    }
  }
  return out
}

test("T17 trace: successful edit keeps ordering, side effect, status and evidence refs", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const events: TaskEvent[] = []
    const completions = [
      reply({
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call-1",
            name: "edit_file",
            input: { path: "a.txt", oldText: "old", newText: "new" },
          },
        ],
      }),
      reply({ text: "Done." }),
    ]
    const result = await runTask(
      { workspace: f.workspace, prompt: "Update a.txt", trusted: true, config: f.config },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => true,
        onEvent: (event) => events.push(event),
        completeImpl: async () => completions.shift()!,
      },
    )
    assert.deepEqual(project(events), [
      "task_started:",
      "turn_started:1",
      "model_requested:1",
      "model_responded:1",
      "tool_proposed:edit_file",
      "tool_approved:edit_file:a.txt",
      "tool_completed:ok",
      "turn_started:2",
      "model_requested:2",
      "model_responded:2",
      "turn_started:3",
      "model_requested:3",
      "task_finished:completed:a.txt:0",
    ])
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "new value\n")
    assert.equal(result.outcome, "completed")
    assert.equal(result.requests, 3)
    assert.ok(result.usage.inputTokens + result.usage.outputTokens > 0)
    assert.ok(result.evidenceFile.endsWith("evidence.jsonl"))
    assert.ok(result.runRecordFile.endsWith(".json"))
  } finally {
    f.cleanup()
  }
})

test("T17 trace: refused edit leaves file unchanged and records denial", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const events: TaskEvent[] = []
    const completions = [
      reply({
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call-1",
            name: "edit_file",
            input: { path: "a.txt", oldText: "old", newText: "new" },
          },
        ],
      }),
      reply({ text: "I did not change it." }),
    ]
    const result = await runTask(
      { workspace: f.workspace, prompt: "Update a.txt", trusted: true, config: f.config },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => false,
        onEvent: (event) => events.push(event),
        completeImpl: async () => completions.shift()!,
      },
    )
    const trace = project(events)
    assert.ok(
      trace.indexOf("tool_approved:edit_file:a.txt") < trace.indexOf("tool_denied:edit_file"),
    )
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "old value\n")
    assert.equal(result.changedFiles.includes("a.txt"), false)
    assert.equal(result.outcome, "completed")
  } finally {
    f.cleanup()
  }
})

test("T17 trace: tool error is reported to the model and preserved in outcome", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const events: TaskEvent[] = []
    const completions = [
      reply({
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call-1",
            name: "edit_file",
            input: { path: "a.txt", oldText: "old", newText: "new" },
          },
        ],
      }),
      reply({ text: "The edit could not be applied." }),
    ]
    const result = await runTask(
      { workspace: f.workspace, prompt: "Update a.txt", trusted: true, config: f.config },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => {
          // Mutate between preview and apply to force a stale-edit dispatch error.
          writeFileSync(path.join(f.workspace, "a.txt"), "changed meanwhile\n", "utf8")
          return true
        },
        onEvent: (event) => events.push(event),
        completeImpl: async () => completions.shift()!,
      },
    )
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "changed meanwhile\n")
    assert.ok(
      events.some((event) => event.type === "tool_completed" && event.result.status === "error"),
    )
    assert.ok(
      events.some((event) => event.type === "tool_completed" && event.result.tool === "edit_file"),
    )
    assert.ok(events.some((event) => event.type === "model_requested" && event.step === 2))
    assert.equal(result.changedFiles.length, 0)
  } finally {
    f.cleanup()
  }
})

test("T17 trace: budget stop after a completed edit charges requests and keeps the edit", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const events: TaskEvent[] = []
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "Update a.txt",
        trusted: true,
        config: f.config,
        budgets: { maxRequests: 1 },
      },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => true,
        onEvent: (event) => events.push(event),
        completeImpl: async () =>
          reply({
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "call-1",
                name: "edit_file",
                input: { path: "a.txt", oldText: "old", newText: "new" },
              },
            ],
          }),
      },
    )
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "new value\n")
    assert.equal(result.outcome, "budget_stopped")
    assert.equal(result.requests, 1)
    assert.ok(
      events.some(
        (event) => event.type === "task_finished" && event.result.outcome === "budget_stopped",
      ),
    )
  } finally {
    f.cleanup()
  }
})

test("T17 trace: malformed tool arguments become an error result without side effects", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const events: TaskEvent[] = []
    const completions = [
      reply({
        finishReason: "tool_calls",
        toolInputErrors: [{ id: "bad-1", name: "edit_file", raw: '{"path":"a' }],
      }),
      reply({ text: "The arguments were invalid." }),
    ]
    const result = await runTask(
      { workspace: f.workspace, prompt: "Update a.txt", trusted: true, config: f.config },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => true,
        onEvent: (event) => events.push(event),
        completeImpl: async () => completions.shift()!,
      },
    )
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "old value\n")
    assert.ok(
      events.some((event) => event.type === "tool_completed" && event.result.status === "error"),
    )
    assert.equal(result.changedFiles.length, 0)
    assert.equal(result.outcome, "completed")
  } finally {
    f.cleanup()
  }
})

test("T17 trace: cancellation between response and dispatch stops before side effects", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const abort = new AbortController()
    const events: TaskEvent[] = []
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "Update a.txt",
        trusted: true,
        config: f.config,
        signal: abort.signal,
      },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => true,
        onEvent: (event) => events.push(event),
        completeImpl: async () => {
          abort.abort()
          return reply({
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "call-1",
                name: "edit_file",
                input: { path: "a.txt", oldText: "old", newText: "new" },
              },
            ],
          })
        },
      },
    )
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "old value\n")
    assert.equal(result.outcome, "cancelled")
    assert.equal(
      events.some((event) => event.type === "tool_completed"),
      false,
    )
    assert.ok(
      events.some(
        (event) => event.type === "task_finished" && event.result.outcome === "cancelled",
      ),
    )
  } finally {
    f.cleanup()
  }
})

test("T17 trace: resumed task receives prior tool exchange via history", async () => {
  const f = setup({ "a.txt": "old value\n" })
  try {
    const first = await runTask(
      { workspace: f.workspace, prompt: "Update a.txt", trusted: true, config: f.config },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => true,
        completeImpl: (() => {
          const completions = [
            reply({
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "call-1",
                  name: "edit_file",
                  input: { path: "a.txt", oldText: "old", newText: "new" },
                },
              ],
            }),
            reply({ text: "Updated." }),
          ]
          return async () => completions.shift()!
        })(),
      },
    )
    assert.ok((first.messages ?? []).some((message) => message.role === "tool"))
    const seenRoles: string[][] = []
    const second = await runTask(
      {
        workspace: f.workspace,
        prompt: "Continue",
        trusted: true,
        config: f.config,
        history: first.messages ?? [],
      },
      {
        paths: f.paths,
        env: { ...process.env, TEST_PROVIDER_KEY: "secret-val" },
        confirmAction: async () => false,
        completeImpl: async (request) => {
          seenRoles.push(request.messages.map((message) => message.role))
          return reply({ text: "Continued." })
        },
      },
    )
    assert.ok(seenRoles[0]?.includes("tool"))
    assert.ok(seenRoles[0]?.includes("assistant"))
    assert.equal(second.outcome, "completed")
    assert.match(second.finalText, /Continued/)
  } finally {
    f.cleanup()
  }
})
