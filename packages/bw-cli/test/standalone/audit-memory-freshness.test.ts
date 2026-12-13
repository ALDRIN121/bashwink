import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { memoryStorePath, resolveRepoScope, writeMemoryStore } from "../../src/standalone/memory.ts"
import { createMemoryContextProvider } from "../../src/standalone/memory-search.ts"

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-audit-memory-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(workspace, "b.js"), "first\n")
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  const scope = resolveRepoScope({ root: workspace }).key
  const now = new Date().toISOString()
  writeMemoryStore(memoryStorePath(dirs.data), {
    version: 1,
    memories: [
      {
        id: "example",
        kind: "convention",
        subject: "Example convention",
        content: "Use first for the example",
        trust: "reviewed",
        scope,
        createdAt: now,
        updatedAt: now,
        provenance: {
          branch: null,
          commit: null,
          capturedAt: now,
          sourceFiles: ["b.js"],
          hashes: { "b.js": sha256(path.join(workspace, "b.js")) },
        },
      },
    ],
  })
  return {
    root,
    workspace,
    dirs,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const noSemantic = async () => []

test("AUDIT-MEM: a reviewed note whose source moved is not recalled as fresh", async () => {
  const f = fixture()
  try {
    const provider = createMemoryContextProvider(f.dirs.data, noSemantic)
    const before = await provider.getWorkspaceContext(f.workspace, "example")
    assert.equal(before.length, 1, "fresh note should be recalled")

    writeFileSync(path.join(f.workspace, "b.js"), "second\n")
    const after = await provider.getWorkspaceContext(f.workspace, "example")
    const stale = after.filter((c) => c.content.includes("Use first"))
    assert.equal(stale.length, 0, "stale note was recalled without a freshness check")
    // If anything is surfaced about staleness, it must say so explicitly.
    for (const chunk of after) {
      assert.ok(
        !chunk.content.includes("Use first for the example") ||
          /stale/i.test(chunk.source + chunk.content),
      )
    }
  } finally {
    f.cleanup()
  }
})

test("AUDIT-MEM: a note whose source file vanished is not recalled as fresh", async () => {
  const f = fixture()
  try {
    rmSync(path.join(f.workspace, "b.js"))
    const provider = createMemoryContextProvider(f.dirs.data, noSemantic)
    const after = await provider.getWorkspaceContext(f.workspace, "example")
    assert.equal(after.filter((c) => c.content.includes("Use first")).length, 0)
  } finally {
    f.cleanup()
  }
})

test("AUDIT-MEM: untrusted labelling is preserved on fresh recall (positive control)", async () => {
  const f = fixture()
  try {
    const provider = createMemoryContextProvider(f.dirs.data, noSemantic)
    const chunks = await provider.getWorkspaceContext(f.workspace, "example")
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0]?.untrusted, true)
  } finally {
    f.cleanup()
  }
})
