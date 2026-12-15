import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  scheduleChildren,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { TeamConsole } from "../../src/standalone/phase4-audit.ts"

const parent: ParentGrant = {
  tools: ["read_file"],
  writablePaths: ["src"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: { maxRequests: 100, maxTokens: 200_000, maxSteps: 100, timeoutMs: 30_000 },
  model: "test-model",
}

function envelope(id: string, dependsOn?: readonly string[]): ChildEnvelope {
  return {
    id,
    goal: `goal ${id}`,
    mode: "read",
    readablePaths: ["."],
    writablePaths: [],
    testChecks: ["node --test"],
    model: "test-model",
    budget: { maxRequests: 5, maxTokens: 10_000, maxSteps: 10, timeoutMs: 10_000 },
    tools: ["read_file"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...(dependsOn !== undefined ? { dependsOn } : {}),
  }
}

test("BW-101: pause issued mid-run holds the next launch until resume", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-pause-"))
  try {
    const teamConsole = new TeamConsole("pause-run")
    const dispatched: string[] = []
    const promise = scheduleChildren([envelope("kid-1"), envelope("kid-2", ["kid-1"])], parent, {
      console: teamConsole,
      executor: async (input) => {
        dispatched.push(input.envelope.id)
        if (input.envelope.id === "kid-1") {
          // Operator pauses while kid-1 runs; kid-2 must wait.
          teamConsole.control("pause")
          setTimeout(() => teamConsole.control("resume"), 60)
        }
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
          tokensUsed: 10,
          stepsUsed: 1,
          costUsd: 0,
        }
      },
    })
    const results = await promise
    assert.deepEqual(dispatched, ["kid-1", "kid-2"])
    assert.equal(
      results.every((r) => r.status === "succeeded"),
      true,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-101: cancel propagates to in-flight children (executor observes abort)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-cancel-"))
  try {
    const teamConsole = new TeamConsole("cancel-run")
    let observedAbort = false
    const promise = scheduleChildren([envelope("kid-slow")], parent, {
      console: teamConsole,
      executor: async (input) => {
        await new Promise<void>((resolve) => {
          input.signal.addEventListener(
            "abort",
            () => {
              observedAbort = true
              resolve()
            },
            { once: true },
          )
        })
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
          tokensUsed: 10,
          stepsUsed: 1,
          costUsd: 0,
        }
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    teamConsole.control("cancel")
    const results = await promise
    assert.equal(observedAbort, true, "cancel must reach the running child's signal")
    // R4-013: cancel has terminal precedence -- even though this executor
    // returns a 'done' artifact after observing the abort, the child is
    // reconciled cancelled, never succeeded.
    assert.equal(results[0]?.status, "cancelled")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
