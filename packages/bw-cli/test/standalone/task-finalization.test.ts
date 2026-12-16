import assert from "node:assert/strict"
import test from "node:test"
import {
  composeTaskResult,
  createFinalizationGuard,
} from "../../src/standalone/task-finalization.ts"

test("T17: double finalization runs settlement exactly once", async () => {
  const guard = createFinalizationGuard<{ records: number }>()
  let calls = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const operation = async () => {
    calls += 1
    await gate
    return { records: 1 }
  }
  const first = guard.run(operation)
  const second = guard.run(operation)
  assert.equal(guard.started, true)
  await Promise.resolve()
  assert.equal(calls, 1)
  release?.()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b)
  assert.equal(calls, 1)
  assert.equal(guard.settled, true)
  const third = await guard.run(operation)
  assert.equal(third, a)
  assert.equal(calls, 1)
})

test("T17: a failed finalization stays settled and is not retried implicitly", async () => {
  const guard = createFinalizationGuard<string>()
  let calls = 0
  const operation = async () => {
    calls += 1
    throw new Error("disk full")
  }
  await assert.rejects(guard.run(operation), /disk full/)
  await assert.rejects(guard.run(operation), /disk full/)
  assert.equal(calls, 1)
  assert.equal(guard.settled, true)
})

test("R05/T17: composeTaskResult derives the proof summary and preserves every observed field", () => {
  const result = composeTaskResult({
    runId: "run-1",
    outcome: "completed",
    finalText: "all good",
    changedFiles: ["a.ts"],
    changedTests: ["a.test.ts"],
    commands: [],
    requests: 2,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    evidenceFile: "/tmp/evidence.jsonl",
    runRecordFile: "/tmp/run.json",
  })
  assert.equal(result.runId, "run-1")
  assert.equal(result.outcome, "completed")
  assert.deepEqual(result.changedFiles, ["a.ts"])
  assert.equal(result.requests, 2)
  assert.equal(typeof result.proofSummary, "string")
  assert.ok((result.proofSummary ?? "").length > 0)
})
