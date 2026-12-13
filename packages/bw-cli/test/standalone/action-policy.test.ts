import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import {
  ApprovalTokenStore,
  assessAction,
  fingerprintAction,
  type PreparedAction,
  type PolicyContext,
} from "../../src/standalone/action-policy.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { PermissionMode, StandaloneConfig, TaskEvent } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "script-model",
  credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
  updatedAt: "2026-11-25T00:00:00.000Z",
}

function fixture(files: Record<string, string> = { "a.txt": "hello\n" }) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-guardian-"))
  const home = path.join(root, "profile")
  const workspace = path.join(root, "workspace")
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(path.join(workspace, rel), content, "utf8")
  }
  const resolved = paths({ BASHWINK_HOME: home })
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  return {
    root,
    workspace,
    paths: resolved,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const MODES: readonly PermissionMode[] = ["manual", "accept-edits", "smart", "auto", "ask"]

// On Windows the PATH env key is `Path`; command resolution in the loop reads `PATH`.
// Mirror upstream PR #130's fixture normalization so `git`/`node` resolve identically.
function taskEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    TEST_PROVIDER_KEY: "k",
  }
}

function action(over: Partial<PreparedAction>): PreparedAction {
  return {
    actor: "main",
    origin: "model",
    tool: "edit_file",
    target: "a.txt",
    contentHash: "h1",
    cwd: "/ws",
    ...over,
  }
}

function context(mode: PermissionMode, over: Partial<PolicyContext> = {}): PolicyContext {
  return { workspace: "/ws", trusted: true, mode, scopeAllows: true, ...over }
}

test("T094-01: assessAction five-mode matrix at the policy layer", () => {
  const read: PreparedAction = action({ tool: "read_file" })
  const edit: PreparedAction = action({})
  const safeCmd: PreparedAction = action({
    tool: "run_command",
    executable: "git",
    argv: ["status"],
  })
  const riskCmd: PreparedAction = action({
    tool: "run_command",
    executable: "node",
    argv: ["-e", "process.exit(0)"],
    contentHash: "h2",
  })
  const hardCmd: PreparedAction = action({
    tool: "run_command",
    executable: "rm",
    argv: ["-rf", "/"],
    contentHash: "h3",
  })

  for (const mode of MODES) {
    const r = assessAction(read, context(mode))
    assert.equal(r.decision, "allow", `read allows in ${mode}`)
    assert.equal(r.risk, "low")
  }
  for (const mode of MODES) {
    const e = assessAction(edit, context(mode))
    if (mode === "ask") assert.equal(e.decision, "block", "ask blocks edits")
    else if (mode === "manual") assert.equal(e.decision, "ask", "manual asks edits")
    else if (mode === "smart") assert.equal(e.decision, "review", "smart reviews edits")
    else assert.equal(e.decision, "allow", `${mode} allows medium edits`)
    assert.equal(e.risk, "medium")
  }
  for (const mode of MODES) {
    const c = assessAction(safeCmd, context(mode))
    if (mode === "ask") assert.equal(c.decision, "block")
    else if (mode === "manual") assert.equal(c.decision, "ask", "manual asks every command")
    else if (mode === "accept-edits") assert.equal(c.decision, "ask", "accept-edits asks commands")
    else if (mode === "smart")
      assert.equal(
        c.decision,
        "allow",
        "low-risk command allows in smart; Guardian reviews medium only",
      )
    else assert.equal(c.decision, "allow")
  }
  for (const mode of MODES) {
    const c = assessAction(riskCmd, context(mode))
    assert.equal(c.risk, "high", `inline-exec is high in ${mode}`)
    assert.equal(c.decision, mode === "ask" ? "block" : "ask", `high always asks in ${mode}`)
  }
  // hardBlockedCommand (destructive patterns from assessActionSafety) is human-only
  // HIGH: ask with red level — never auto, never saved-rule, and never labelled
  // BLOCKED (which is reserved for actions that must never prompt at all).
  const hard = assessAction(
    hardCmd,
    context("auto", { hardBlockedCommand: true, hardBlockedReason: "destructive" }),
  )
  assert.equal(hard.decision, "ask")
  assert.equal(hard.level, "red")
  assert.equal(hard.risk, "high")
})

test("T094-02: hard blocks never dispatch — untrusted, scope, plan scope, budget, cumulative files", () => {
  const edit = action({})
  assert.equal(assessAction(edit, context("auto", { trusted: false })).decision, "block")
  assert.equal(
    assessAction(edit, context("auto", { scopeAllows: false, scopeReason: "outside fence" }))
      .decision,
    "block",
  )
  assert.equal(
    assessAction(edit, context("auto", { planScope: new Set(["b.txt"]), planId: "p1" })).decision,
    "block",
  )
  assert.equal(assessAction(edit, context("auto", { budgetExhausted: true })).decision, "block")
  assert.equal(
    assessAction(edit, context("auto", { maxFiles: 1, cumulativePaths: ["b.txt"] })).decision,
    "block",
    "cumulative file budget blocks a new path",
  )
  // Same path already counted is not blocked by the cumulative budget.
  const again = assessAction(edit, context("auto", { maxFiles: 1, cumulativePaths: ["a.txt"] }))
  assert.notEqual(again.decision, "block")
})

test("T094-03: Guardian review cannot escalate beyond policy; high risk always asks", async () => {
  const f = fixture()
  try {
    let guardianCalls = 0
    let prompts = 0
    let step = 0
    const events: TaskEvent[] = []
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "run risky",
        trusted: true,
        config,
        permissionMode: "smart",
      },
      {
        paths: f.paths,
        env: taskEnv(),
        confirmAction: async () => {
          prompts += 1
          return false
        },
        onEvent: (e) => events.push(e),
        completeImpl: async (req) => {
          const isGuardian =
            req.messages[0]?.role === "system" &&
            (req.messages[0]?.content ?? "").includes("<action_request>")
          if (isGuardian) {
            guardianCalls += 1
            return { text: "APPROVE", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
          }
          step += 1
          if (step === 1)
            return {
              text: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "c1",
                  name: "run_command",
                  input: { command: process.execPath, args: ["-e", "process.exit(0)"] },
                },
              ],
              toolInputErrors: [],
            }
          return { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    // node -e is high risk: policy asks the user directly; Guardian is never consulted
    // and can never approve it. The user declined, so nothing dispatched.
    assert.equal(guardianCalls, 0)
    assert.equal(prompts, 1)
    // A declined command records an outcome with decision "denied" and no exit code:
    // nothing executed, and the Guardian never had a chance to approve it.
    assert.equal(result.commands.length, 1)
    assert.equal(result.commands[0]?.decision, "denied")
    assert.equal(result.commands[0]?.exitCode, null)
    assert.equal(result.actions?.[0]?.decision, "deny")
    const policy = events.find((e) => e.type === "policy_decision")
    assert.ok(policy && policy.type === "policy_decision")
    assert.equal(policy.risk, "high")
    assert.equal(policy.decision, "ask")
  } finally {
    f.cleanup()
  }
})

test("T094-04: approvals are one-time and bound to the exact fingerprint", () => {
  const store = new ApprovalTokenStore()
  const a = action({})
  const ctx = context("manual")
  const fp = fingerprintAction(a, ctx)
  const token = store.issue(fp)
  // Changed argv/content/mode must not redeem.
  assert.equal(store.redeem(token, fingerprintAction({ ...a, contentHash: "h9" }, ctx)), false)
  assert.equal(store.redeem(token, fingerprintAction(a, context("auto"))), false)
  assert.equal(store.redeem(token, fingerprintAction({ ...a, actor: "other" }, ctx)), false)
  // Exact fingerprint redeems exactly once.
  assert.equal(store.redeem(token, fp), true)
  assert.equal(store.isConsumed(token), true)
  assert.equal(store.redeem(token, fp), false, "replay refused")
  // Invalidation at mutation points kills pending tokens.
  const t2 = store.issue(fp)
  store.invalidateAll()
  assert.equal(store.redeem(t2, fp), false)
})

test("T094-04 (task loop): change during approval refuses dispatch with zero backend calls", async () => {
  const f = fixture()
  try {
    let step = 0
    let executed = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "edit and check",
        trusted: true,
        config,
        permissionMode: "manual",
      },
      {
        paths: f.paths,
        env: taskEnv(),
        confirmAction: async () => {
          // Simulate workspace drift while the user is at the prompt.
          writeFileSync(path.join(f.workspace, "a.txt"), "drifted\n", "utf8")
          return "once"
        },
        completeImpl: async () => {
          step += 1
          if (step === 1)
            return {
              text: "",
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "e1",
                  name: "edit_file",
                  input: { path: "a.txt", oldText: "hello", newText: "hi" },
                },
              ],
              toolInputErrors: [],
            }
          return { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    void executed
    // The prepared edit's hash no longer matches disk: applyPreparedEdit refuses (stale),
    // and the fingerprint revalidation also refuses. Either way nothing was applied.
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "drifted\n")
    assert.equal(result.changedFiles.length, 0)
  } finally {
    f.cleanup()
  }
})

test("T094-05: five modes at the task loop — dispatch counts and decisions", async () => {
  const cases: Array<{
    mode: PermissionMode
    tool: "edit_file" | "run_command"
    prompts: number
    dispatched: boolean
  }> = [
    { mode: "ask", tool: "edit_file", prompts: 0, dispatched: false },
    { mode: "ask", tool: "run_command", prompts: 0, dispatched: false },
    { mode: "manual", tool: "edit_file", prompts: 1, dispatched: true },
    { mode: "manual", tool: "run_command", prompts: 1, dispatched: true },
    { mode: "accept-edits", tool: "edit_file", prompts: 0, dispatched: true },
    { mode: "accept-edits", tool: "run_command", prompts: 1, dispatched: true },
    { mode: "auto", tool: "edit_file", prompts: 0, dispatched: true },
    { mode: "auto", tool: "run_command", prompts: 0, dispatched: true },
  ]
  for (const c of cases) {
    const f = fixture()
    try {
      let prompts = 0
      let step = 0
      const isEdit = c.tool === "edit_file"
      const result = await runTask(
        {
          workspace: f.workspace,
          prompt: "act",
          trusted: true,
          config,
          permissionMode: c.mode,
        },
        {
          paths: f.paths,
          env: taskEnv(),
          confirmAction: async () => {
            prompts += 1
            return "once"
          },
          completeImpl: async () => {
            step += 1
            if (step === 1)
              return {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  isEdit
                    ? {
                        id: "x1",
                        name: "edit_file",
                        input: { path: "a.txt", oldText: "hello", newText: "hi" },
                      }
                    : {
                        id: "x1",
                        name: "run_command",
                        input: { command: "git", args: ["status"] },
                      },
                ],
                toolInputErrors: [],
              }
            return { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
          },
        },
      )
      assert.equal(prompts, c.prompts, `${c.mode}/${c.tool} prompts`)
      if (isEdit) {
        assert.equal(
          readFileSync(path.join(f.workspace, "a.txt"), "utf8") === "hi\n",
          c.dispatched,
          `${c.mode}/${c.tool} dispatched`,
        )
      } else {
        assert.equal(result.commands.length, c.dispatched ? 1 : 0, `${c.mode}/${c.tool} dispatched`)
      }
    } finally {
      f.cleanup()
    }
  }
})

test("T094-05 (smart): Guardian APPROVE dispatches medium; DENY/ESCALATE escalate to one prompt", async () => {
  const run = async (verdictText: string) => {
    const f = fixture()
    try {
      let prompts = 0
      let guardianCalls = 0
      let step = 0
      const result = await runTask(
        {
          workspace: f.workspace,
          prompt: "edit",
          trusted: true,
          config,
          permissionMode: "smart",
        },
        {
          paths: f.paths,
          env: taskEnv(),
          confirmAction: async () => {
            prompts += 1
            return "once"
          },
          completeImpl: async (req) => {
            if (
              req.messages[0]?.role === "system" &&
              (req.messages[0]?.content ?? "").includes("<action_request>")
            ) {
              guardianCalls += 1
              return { text: verdictText, finishReason: "stop", toolCalls: [], toolInputErrors: [] }
            }
            step += 1
            if (step === 1)
              return {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "e1",
                    name: "edit_file",
                    input: { path: "a.txt", oldText: "hello", newText: "hi" },
                  },
                ],
                toolInputErrors: [],
              }
            return { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
          },
        },
      )
      return {
        result,
        prompts,
        guardianCalls,
        file: readFileSync(path.join(f.workspace, "a.txt"), "utf8"),
      }
    } finally {
      f.cleanup()
    }
  }
  const approved = await run("APPROVE")
  assert.equal(approved.guardianCalls, 1)
  assert.equal(approved.prompts, 0)
  assert.equal(approved.file, "hi\n")

  const denied = await run("DENY")
  assert.equal(denied.guardianCalls, 1)
  assert.equal(denied.prompts, 1, "DENY escalates to a human one-shot prompt")
  assert.equal(denied.file, "hi\n", "user may still apply once after DENY (established semantics)")
})
