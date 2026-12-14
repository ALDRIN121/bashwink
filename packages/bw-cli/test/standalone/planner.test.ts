import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  approvePlanForContract,
  capturePlanSnapshot,
  loadPlan,
  savePlanDraft,
  validatePlanDraft,
  verifyPlanForContract,
  type PlanDraft,
} from "../../src/standalone/planner.ts"
import type { TaskContract } from "../../src/standalone/types.ts"

const contract: TaskContract = {
  v: 1,
  id: "ctr_01234567",
  planId: "standalone",
  objective: "Improve the app",
  revision: 1,
  allowedPaths: ["app.js", "new.js"],
  forbiddenPaths: [],
  negativeRequirements: [],
  constraints: {},
  approval: "approved",
  approvedBy: "user",
  approvedAt: "2026-12-13T12:00:00.000Z",
  createdAt: "2026-12-13T11:00:00.000Z",
  criteria: [
    {
      id: "works",
      statement: "works",
      required: true,
      task: "standalone",
      check: "works",
      command: "node --test",
    },
  ],
}

test("approval binds the full contract and cannot omit a required criterion", () => {
  const f = fixture()
  try {
    const value = draft(f.workspace)
    savePlanDraft(f.data, f.workspace, value, ["works"])
    const missing = {
      ...contract,
      criteria: [
        ...contract.criteria,
        { id: "other", statement: "other", required: true, task: "standalone", check: "other" },
      ],
    }
    assert.throws(() => approvePlanForContract(f.data, f.workspace, value.id, 1, "user", missing))
    const approval = approvePlanForContract(f.data, f.workspace, value.id, 1, "user", contract)
    assert.equal(verifyPlanForContract(f.data, f.workspace, approval, contract).ok, true)
    assert.equal(
      verifyPlanForContract(f.data, f.workspace, approval, { ...contract, objective: "Altered" })
        .ok,
      false,
    )
    assert.equal(
      verifyPlanForContract(f.data, f.workspace, approval, { ...contract, criteria: [] }).ok,
      false,
    )
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-planner-"))
  const workspace = path.join(root, "workspace")
  const data = path.join(root, "data")
  mkdirSync(workspace)
  mkdirSync(data)
  writeFileSync(path.join(workspace, "app.js"), "first")
  return { root, workspace, data }
}

function draft(workspace: string): PlanDraft {
  return {
    version: 1,
    id: "plan_01234567",
    revision: 1,
    mode: "feature",
    objective: "Improve the app",
    exclusions: [],
    assumptions: [],
    risks: [],
    checkpoints: [],
    budget: { maxRequests: 3 },
    snapshot: capturePlanSnapshot(workspace, ["app.js", "new.js"]),
    contract: { id: "ctr_01234567", revision: 1 },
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
  }
}

test("draft validation rejects cycles, unknown owners, unchecked criteria and malformed model data", () => {
  const f = fixture()
  try {
    const value = draft(f.workspace)
    assert.equal(validatePlanDraft(value, ["works"]).ok, true)
    const node = value.nodes[0]!
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, dependsOn: ["missing"] }] }, ["works"]).ok,
      false,
    )
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, dependsOn: ["implement"] }] }, ["works"]).ok,
      false,
    )
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, owner: "" }] }, ["works"]).ok,
      false,
    )
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, owner: "invented-agent" }] }, ["works"]).ok,
      false,
    )
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, checks: [] }] }, ["works"]).ok,
      false,
    )
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, create: ["app.js"] }] }, ["works"]).ok,
      false,
    )
    assert.equal(
      validatePlanDraft({ ...value, nodes: [{ ...node, edit: ["new.js"] }] }, ["works"]).ok,
      false,
    )
    assert.equal(validatePlanDraft(null, ["works"]).ok, false)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("drafts keep revisions separate and approvals bind exact content, contract and snapshot", () => {
  const f = fixture()
  try {
    const value = draft(f.workspace)
    savePlanDraft(f.data, f.workspace, value, ["works"])
    const before = JSON.stringify(loadPlan(f.data, f.workspace, value.id, 1))
    const approval = approvePlanForContract(f.data, f.workspace, value.id, 1, "reviewer", contract)
    assert.equal(verifyPlanForContract(f.data, f.workspace, approval, contract).ok, true)
    assert.equal(JSON.stringify(loadPlan(f.data, f.workspace, value.id, 1)), before)
    assert.equal(
      verifyPlanForContract(f.data, f.workspace, approval, { ...contract, revision: 2 }).ok,
      false,
    )
    assert.equal(
      verifyPlanForContract(
        f.data,
        f.workspace,
        { ...approval, reviewer: "someone else" },
        contract,
      ).ok,
      false,
    )
    const next = { ...value, revision: 2, objective: "Different goal" }
    savePlanDraft(f.data, f.workspace, next, ["works"])
    assert.equal(
      verifyPlanForContract(f.data, f.workspace, { ...approval, revision: 2 }, contract).ok,
      false,
    )
    assert.throws(() =>
      savePlanDraft(f.data, f.workspace, { ...value, objective: "Overwrite" }, ["works"]),
    )
    writeFileSync(path.join(f.workspace, "app.js"), "changed")
    assert.equal(verifyPlanForContract(f.data, f.workspace, approval, contract).ok, false)
    writeFileSync(path.join(f.workspace, "app.js"), "first")
    writeFileSync(path.join(f.workspace, "new.js"), "unexpected")
    assert.equal(verifyPlanForContract(f.data, f.workspace, approval, contract).ok, false)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("tampering and unsafe path inputs are rejected", () => {
  const f = fixture()
  try {
    assert.throws(() => capturePlanSnapshot(f.workspace, ["../secret"]))
    const value = draft(f.workspace)
    const file = savePlanDraft(f.data, f.workspace, value, ["works"])
    const approval = approvePlanForContract(f.data, f.workspace, value.id, 1, "reviewer", contract)
    const stored = JSON.parse(readFileSync(file, "utf8")) as PlanDraft
    writeFileSync(file, JSON.stringify({ ...stored, objective: "tampered" }))
    assert.equal(verifyPlanForContract(f.data, f.workspace, approval, contract).ok, false)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
