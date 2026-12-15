import assert from "node:assert/strict"
import test from "node:test"
import {
  addMemory,
  emptyMemoryStore,
  resolveRepoScope,
  type MemoryStore,
  type NewMemoryInput,
} from "../../src/standalone/memory.ts"
import { retrievableMemories } from "../../src/standalone/memory-review.ts"

function input(content: string, now: string, branch: string | null = null): NewMemoryInput {
  return {
    kind: "convention",
    scope: "repo:github.com/example/test",
    subject: "test-runner",
    content,
    provenance: {
      branch,
      commit: null,
      capturedAt: now,
      sourceFiles: [],
      hashes: {},
    },
    now,
  }
}

function reviewed(store: MemoryStore): MemoryStore {
  return {
    version: store.version,
    memories: store.memories.map((m) => ({ ...m, trust: "reviewed" as const })),
  }
}

const identity = resolveRepoScope({ root: "/ws", remote: "https://github.com/example/test" })

test("BW-025: contradicted entries are not recalled; neither side silently preferred", () => {
  const t1 = "2026-12-14T00:00:00.000Z"
  const t2 = "2026-12-14T01:00:00.000Z"
  const first = addMemory(emptyMemoryStore(), input("use bun", t1))
  const second = addMemory(first.store, input("use npm", t2))
  assert.equal(second.conflict, true)
  assert.ok(second.auditEvents.some((e) => e.kind === "conflict"))
  const eligible = retrievableMemories(reviewed(second.store), identity)
  assert.equal(eligible.length, 0, "both sides of a live conflict stay out of recall")
})

test("BW-025: identical newer content supersedes the older record", () => {
  const t1 = "2026-12-14T00:00:00.000Z"
  const t2 = "2026-12-14T01:00:00.000Z"
  const first = addMemory(emptyMemoryStore(), input("use bun", t1))
  const second = addMemory(first.store, input("use bun", t2))
  assert.equal(second.conflict, false)
  assert.ok(second.auditEvents.some((e) => e.kind === "superseded"))
  const eligible = retrievableMemories(reviewed(second.store), identity)
  assert.equal(eligible.length, 1)
})

test("BW-068: a note captured on another branch is not recalled as current", () => {
  const t1 = "2026-12-14T00:00:00.000Z"
  const added = addMemory(emptyMemoryStore(), input("feature X flag", t1, "feature-x"))
  const onFeature = resolveRepoScope({
    root: "/ws",
    remote: "https://github.com/example/test",
    branch: "feature-x",
  })
  const onMain = resolveRepoScope({
    root: "/ws",
    remote: "https://github.com/example/test",
    branch: "main",
  })
  assert.equal(retrievableMemories(reviewed(added.store), onFeature).length, 1)
  assert.equal(retrievableMemories(reviewed(added.store), onMain).length, 0)
  // Unknown branch (not a git repo): prior behavior preserved.
  assert.equal(retrievableMemories(reviewed(added.store), identity).length, 1)
})
