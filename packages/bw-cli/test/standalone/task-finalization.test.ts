import assert from "node:assert/strict"
import test from "node:test"
import { createFinalizationGuard } from "../../src/standalone/task-finalization.ts"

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
