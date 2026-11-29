import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { createMemoryEngine } from "../../src/standalone/memory-engine.ts"
import { memoryStorePath, resolveRepoScope, writeMemoryStore } from "../../src/standalone/memory.ts"

test("Memory Engine connects reviewed project notes through the context provider", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-engine-"))
  try {
    const scope = resolveRepoScope({ root }).key
    writeMemoryStore(memoryStorePath(root), {
      version: 1,
      memories: [
        {
          id: "test",
          kind: "convention",
          scope,
          subject: "testing",
          content: "Run bun test",
          trust: "reviewed",
          provenance: {
            branch: null,
            commit: null,
            capturedAt: "2026-01-01",
            sourceFiles: [],
            hashes: {},
          },
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
        },
      ],
    })
    let called = false
    const engine = createMemoryEngine({
      dataDir: root,
      semanticRanker: async (_query, memories) => {
        called = true
        return memories
      },
    })
    const contexts = await engine.getWorkspaceContext(root, "bun test")
    assert.equal(called, true)
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0]?.untrusted, true)
    assert.match(contexts[0]?.source ?? "", /Memory Engine/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
