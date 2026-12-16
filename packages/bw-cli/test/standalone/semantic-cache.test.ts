import assert from "node:assert/strict"
import test from "node:test"
import type { MemoryRecord } from "../../src/standalone/memory.ts"
import { createSemanticRankerCache } from "../../src/standalone/memory-semantic.ts"

const NOW = "2026-12-16T00:00:00.000Z"

function memory(id: string, content: string): MemoryRecord {
  return {
    id,
    scope: "root:/w",
    trust: "reviewed",
    kind: "convention",
    subject: id,
    content,
    provenance: { branch: null, commit: null, capturedAt: NOW, sourceFiles: [], hashes: {} },
    createdAt: NOW,
    updatedAt: NOW,
  }
}

const one = memory("m1", "alpha")
const two = memory("m2", "beta")

test("T20: repeated identical ranking is served from cache; changed content misses", async () => {
  let calls = 0
  const rank = createSemanticRankerCache(async (_query, memories) => {
    calls += 1
    return [...memories].reverse()
  })
  const first = await rank("alpha", [one, two])
  assert.deepEqual(
    first.map((m) => m.id),
    ["m2", "m1"],
  )
  const second = await rank("alpha", [one, two])
  assert.deepEqual(
    second.map((m) => m.id),
    ["m2", "m1"],
  )
  assert.equal(calls, 1)
  await rank("alpha", [one, memory("m2", "beta changed")])
  assert.equal(calls, 2)
  await rank("beta query", [one, two])
  assert.equal(calls, 3)
})

test("T20: concurrent identical requests share one ranking call", async () => {
  let calls = 0
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const rank = createSemanticRankerCache(async (_query, memories) => {
    calls += 1
    await gate
    return memories
  })
  const pending = Promise.all([
    rank("alpha", [one, two]),
    rank("alpha", [one, two]),
    rank("alpha", [one, two]),
  ])
  assert.equal(calls, 1)
  release?.()
  const results = await pending
  assert.equal(calls, 1)
  for (const result of results)
    assert.deepEqual(
      result.map((m) => m.id),
      ["m1", "m2"],
    )
})

test("T20: entry and byte bounds evict old results", async () => {
  let calls = 0
  const rank = createSemanticRankerCache(
    async (_query, memories) => {
      calls += 1
      return memories
    },
    { maxEntries: 1 },
  )
  await rank("one", [one])
  await rank("two", [two])
  assert.equal(calls, 2)
  await rank("one", [one])
  assert.equal(calls, 3)
  await rank("one", [one])
  assert.equal(calls, 3)
})

test("T20: empty input does not populate the cache", async () => {
  let calls = 0
  const rank = createSemanticRankerCache(async () => {
    calls += 1
    return []
  })
  await rank("", [one])
  await rank("", [one])
  await rank("alpha", [])
  await rank("alpha", [])
  assert.equal(calls, 4)
})
