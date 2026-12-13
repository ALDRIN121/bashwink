import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import {
  assessAction,
  type PreparedAction,
  type PolicyContext,
} from "../../src/standalone/action-policy.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { PermissionMode, StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

function taskEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    BW_TEST_KEY: "fixture-value",
  }
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-audit-094-"))
  const rawWorkspace = path.join(root, "workspace")
  mkdirSync(rawWorkspace)
  writeFileSync(path.join(rawWorkspace, "a.test.cjs"), 'require("node:test")("ok", () => {})\n')
  writeFileSync(path.join(rawWorkspace, "b.js"), "first\n")
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, rawWorkspace, "fixture")
  const boundary = createBoundaryContext(rawWorkspace, dirs, config)
  const workspace = boundary.workspace
  createStandaloneContract(dirs.data, workspace, {
    objective: "Check example",
    allowedPaths: ["a.test.cjs", "b.js"],
    criteria: [
      { id: "works", statement: "Example runs and passes", command: "node --test a.test.cjs" },
    ],
  })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  return {
    root,
    workspace,
    dirs,
    contract,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const testCall = {
  id: "t1",
  name: "run_command",
  input: { command: "node", args: ["--test", "a.test.cjs"] },
}

test("AUDIT-094: workspace change during approval refuses dispatch with zero backend effects", async () => {
  const f = fixture()
  try {
    let turn = 0
    let prompts = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "run tests",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "manual",
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => {
          prompts += 1
          // The test file changes while the user is at the prompt. The approved
          // command must be revalidated against live inputs and refused.
          writeFileSync(
            path.join(f.workspace, "a.test.cjs"),
            'require("node:test")("changed", () => {})\n',
          )
          return "once"
        },
        completeImpl: async () =>
          turn++ === 0
            ? {
                text: "",
                finishReason: "tool_calls" as const,
                toolCalls: [testCall],
                toolInputErrors: [],
              }
            : { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] },
      },
    )
    assert.equal(prompts, 1)
    const executed = result.commands.filter((c) => c.decision === "approved" && c.exitCode !== null)
    assert.equal(executed.length, 0, "stale-approved command dispatched after workspace change")
    assert.equal(result.actions?.find((a) => a.callId === "t1")?.decision, "deny")
  } finally {
    f.cleanup()
  }
})

test("AUDIT-094: an unchanged workspace during approval still dispatches (positive control)", async () => {
  const f = fixture()
  try {
    let turn = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "run tests",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "manual",
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => "once",
        completeImpl: async () =>
          turn++ === 0
            ? {
                text: "",
                finishReason: "tool_calls" as const,
                toolCalls: [testCall],
                toolInputErrors: [],
              }
            : { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] },
      },
    )
    assert.equal(result.claimStatus, "verified")
  } finally {
    f.cleanup()
  }
})

function cmdAction(executable: string, argv: string[]): PreparedAction {
  return {
    actor: "main",
    origin: "model",
    tool: "run_command",
    executable,
    argv,
    cwd: "/ws",
    contentHash: "h",
  }
}

function ctx(mode: PermissionMode, over: Partial<PolicyContext> = {}): PolicyContext {
  return { workspace: "/ws", trusted: true, mode, scopeAllows: true, ...over }
}

test("AUDIT-094: unknown command effects are classified conservatively, never auto-allowed", () => {
  const unknown = cmdAction("frobnicate-xyz", ["--weird-flag"])
  for (const mode of ["auto", "accept-edits", "smart"] as const) {
    const a = assessAction(unknown, ctx(mode))
    assert.notEqual(a.decision, "allow", `${mode} auto-allowed an unknown command effect`)
    assert.ok(
      a.risk === "high" || a.decision === "review" || a.decision === "ask",
      `${mode}: ${JSON.stringify(a)}`,
    )
  }
})

test("AUDIT-094: BLOCKED actions carry no approval path (decision block, never ask)", () => {
  const edit: PreparedAction = {
    actor: "main",
    origin: "model",
    tool: "edit_file",
    target: "a.txt",
    contentHash: "h1",
    cwd: "/ws",
  }
  const blocked = [
    assessAction(edit, ctx("auto", { trusted: false })),
    assessAction(edit, ctx("manual", { scopeAllows: false })),
    assessAction(edit, ctx("smart", { budgetExhausted: true })),
    assessAction(edit, ctx("accept-edits", { planScope: new Set(["b.txt"]) })),
  ]
  for (const a of blocked) {
    assert.equal(a.decision, "block")
    assert.equal(a.level, "blocked")
  }
  // HIGH risk asks exactly once (fresh decision), distinct from BLOCKED.
  const high = assessAction(cmdAction("node", ["-e", "process.exit(0)"]), ctx("auto"))
  assert.equal(high.risk, "high")
  assert.equal(high.decision, "ask")
  assert.equal(high.level, "red")
})

test("AUDIT-094: read-only known commands stay low; known test runners stay medium", () => {
  assert.equal(assessAction(cmdAction("git", ["status"]), ctx("auto")).risk, "low")
  assert.equal(
    assessAction(cmdAction("node", ["--test", "a.test.cjs"]), ctx("auto")).risk,
    "medium",
  )
})
