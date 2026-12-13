import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  createStandaloneContract,
  approveActiveContract,
} from "../../src/standalone/contract-store.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { captureWorkspaceBaseline } from "../../src/standalone/baseline.ts"
import {
  approvePlanForContract,
  draftPlan,
  savePlanDraft,
  verifyPlanForContract,
} from "../../src/standalone/planner.ts"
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

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-planner-dispatch-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "app.js"), "first\n")
  const home = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(home.config, workspace, "fixture")
  const boundary = createBoundaryContext(workspace, home, config)
  return { root, workspace, data: home.data, home, boundaryWorkspace: boundary.workspace }
}

test("T093-01/T093-02: planner drafts read-only and never mutates while planning", async () => {
  const f = fixture()
  try {
    createStandaloneContract(f.data, f.workspace, {
      objective: "Improve the app",
      allowedPaths: ["app.js", "new.js"],
      criteria: [{ id: "works", statement: "works", command: "node --test" }],
    })
    const contract = approveActiveContract(f.data, f.workspace, "tester")
    const baseline = captureWorkspaceBaseline(f.workspace)
    const before = readFileSync(path.join(f.workspace, "app.js"), "utf8")
    let toolCalls = 0
    const providerText = JSON.stringify({
      mode: "feature",
      objective: "Improve the app",
      exclusions: [],
      assumptions: [],
      risks: [],
      checkpoints: [],
      budget: { maxRequests: 10 },
      nodes: [
        {
          id: "implement",
          title: "Implement",
          owner: "main",
          dependsOn: [],
          create: ["new.js"],
          edit: ["app.js"],
          instructions: ["Implement"],
          criteria: ["works"],
          checks: [{ id: "test", criterion: "works", kind: "command", value: "node --test" }],
          expected: ["Passes"],
          deliverables: ["new.js"],
        },
      ],
    })
    const draft = await draftPlan(
      "Improve the app",
      baseline,
      f.workspace,
      contract,
      ["app.js", "new.js"],
      {
        config,
        complete: async () => {
          toolCalls += 1
          return { text: providerText }
        },
      },
    )
    assert.equal(toolCalls, 1)
    assert.equal(draft.nodes[0]?.checks[0]?.criterion, "works")
    assert.equal(readFileSync(path.join(f.workspace, "app.js"), "utf8"), before)
    // Drafting alone persists nothing and grants nothing.
    const file = savePlanDraft(f.data, f.workspace, draft, ["works"])
    assert.ok(readFileSync(file, "utf8").includes("Improve the app"))
    const approval = approvePlanForContract(f.data, f.workspace, draft.id, 1, "tester", contract)
    assert.equal(verifyPlanForContract(f.data, f.workspace, approval, contract).ok, true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("T093-03: invalid provider plan is rejected and the approved revision survives", async () => {
  const f = fixture()
  try {
    createStandaloneContract(f.data, f.workspace, {
      objective: "Improve the app",
      allowedPaths: ["app.js"],
      criteria: [{ id: "works", statement: "works", command: "node --test" }],
    })
    const contract = approveActiveContract(f.data, f.workspace, "tester")
    const baseline = captureWorkspaceBaseline(f.workspace)
    const cyclic = JSON.stringify({
      mode: "repair",
      objective: "Fix it",
      exclusions: [],
      assumptions: [],
      risks: [],
      checkpoints: [],
      budget: { maxRequests: 5 },
      nodes: [
        {
          id: "a",
          title: "A",
          owner: "main",
          dependsOn: ["b"],
          create: [],
          edit: ["app.js"],
          instructions: ["Do A"],
          criteria: ["works"],
          checks: [{ id: "t", criterion: "works", kind: "command", value: "node --test" }],
          expected: ["ok"],
          deliverables: ["app.js"],
        },
        {
          id: "b",
          title: "B",
          owner: "main",
          dependsOn: ["a"],
          create: [],
          edit: [],
          instructions: ["Do B"],
          criteria: ["works"],
          checks: [{ id: "t2", criterion: "works", kind: "command", value: "node --test" }],
          expected: ["ok"],
          deliverables: [],
        },
      ],
    })
    await assert.rejects(
      draftPlan("Fix it", baseline, f.workspace, contract, ["app.js"], {
        config,
        complete: async () => ({ text: cyclic }),
      }),
      /cycle|invalid/i,
    )
    assert.equal(readFileSync(path.join(f.workspace, "app.js"), "utf8"), "first\n")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("T093-04: stale plan or out-of-plan edit is refused at dispatch; approved revision runs", async () => {
  const f = fixture()
  try {
    createStandaloneContract(f.data, f.workspace, {
      objective: "Edit app",
      allowedPaths: ["app.js", "other.js"],
      criteria: [{ id: "works", statement: "works", command: "node --test" }],
    })
    const contract = approveActiveContract(f.data, f.workspace, "tester")
    const baseline = captureWorkspaceBaseline(f.workspace)
    const providerText = JSON.stringify({
      mode: "direct",
      objective: "Edit app",
      exclusions: [],
      assumptions: [],
      risks: [],
      checkpoints: [],
      budget: { maxRequests: 10 },
      nodes: [
        {
          id: "step",
          title: "Edit",
          owner: "main",
          dependsOn: [],
          create: [],
          edit: ["app.js"],
          instructions: ["Edit app.js"],
          criteria: ["works"],
          checks: [{ id: "test", criterion: "works", kind: "command", value: "node --test" }],
          expected: ["Passes"],
          deliverables: ["app.js"],
        },
      ],
    })
    const plan = await draftPlan("Edit app", baseline, f.workspace, contract, ["app.js"], {
      config,
      complete: async () => ({ text: providerText }),
    })
    savePlanDraft(f.data, f.workspace, plan, ["works"])
    const approval = approvePlanForContract(
      f.data,
      f.workspace,
      plan.id,
      plan.revision,
      "tester",
      contract,
    )
    const runWith = (target: string) =>
      runTask(
        {
          workspace: f.boundaryWorkspace,
          prompt: "edit",
          trusted: true,
          config,
          contract,
          permissionMode: "manual",
          plan,
          planApproval: approval,
        },
        {
          paths: f.home,
          env: { ...process.env, BW_TEST_KEY: "k" },
          confirmAction: async () => "once",
          completeImpl: async () => ({
            text: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "e1",
                name: "edit_file",
                input: { path: target, oldText: "first", newText: "second" },
              },
            ],
            toolInputErrors: [],
          }),
        },
      )
    // app.js is not in the snapshot files for other.js (plan only bound app.js) -> refused.
    writeFileSync(path.join(f.workspace, "other.js"), "first\n")
    const fenced = await runWith("other.js")
    assert.equal(fenced.changedFiles.length, 0)
    assert.equal(readFileSync(path.join(f.workspace, "other.js"), "utf8"), "first\n")

    // In-plan edit lands.
    const ok = await runWith("app.js")
    assert.equal(ok.changedFiles.length, 1)
    assert.equal(readFileSync(path.join(f.workspace, "app.js"), "utf8"), "second\n")

    // Stale snapshot: workspace changed after approval -> gate refuses the whole run.
    writeFileSync(path.join(f.workspace, "app.js"), "third\n")
    const stale = await runTask(
      {
        workspace: f.boundaryWorkspace,
        prompt: "edit",
        trusted: true,
        config,
        contract,
        permissionMode: "manual",
        plan,
        planApproval: approval,
      },
      {
        paths: f.home,
        env: { ...process.env, BW_TEST_KEY: "k" },
        confirmAction: async () => "once",
        completeImpl: async () => ({
          text: "done",
          finishReason: "stop",
          toolCalls: [],
          toolInputErrors: [],
        }),
      },
    )
    assert.equal(stale.outcome, "failed")
    assert.match(stale.stopReason ?? "", /plan gate/i)
    assert.equal(stale.changedFiles.length, 0)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("T093: plan approval never substitutes for the contract gate", async () => {
  const f = fixture()
  try {
    // No contract at all: a plan approval alone must not launch work under --require-contract.
    createStandaloneContract(f.data, f.workspace, {
      objective: "Edit app",
      allowedPaths: ["app.js"],
      criteria: [{ id: "works", statement: "works", command: "node --test" }],
    })
    const contract = approveActiveContract(f.data, f.workspace, "tester")
    const baseline = captureWorkspaceBaseline(f.workspace)
    const plan = await draftPlan("Edit app", baseline, f.workspace, contract, ["app.js"], {
      config,
      complete: async () => ({
        text: JSON.stringify({
          mode: "direct",
          objective: "Edit app",
          exclusions: [],
          assumptions: [],
          risks: [],
          checkpoints: [],
          budget: { maxRequests: 5 },
          nodes: [
            {
              id: "step",
              title: "Edit",
              owner: "main",
              dependsOn: [],
              create: [],
              edit: ["app.js"],
              instructions: ["Edit"],
              criteria: ["works"],
              checks: [{ id: "t", criterion: "works", kind: "command", value: "node --test" }],
              expected: ["ok"],
              deliverables: ["app.js"],
            },
          ],
        }),
      }),
    })
    savePlanDraft(f.data, f.workspace, plan, ["works"])
    const approval = approvePlanForContract(
      f.data,
      f.workspace,
      plan.id,
      plan.revision,
      "tester",
      contract,
    )
    const result = await runTask(
      {
        workspace: f.boundaryWorkspace,
        prompt: "edit",
        trusted: true,
        config,
        permissionMode: "manual",
        requireContract: true,
        plan,
        planApproval: approval,
      },
      {
        paths: f.home,
        env: { ...process.env, BW_TEST_KEY: "k" },
        confirmAction: async () => "once",
        completeImpl: async () => ({
          text: "done",
          finishReason: "stop",
          toolCalls: [],
          toolInputErrors: [],
        }),
      },
    )
    assert.equal(result.outcome, "failed")
    assert.equal(result.changedFiles.length, 0)
    assert.equal(readFileSync(path.join(f.workspace, "app.js"), "utf8"), "first\n")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
