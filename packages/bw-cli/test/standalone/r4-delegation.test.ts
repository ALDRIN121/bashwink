/**
 * R4-015 acceptance: briefs reach the actual worker context, budget-shaped
 * planning rejects before dispatch, mode reflects ownership, writer cap holds.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { ChildEnvelope, ParentGrant } from "../../src/standalone/coordinator.ts"
import { planDelegation, runDelegated } from "../../src/standalone/delegation.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const parent: ParentGrant = {
  tools: ["read_file", "edit_file"],
  writablePaths: ["src"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: { maxRequests: 100, maxTokens: 200_000, maxSteps: 100, maxCostUsd: 5, timeoutMs: 30_000 },
  model: "test-model",
}

function envelope(id: string, overrides: Partial<ChildEnvelope> = {}): ChildEnvelope {
  return {
    id,
    goal: `goal for ${id}`,
    mode: "write",
    readablePaths: ["."],
    writablePaths: ["src"],
    testChecks: ["node --test"],
    model: "test-model",
    budget: { maxRequests: 20, maxTokens: 50_000, maxSteps: 50, maxCostUsd: 1, timeoutMs: 10_000 },
    tools: ["read_file", "edit_file"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...overrides,
  }
}

const artifact = (id: string) => ({
  childId: id,
  changedPaths: ["src/x.cjs"],
  patchId: "patch-x",
  commitId: null,
  testExitCode: 0,
  knownRisks: [],
  claim: "done" as const,
  requestsUsed: 1,
  tokensUsed: 10,
  stepsUsed: 1,
  costUsd: 0,
})

test("R4-015: each executor receives only its own brief (no sibling leakage)", async () => {
  const received = new Map<string, string>()
  const { results } = await runDelegated({
    parent,
    children: [
      envelope("kid-a", { writablePaths: ["src/a"] }),
      envelope("kid-b", { writablePaths: ["src/b"] }),
      envelope("kid-verify", { mode: "read", writablePaths: [], tools: ["read_file"] }),
    ],
    executor: async (input) => {
      assert.ok(
        input.brief !== null && input.brief.length > 0,
        `no brief delivered for ${input.envelope.id}`,
      )
      received.set(input.envelope.id, input.brief!)
      return input.envelope.mode === "read"
        ? { ...artifact(input.envelope.id), changedPaths: [] }
        : artifact(input.envelope.id)
    },
  })
  assert.equal(
    results.every((r) => r.status === "succeeded"),
    true,
    JSON.stringify(results.map((r) => [r.envelope.id, r.status, r.reasons])),
  )
  assert.match(received.get("kid-a") ?? "", /goal for kid-a/)
  assert.doesNotMatch(received.get("kid-a") ?? "", /goal for kid-b/)
  assert.doesNotMatch(received.get("kid-a") ?? "", /goal for kid-verify/)
  assert.match(received.get("kid-b") ?? "", /goal for kid-b/)
  assert.doesNotMatch(received.get("kid-b") ?? "", /goal for kid-a/)
  assert.match(received.get("kid-verify") ?? "", /read-only/)
})

test("R4-015: insufficient shared budget rejects at plan time with zero dispatches", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-015-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "r4-015-run",
      limits: { maxRequests: 25, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    let dispatched = 0
    const { plan, results } = await runDelegated({
      parent,
      children: [envelope("kid-a"), envelope("kid-b")],
      ledger,
      executor: async (input) => {
        dispatched += 1
        return artifact(input.envelope.id)
      },
    })
    // Each child needs 20 requests; pool holds 25 → exactly one fits.
    assert.equal(dispatched, 1)
    assert.equal(plan.briefs.length, 1)
    assert.match(plan.rejections[0]?.reasons.join(" ") ?? "", /insufficient shared budget/)
    const byId = new Map(results.map((r) => [r.envelope.id, r.status]))
    assert.equal(byId.get("kid-a"), "succeeded")
    assert.equal(byId.get("kid-b"), "rejected")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-015: mode reflects ownership — overlapping writers are single, disjoint are parallel", () => {
  const overlap = planDelegation({
    parent,
    children: [
      envelope("kid-a", { writablePaths: ["src/shared"] }),
      envelope("kid-b", { writablePaths: ["src/shared/file.cjs"] }),
    ],
  })
  assert.equal(overlap.mode, "single")
  const disjoint = planDelegation({
    parent,
    children: [
      envelope("kid-a", { writablePaths: ["src/a"] }),
      envelope("kid-b", { writablePaths: ["src/b"] }),
    ],
  })
  assert.equal(disjoint.mode, "parallel")
})

test("R4-015: concurrent writers never exceed the two-writer ceiling", async () => {
  let active = 0
  let peak = 0
  const { results } = await runDelegated({
    parent,
    children: [
      envelope("w1", { writablePaths: ["src/1"] }),
      envelope("w2", { writablePaths: ["src/2"] }),
      envelope("w3", { writablePaths: ["src/3"] }),
      envelope("w4", { writablePaths: ["src/4"] }),
    ],
    executor: async (input) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 25))
      active -= 1
      return artifact(input.envelope.id)
    },
  })
  assert.equal(
    results.every((r) => r.status === "succeeded"),
    true,
  )
  assert.ok(peak >= 2, `expected real concurrency, peak=${peak}`)
  assert.ok(peak <= 2, `writer ceiling violated, peak=${peak}`)
})
