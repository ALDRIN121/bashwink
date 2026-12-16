import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { memoryStorePath, resolveRepoScope, writeMemoryStore } from "../../src/standalone/memory.ts"
import { createMemoryContextProvider } from "../../src/standalone/memory-search.ts"

const now = "2026-12-16T00:00:00.000Z"

test("T12: five stale keyword hits cannot displace the current note (check 9)", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "bw-recall-"))
  try {
    const scope = resolveRepoScope({ root: workspace }).key
    const memories = Array.from({ length: 6 }, (_, i) => {
      const stale = i < 5
      return {
        id: `note${i}`,
        scope,
        trust: "reviewed" as const,
        kind: "convention" as const,
        subject: `note${i}`,
        content: stale ? "turquoise" : "turquoise appears in the current design guide",
        provenance: stale
          ? {
              branch: null,
              commit: null,
              capturedAt: now,
              sourceFiles: ["retired.txt"],
              hashes: { "retired.txt": "1".repeat(64) },
            }
          : { branch: null, commit: null, capturedAt: now, sourceFiles: [], hashes: {} },
        createdAt: now,
        updatedAt: now,
      }
    })
    writeMemoryStore(memoryStorePath(workspace), { version: 1, memories })
    const provider = createMemoryContextProvider(workspace, async () => [])
    const result = await provider.getWorkspaceContext(workspace, "turquoise")
    assert.ok(
      result.some((m) => m.content.includes("current design guide")),
      "five stale hits hid the only valid record; returned " + result.length,
    )
    assert.equal(result.length, 1)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test("T14/T12: a source edited during semantic ranking is not presented (final freshness recheck)", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "bw-recall-"))
  try {
    writeFileSync(path.join(workspace, "guide.md"), "v1\n")
    const digest = createHash("sha256").update("v1\n").digest("hex")
    const scope = resolveRepoScope({ root: workspace }).key
    const memory = {
      id: "zircon-note",
      scope,
      trust: "reviewed" as const,
      kind: "convention" as const,
      subject: "zircon",
      content: "zircon must stay enabled",
      provenance: {
        branch: null,
        commit: null,
        capturedAt: now,
        sourceFiles: ["guide.md"],
        hashes: { "guide.md": digest },
      },
      createdAt: now,
      updatedAt: now,
    }
    writeMemoryStore(memoryStorePath(workspace), { version: 1, memories: [memory] })
    const provider = createMemoryContextProvider(workspace, async () => {
      writeFileSync(path.join(workspace, "guide.md"), "v2\n")
      return [memory]
    })
    const result = await provider.getWorkspaceContext(workspace, "zircon")
    assert.deepEqual(result, [])
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})
