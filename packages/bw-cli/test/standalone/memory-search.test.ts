import { test } from "node:test"
import { strict as assert } from "node:assert"
import { searchMemories } from "../../src/standalone/memory-search.ts"
import type { MemoryRecord } from "../../src/standalone/memory.ts"

function record(
  id: string,
  content: string,
  trust: MemoryRecord["trust"],
  scope = "repo:example/project",
): MemoryRecord {
  return {
    id,
    content,
    trust,
    scope,
    kind: "convention",
    subject: id,
    provenance: {
      branch: "main",
      commit: "abc",
      capturedAt: "2026-01-01",
      sourceFiles: [],
      hashes: {},
    },
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  }
}

test("search ranks matching approved memories within the current repository", () => {
  const records = [
    record("token", "Refresh expired login token", "reviewed"),
    record("other", "Use bun to run tests", "trusted"),
    record("private", "login token secret", "unverified"),
    record("foreign", "login token foreign", "reviewed", "repo:other/project"),
  ]
  const identity = { key: "repo:example/project", root: "/tmp/project", aliases: [] }
  const result = searchMemories(records, identity, "login token", 5)
  assert.deepEqual(
    result.map((entry) => entry.id),
    ["token"],
  )
})

test("search bounds results, escapes query syntax, and returns stable order", () => {
  const records = Array.from({ length: 8 }, (_, i) => record(String(i), "login token", "reviewed"))
  const identity = { key: "repo:example/project", root: "/tmp/project", aliases: [] }
  assert.equal(searchMemories(records, identity, '"login" OR token', 3).length, 3)
  assert.deepEqual(
    searchMemories(records, identity, "login", 3),
    searchMemories(records, identity, "login", 3),
  )
  assert.deepEqual(searchMemories(records, identity, '"""', 3), [])
})

test("the context provider loads approved memory and reflects deletion", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { createMemoryContextProvider } = await import("../../src/standalone/memory-search.ts")
  const { memoryStorePath, resolveRepoScope, writeMemoryStore } =
    await import("../../src/standalone/memory.ts")
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-search-"))
  try {
    const identity = resolveRepoScope({ root })
    const saved = record("auth", "Use the token refresh test", "reviewed", identity.key)
    const file = memoryStorePath(root)
    writeMemoryStore(file, { version: 1, memories: [saved] })
    const provider = createMemoryContextProvider(root)
    const first = await provider.getWorkspaceContext(root, "token refresh")
    assert.equal(first.length, 1)
    assert.equal(first[0]?.untrusted, true)
    assert.match(first[0]?.content ?? "", /token refresh/)
    writeMemoryStore(file, { version: 1, memories: [] })
    assert.deepEqual(await provider.getWorkspaceContext(root, "token refresh"), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
