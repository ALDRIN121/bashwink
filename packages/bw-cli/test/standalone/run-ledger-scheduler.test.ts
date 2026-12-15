import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  scheduleChildren,
  type ChildArtifact,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const parent: ParentGrant = {
  tools: ["read_file", "edit_file", "run_command"],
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
    goal: "make the change",
    mode: "read",
    readablePaths: ["."],
    writablePaths: [],
    testChecks: ["node --test"],
    model: "test-model",
    budget: { maxRequests: 5, maxTokens: 10_000, maxSteps: 10, maxCostUsd: 0, timeoutMs: 10_000 },
    tools: ["read_file"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...overrides,
  }
}

function artifact(id: string, overrides: Partial<ChildArtifact> = {}): ChildArtifact {
  return {
    childId: id,
    changedPaths: [],
    patchId: null,
    commitId: null,
    testExitCode: 0,
    checkRecords: [{ check: "node --test", exitCode: 0 }],
    knownRisks: [],
    claim: "done",
    requestsUsed: 2,
    tokensUsed: 500,
    stepsUsed: 3,
    costUsd: 0,
    ...overrides,
  }
}

test("BW-097 scheduler: reservation is durable BEFORE the executor runs; settlement books actual usage", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-sched-ledger-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "sched-run",
      limits: { maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    let executorSawPending = false
    let reservationCallIdSeen: string | null = null
    const results = await scheduleChildren([envelope("kid-1")], parent, {
      ledger,
      executor: async (input) => {
        reservationCallIdSeen = input.reservationCallId
        // Read the ledger back from disk mid-flight: the hold must already be durable.
        const reopened = RunLedger.open({ dir })
        executorSawPending = reopened.usage().pending === 1 && reopened.usage().reserved === 1
        return artifact(input.envelope.id)
      },
    })
    assert.equal(results[0]?.status, "succeeded")
    assert.equal(reservationCallIdSeen, "sched-run:kid-1:reserve")
    assert.equal(executorSawPending, true, "reservation must be on disk before dispatch")
    const usage = ledger.usage()
    assert.equal(usage.requests, 2, "settlement books measured usage, not the upper bound")
    assert.equal(usage.tokens, 500)
    assert.equal(usage.pending, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097 scheduler: budget exhaustion rejects the child WITHOUT dispatching it (BW-038 scenario)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-sched-exhaust-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "sched-exhaust",
      limits: { maxRequests: 6, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    const dispatched: string[] = []
    const envelopes = [
      envelope("kid-1", {
        budget: {
          maxRequests: 5,
          maxTokens: 10_000,
          maxSteps: 10,
          maxCostUsd: 0,
          timeoutMs: 10_000,
        },
      }),
      envelope("kid-2", {
        budget: {
          maxRequests: 5,
          maxTokens: 10_000,
          maxSteps: 10,
          maxCostUsd: 0,
          timeoutMs: 10_000,
        },
      }),
    ]
    const results = await scheduleChildren(envelopes, parent, {
      ledger,
      executor: async (input) => {
        dispatched.push(input.envelope.id)
        return artifact(input.envelope.id)
      },
    })
    const byId = new Map(results.map((r) => [r.envelope.id, r]))
    assert.equal(byId.get("kid-1")?.status, "succeeded")
    assert.equal(byId.get("kid-2")?.status, "rejected")
    assert.match(byId.get("kid-2")?.reasons.join(" ") ?? "", /reservation refused/)
    assert.deepEqual(dispatched, ["kid-1"], "kid-2 must never be dispatched after refusal")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097 scheduler: a throwing child keeps an uncertain hold; released-never semantics hold", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-sched-uncertain-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "sched-uncertain",
      limits: { maxRequests: 10, maxTokens: 100_000, maxCostUsd: 10 },
    })
    const results = await scheduleChildren([envelope("kid-boom")], parent, {
      ledger,
      executor: async () => {
        throw new Error("provider exploded mid-effect")
      },
    })
    assert.equal(results[0]?.status, "failed")
    const reopened = RunLedger.open({ dir })
    const record = reopened
      .reservations()
      .find((r) => r.callId === "sched-uncertain:kid-boom:reserve")
    assert.equal(record?.state, "uncertain")
    assert.equal(reopened.usage().reserved, 1)
    assert.equal(reopened.release("sched-uncertain:kid-boom:reserve", "confirmed unused").ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
