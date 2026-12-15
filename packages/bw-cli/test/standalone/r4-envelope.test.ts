/**
 * R4-001 / R4-005 / R4-010 regression tests (Codex round-0 findings).
 *
 * - Envelope validation: exact model authority, duplicate ids, finite
 *   budgets (NaN/Infinity refused), explicit-zero cost allowed.
 * - Ledger/scheduler: unpriced child under a hard cost cap refused without
 *   dispatch; priced envelope requires measured cost in the artifact.
 * - Artifact gate integration through the real scheduler.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  scheduleChildren,
  validateChildArtifact,
  validateChildEnvelope,
  type ChildArtifact,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const parent: ParentGrant = {
  tools: ["read_file", "edit_file"],
  writablePaths: ["src"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: { maxRequests: 100, maxTokens: 200_000, maxSteps: 100, maxCostUsd: 5, timeoutMs: 30_000 },
  model: "parent-model",
}

function envelope(overrides: Partial<ChildEnvelope> = {}): ChildEnvelope {
  return {
    id: "kid-1",
    goal: "do the thing",
    mode: "read",
    readablePaths: ["."],
    writablePaths: [],
    testChecks: ["node --test"],
    model: "parent-model",
    budget: { maxRequests: 5, maxTokens: 10_000, maxSteps: 10, maxCostUsd: 0, timeoutMs: 10_000 },
    tools: ["read_file"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...overrides,
  }
}

test("R4-001: a different child model is refused even when the parent has tools", () => {
  const problems = validateChildEnvelope(envelope({ model: "someone-elses-model" }), parent)
  assert.ok(
    problems.some((p) => p.includes("exact model authority")),
    problems.join("; "),
  )
})

test("R4-001: duplicate child ids refuse", () => {
  const a = envelope()
  const b = envelope()
  const problems = validateChildEnvelope(a, parent, [a, b])
  assert.ok(
    problems.some((p) => p.includes("duplicate child id")),
    problems.join("; "),
  )
})

test("R4-001: non-finite budgets refuse; explicit zero cost is allowed", () => {
  const nan = validateChildEnvelope(
    envelope({ budget: { maxRequests: NaN, maxTokens: 10, maxSteps: 10, timeoutMs: 1000 } }),
    parent,
  )
  assert.ok(
    nan.some((p) => p.includes("maxRequests")),
    nan.join("; "),
  )
  const inf = validateChildEnvelope(
    envelope({ budget: { maxRequests: Infinity, maxTokens: 10, maxSteps: 10, timeoutMs: 1000 } }),
    parent,
  )
  assert.ok(inf.length > 0)
  const zeroCost = validateChildEnvelope(envelope(), parent)
  assert.equal(zeroCost.length, 0, zeroCost.join("; "))
})

test("R4-005: artifact without measured cost under a priced envelope fails the gate", () => {
  const artifact: ChildArtifact = {
    childId: "kid-1",
    changedPaths: [],
    patchId: null,
    commitId: null,
    testExitCode: 0,
    checkRecords: [{ check: "node --test", exitCode: 0 }],
    knownRisks: [],
    claim: "done",
    requestsUsed: 1,
    tokensUsed: 10,
    stepsUsed: 1,
    // costUsd deliberately absent
  }
  const problems = validateChildArtifact(envelope(), artifact)
  assert.ok(
    problems.some((p) => p.includes("no measured cost")),
    problems.join("; "),
  )
  const priced: ChildArtifact = { ...artifact, costUsd: 0 }
  assert.deepEqual(validateChildArtifact(envelope(), priced), [])
})

test("R4-005: unpriced child under a hard cost cap is refused WITHOUT dispatch", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-005-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "r4-005-run",
      limits: { maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: 10 },
    })
    let dispatched = false
    const unpriced = envelope({
      budget: { maxRequests: 5, maxTokens: 10_000, maxSteps: 10, timeoutMs: 10_000 },
    })
    const results = await scheduleChildren([unpriced], parent, {
      ledger,
      executor: async () => {
        dispatched = true
        return {
          childId: "kid-1",
          changedPaths: [],
          patchId: null,
          commitId: null,
          testExitCode: 0,
          checkRecords: [{ check: "node --test", exitCode: 0 }],
          knownRisks: [],
          claim: "done" as const,
          requestsUsed: 1,
          tokensUsed: 10,
          stepsUsed: 1,
          costUsd: 0,
        }
      },
    })
    assert.equal(dispatched, false)
    assert.equal(results[0]?.status, "rejected")
    assert.match(results[0]?.reasons.join(" ") ?? "", /unpriced work is refused/)
    assert.equal(ledger.usage().requests, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
