import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { captureWorkspaceBaseline } from "../../src/standalone/baseline.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import {
  approvePlanForContract,
  draftPlan,
  savePlanDraft,
  type PlanDraft,
} from "../../src/standalone/planner.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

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

const proposal = (maxRequests: number) => ({
  mode: "direct",
  objective: "Check example",
  exclusions: [],
  assumptions: [],
  risks: [],
  checkpoints: [],
  budget: { maxRequests },
  nodes: [
    {
      id: "check",
      title: "Check",
      owner: "main",
      dependsOn: [],
      create: [],
      edit: ["a.test.cjs"],
      instructions: ["Check a.test.cjs"],
      criteria: ["works"],
      checks: [
        { id: "suite", criterion: "works", kind: "command", value: "node --test a.test.cjs" },
      ],
      expected: ["passes"],
      deliverables: ["report"],
    },
  ],
})

async function fixture(maxRequests = 50) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-audit-plan-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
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
  const plan: PlanDraft = await draftPlan(
    "Check example",
    captureWorkspaceBaseline(workspace),
    workspace,
    contract,
    ["a.test.cjs"],
    { config, complete: async () => ({ text: JSON.stringify(proposal(maxRequests)) }) },
  )
  savePlanDraft(dirs.data, workspace, plan, ["works"])
  return { root, workspace, dirs, contract, plan, cleanup }
}

const editB = async () => ({
  text: "",
  finishReason: "tool_calls" as const,
  toolCalls: [
    {
      id: "e1",
      name: "edit_file",
      input: { path: "b.js", oldText: "first", newText: "second" },
    },
  ],
  toolInputErrors: [],
})

test("AUDIT-093: a plan supplied without its approval refuses before any provider call", async () => {
  const f = await fixture()
  try {
    let providerCalls = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "edit b",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "accept-edits",
        plan: f.plan,
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => "once",
        completeImpl: async () => {
          providerCalls += 1
          return editB()
        },
      },
    )
    assert.equal(providerCalls, 0, "provider was called despite missing plan approval")
    assert.equal(result.outcome, "failed")
    assert.match(result.stopReason ?? "", /plan/i)
    assert.equal(readFileSync(path.join(f.workspace, "b.js"), "utf8"), "first\n")
    assert.equal(result.changedFiles.length, 0)
  } finally {
    f.cleanup()
  }
})

test("AUDIT-093: an approval supplied without its plan refuses before any provider call", async () => {
  const f = await fixture()
  try {
    const approval = approvePlanForContract(
      f.dirs.data,
      f.workspace,
      f.plan.id,
      f.plan.revision,
      "fixture",
      f.contract,
    )
    let providerCalls = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "edit b",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "accept-edits",
        planApproval: approval,
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => "once",
        completeImpl: async () => {
          providerCalls += 1
          return editB()
        },
      },
    )
    assert.equal(providerCalls, 0)
    assert.equal(result.outcome, "failed")
    assert.equal(readFileSync(path.join(f.workspace, "b.js"), "utf8"), "first\n")
  } finally {
    f.cleanup()
  }
})

test("AUDIT-093: execution scope comes from the stored plan, not a caller-supplied broader copy", async () => {
  const f = await fixture()
  try {
    const approval = approvePlanForContract(
      f.dirs.data,
      f.workspace,
      f.plan.id,
      f.plan.revision,
      "fixture",
      f.contract,
    )
    // Caller inflates scope beyond the approved snapshot's plan.
    const inflated: PlanDraft = {
      ...f.plan,
      nodes: f.plan.nodes.map((n) => ({ ...n, edit: [...n.edit, "b.js"] })),
    }
    let providerCalls = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "edit b",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "accept-edits",
        plan: inflated,
        planApproval: approval,
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => "once",
        completeImpl: async () => {
          providerCalls += 1
          return providerCalls === 1
            ? editB()
            : { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    assert.equal(
      readFileSync(path.join(f.workspace, "b.js"), "utf8"),
      "first\n",
      "inflated plan scope dispatched",
    )
    assert.equal(result.changedFiles.length, 0)
  } finally {
    f.cleanup()
  }
})

test("AUDIT-093: the plan request cap is enforced as the strictest limit", async () => {
  const f = await fixture(1)
  try {
    const approval = approvePlanForContract(
      f.dirs.data,
      f.workspace,
      f.plan.id,
      f.plan.revision,
      "fixture",
      f.contract,
    )
    let providerCalls = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "run test",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "manual",
        plan: f.plan,
        planApproval: approval,
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => "once",
        completeImpl: async () => {
          providerCalls += 1
          if (providerCalls === 1)
            return {
              text: "",
              finishReason: "tool_calls" as const,
              toolCalls: [
                {
                  id: "t1",
                  name: "run_command",
                  input: { command: "node", args: ["--test", "a.test.cjs"] },
                },
              ],
              toolInputErrors: [],
            }
          return { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    assert.ok(providerCalls <= 1, `plan cap 1 allowed ${providerCalls} provider requests`)
    assert.notEqual(result.outcome, "completed")
  } finally {
    f.cleanup()
  }
})

test("AUDIT-093: a stricter user cap still wins over the plan cap", async () => {
  const f = await fixture(50)
  try {
    const approval = approvePlanForContract(
      f.dirs.data,
      f.workspace,
      f.plan.id,
      f.plan.revision,
      "fixture",
      f.contract,
    )
    let providerCalls = 0
    await runTask(
      {
        workspace: f.workspace,
        prompt: "run test",
        trusted: true,
        config,
        contract: f.contract,
        permissionMode: "manual",
        budgets: { maxRequests: 1, commandTimeoutMs: 30_000, repeatedFailureLimit: 9 },
        plan: f.plan,
        planApproval: approval,
      },
      {
        paths: f.dirs,
        env: taskEnv(),
        confirmAction: async () => "once",
        completeImpl: async () => {
          providerCalls += 1
          if (providerCalls === 1)
            return {
              text: "",
              finishReason: "tool_calls" as const,
              toolCalls: [
                {
                  id: "t1",
                  name: "run_command",
                  input: { command: "node", args: ["--test", "a.test.cjs"] },
                },
              ],
              toolInputErrors: [],
            }
          return { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    assert.ok(providerCalls <= 1, `user cap 1 allowed ${providerCalls} provider requests`)
  } finally {
    f.cleanup()
  }
})
