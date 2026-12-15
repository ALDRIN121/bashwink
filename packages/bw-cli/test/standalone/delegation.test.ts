import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { ChildEnvelope, ParentGrant } from "../../src/standalone/coordinator.ts"
import { planDelegation, runDelegated } from "../../src/standalone/delegation.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const parent: ParentGrant = {
  tools: ["list_files", "read_file", "edit_file", "run_command"],
  writablePaths: ["src", "docs"],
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
    tools: ["read_file", "edit_file", "run_command"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...overrides,
  }
}

test("BW-099: independent children get distinct isolated briefs with scoped grants", () => {
  const plan = planDelegation({
    parent,
    children: [
      envelope("kid-a", { writablePaths: ["src/a"] }),
      envelope("kid-b", { writablePaths: ["src/b"] }),
    ],
  })
  assert.equal(plan.mode, "parallel")
  assert.equal(plan.briefs.length, 2)
  assert.equal(plan.rejections.length, 0)
  const [a, b] = plan.briefs
  assert.match(a!.prompt, /goal for kid-a/)
  assert.match(b!.prompt, /goal for kid-b/)
  assert.doesNotMatch(a!.prompt, /goal for kid-b/, "briefs must not leak sibling context")
  assert.match(a!.prompt, /Writable paths: src\/a/)
  assert.match(a!.prompt, /Required checks/)
  assert.match(a!.prompt, /Evidence requirements/)
  assert.match(a!.prompt, /may not delegate further/)
})

test("BW-099: overlapping write scopes serialize — second child depends on the first", () => {
  const plan = planDelegation({
    parent,
    children: [
      envelope("kid-a", { writablePaths: ["src/shared"] }),
      envelope("kid-b", { writablePaths: ["src/shared/file.cjs"] }),
    ],
  })
  assert.equal(plan.serializations.length, 1)
  assert.equal(plan.serializations[0]?.childId, "kid-b")
  const b = plan.briefs.find((x) => x.childId === "kid-b")!
  assert.deepEqual(b.dependsOn, ["kid-b"].filter(() => false).concat(["kid-a"]))
  assert.equal(b.serializedAfter, "kid-a")
  assert.match(b.prompt, /Serialized after 'kid-a'/)
})

test("BW-099: a widened grant is rejected before spawn; recursive delegation rejected", () => {
  const plan = planDelegation({
    parent,
    children: [
      envelope("kid-wide", { network: true }),
      envelope("kid-recursive", { depth: 1 }),
      envelope("kid-ok"),
    ],
  })
  assert.deepEqual(plan.rejections.map((r) => r.childId).sort(), ["kid-recursive", "kid-wide"])
  assert.match(
    plan.rejections.find((r) => r.childId === "kid-wide")?.reasons.join(" ") ?? "",
    /network/,
  )
  assert.match(
    plan.rejections.find((r) => r.childId === "kid-recursive")?.reasons.join(" ") ?? "",
    /recursive/,
  )
  assert.deepEqual(
    plan.briefs.map((b) => b.childId),
    ["kid-ok"],
  )
})

test("BW-099: runDelegated dispatches accepted children only, with briefs available", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-deleg-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "deleg-run",
      limits: { maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    const dispatched: string[] = []
    const { plan, results } = await runDelegated({
      parent,
      children: [
        envelope("kid-a", { mode: "read", writablePaths: [], tools: ["read_file", "run_command"] }),
        envelope("kid-wide", { network: true }),
      ],
      ledger,
      executor: async (input) => {
        dispatched.push(input.envelope.id)
        return {
          childId: input.envelope.id,
          changedPaths: [],
          patchId: null,
          commitId: null,
          testExitCode: 0,
          checkRecords: [{ check: "node --test", exitCode: 0 }],
          knownRisks: [],
          claim: "done" as const,
          requestsUsed: 1,
          tokensUsed: 100,
          stepsUsed: 1,
          costUsd: 0,
        }
      },
    })
    assert.equal(plan.rejections.length, 1)
    assert.deepEqual(dispatched, ["kid-a"], "rejected child must never reach an executor")
    const byId = new Map(results.map((r) => [r.envelope.id, r.status]))
    assert.equal(byId.get("kid-a"), "succeeded")
    assert.equal(byId.get("kid-wide"), "rejected")
    assert.equal(ledger.usage().pending, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
