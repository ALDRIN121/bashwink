import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { grantWorkspaceTrust, verifyEvidenceFile } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { ProviderCompletion, StandaloneConfig, TaskEvent } from "../../src/standalone/types.ts"

function setupFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-exec-code-test-"))
  const home = path.join(root, "profile")
  const workspace = path.join(root, "workspace")
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const resolved = paths({ BASHWINK_HOME: home })
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  const config: StandaloneConfig = {
    version: 1,
    endpointType: "local",
    baseURL: "http://127.0.0.1:8080/v1",
    model: "script-model",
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

function completionWith(toolCalls: ProviderCompletion["toolCalls"]): ProviderCompletion {
  return {
    text: "",
    finishReason: "tool_calls",
    toolCalls,
    toolInputErrors: [],
    usage: { inputTokens: 10, outputTokens: 5 },
  }
}

test(
  "BW-098: execute_code dispatch runs the program sandboxed and records digested evidence",
  { timeout: 120_000, skip: process.platform !== "darwin" },
  async () => {
    const f = setupFixture()
    const events: TaskEvent[] = []
    let step = 0
    const approvals: string[] = []
    try {
      const result = await runTask(
        {
          config: f.config,
          workspace: f.workspace,
          prompt: "run the program",
          trusted: true,
          permissionMode: "manual",
        },
        {
          paths: f.paths,
          env: { ...process.env, TEST_PROVIDER_KEY: "k" },
          onEvent: (e) => events.push(e),
          confirmAction: async (req) => {
            approvals.push(req.kind)
            if (req.kind === "execute_code") {
              assert.match(req.programDigest, /^[a-f0-9]{64}$/)
              assert.match(req.sandboxWarning, /sandbox/)
              return true
            }
            return false
          },
          completeImpl: async () => {
            step += 1
            if (step === 1) {
              return completionWith([
                {
                  id: "c1",
                  name: "execute_code",
                  input: {
                    program: "console.log('wired-ok')\n",
                    programId: "wired-prog",
                    purpose: "prove wiring",
                  },
                },
              ])
            }
            return {
              text: "done",
              finishReason: "stop",
              toolCalls: [],
              toolInputErrors: [],
              usage: { inputTokens: 5, outputTokens: 5 },
            }
          },
        },
      )
      assert.deepEqual(approvals, ["execute_code"])
      const completed = events.filter(
        (e): e is Extract<TaskEvent, { type: "tool_completed" }> => e.type === "tool_completed",
      )
      const execResult = completed.find((e) => e.result.tool === "execute_code")
      if (process.platform === "darwin") {
        assert.equal(execResult?.result.status, "ok", JSON.stringify(execResult))
        assert.equal(execResult?.result.exitCode, 0)
        assert.match(execResult?.result.output ?? "", /outcome: completed/)
        assert.match(execResult?.result.output ?? "", /outputDigest: [a-f0-9]{64}/)
        assert.match(execResult?.result.output ?? "", /policyDigest: [a-f0-9]{64}/)
      } else {
        // No qualified backend: honest unavailable, never an unconfined run.
        assert.match(execResult?.result.output ?? "", /outcome: unavailable/)
      }
      // Evidence: before/after entries for the call verify in the chain.
      const evidenceFile = path.join(f.paths.evidence, "evidence.jsonl")
      const verify = verifyEvidenceFile(evidenceFile)
      assert.equal(verify.ok, true, verify.ok ? "" : verify.reason)
      const lines = readFileSync(evidenceFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      assert.ok(lines.some((l) => JSON.stringify(l).includes('"execute_code"')))
      void result
    } finally {
      f.cleanup()
    }
  },
)

test(
  "BW-098: execute_code denial never runs the program",
  { timeout: 60_000, skip: process.platform !== "darwin" },
  async () => {
    const f = setupFixture()
    const events: TaskEvent[] = []
    let step = 0
    try {
      await runTask(
        {
          config: f.config,
          workspace: f.workspace,
          prompt: "run the program",
          trusted: true,
          permissionMode: "manual",
        },
        {
          paths: f.paths,
          env: { ...process.env, TEST_PROVIDER_KEY: "k" },
          onEvent: (e) => events.push(e),
          confirmAction: async () => false,
          completeImpl: async () => {
            step += 1
            if (step === 1) {
              return completionWith([
                {
                  id: "c1",
                  name: "execute_code",
                  input: { program: "console.log('never')\n", programId: "denied-prog" },
                },
              ])
            }
            return {
              text: "done",
              finishReason: "stop",
              toolCalls: [],
              toolInputErrors: [],
              usage: { inputTokens: 5, outputTokens: 5 },
            }
          },
        },
      )
      const execResult = events.find(
        (e): e is Extract<TaskEvent, { type: "tool_completed" }> =>
          e.type === "tool_completed" && e.result.tool === "execute_code",
      )
      assert.equal(execResult?.result.status, "denied")
      assert.match(execResult?.result.output ?? "", /declined/)
    } finally {
      f.cleanup()
    }
  },
)

test(
  "BW-098: execute_code is disabled in ask mode without a prompt",
  { timeout: 60_000, skip: process.platform !== "darwin" },
  async () => {
    const f = setupFixture()
    const events: TaskEvent[] = []
    let step = 0
    let prompted = false
    try {
      await runTask(
        {
          config: f.config,
          workspace: f.workspace,
          prompt: "run the program",
          trusted: true,
          permissionMode: "ask",
        },
        {
          paths: f.paths,
          env: { ...process.env, TEST_PROVIDER_KEY: "k" },
          onEvent: (e) => events.push(e),
          confirmAction: async () => {
            prompted = true
            return true
          },
          completeImpl: async () => {
            step += 1
            if (step === 1) {
              return completionWith([
                { id: "c1", name: "execute_code", input: { program: "console.log('never')\n" } },
              ])
            }
            return {
              text: "done",
              finishReason: "stop",
              toolCalls: [],
              toolInputErrors: [],
              usage: { inputTokens: 5, outputTokens: 5 },
            }
          },
        },
      )
      assert.equal(prompted, false)
      const execResult = events.find(
        (e): e is Extract<TaskEvent, { type: "tool_completed" }> =>
          e.type === "tool_completed" && e.result.tool === "execute_code",
      )
      assert.equal(execResult?.result.status, "denied")
      assert.match(
        execResult?.result.output ?? "",
        /ask.*execute_code is disabled|execute_code is disabled/s,
      )
    } finally {
      f.cleanup()
    }
  },
)
