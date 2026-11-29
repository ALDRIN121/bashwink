import { test } from "node:test"
import { strict as assert } from "node:assert"
import { rankSemanticMemories } from "../../src/standalone/memory-semantic.ts"
import type { MemoryRecord } from "../../src/standalone/memory.ts"

function note(id: string, content: string): MemoryRecord {
  return {
    id,
    content,
    trust: "reviewed",
    scope: "repo:sample",
    kind: "convention",
    subject: id,
    provenance: {
      branch: null,
      commit: null,
      capturedAt: "2026-01-01",
      sourceFiles: [],
      hashes: {},
    },
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  }
}

test("local model ranks a related note above an unrelated note", async () => {
  const results = await rankSemanticMemories("Fix login after the session expires", [
    note("database", "Run bun test for the database module"),
    note("auth", "Expired authentication tokens break sign-in"),
  ])
  assert.equal(results[0]?.id, "auth")
})

test("semantic context only includes reviewed notes from the current project", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { createMemoryContextProvider } = await import("../../src/standalone/memory-search.ts")
  const { memoryStorePath, resolveRepoScope, writeMemoryStore } =
    await import("../../src/standalone/memory.ts")
  const root = mkdtempSync(path.join(tmpdir(), "bw-semantic-"))
  try {
    const scope = resolveRepoScope({ root }).key
    const good = { ...note("auth", "Expired authentication tokens break sign-in"), scope }
    const unapproved = { ...good, id: "pending", trust: "unverified" as const }
    const foreign = { ...good, id: "foreign", scope: "repo:elsewhere" }
    writeMemoryStore(memoryStorePath(root), { version: 1, memories: [good, unapproved, foreign] })
    const provider = createMemoryContextProvider(root)
    const result = await provider.getWorkspaceContext(root, "Fix login after the session expires")
    assert.equal(result.length, 1)
    assert.match(result[0]?.source ?? "", /auth/)
    assert.equal(result[0]?.untrusted, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("local semantic model recalls related project lessons in varied tasks", async () => {
  const fixtures = [
    {
      query: "Fix login after the session expires",
      memory: "Expired authentication tokens break sign-in",
    },
    {
      query: "The tests fail because clock values change",
      memory: "Freeze time in unit tests to avoid nondeterministic timestamps",
    },
    {
      query: "The application crashes when no user is returned",
      memory: "Handle missing account records before accessing properties",
    },
    {
      query: "Speed up repeated network requests",
      memory: "Cache HTTP responses to reduce API calls",
    },
    {
      query: "The interface is broken on a small phone",
      memory: "Use responsive layout rules for narrow mobile screens",
    },
  ]
  let matched = 0
  for (const [index, fixture] of fixtures.entries()) {
    const ranked = await rankSemanticMemories(fixture.query, [
      note("unrelated", "Run the database migrations before starting the service"),
      note("expected", fixture.memory),
    ])
    if (ranked[0]?.id === "expected") matched += 1
    assert.equal(ranked[0]?.id, "expected", `fixture ${index + 1}`)
  }
  assert.equal(matched, fixtures.length)
})
