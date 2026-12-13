import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { runMemoryCommand } from "../../src/standalone/memory-cli.ts"
import {
  addMemory,
  emptyMemoryStore,
  memoryStorePath,
  writeMemoryStore,
} from "../../src/standalone/memory.ts"
import { retrievableMemories } from "../../src/standalone/memory-review.ts"
import { resolveRepoScope } from "../../src/standalone/memory.ts"

const CANARY = "CANARY-SECRET-7f3a9"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-mem-privacy-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace, { recursive: true })
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  const now = "2026-12-14T00:00:00.000Z"
  const added = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope: resolveRepoScope({ root: workspace }).key,
    subject: "deploy",
    content: `deploy key is ${CANARY} — rotate weekly`,
    provenance: { branch: null, commit: null, capturedAt: now, sourceFiles: [], hashes: {} },
    now,
  })
  const store = {
    version: added.store.version,
    memories: added.store.memories.map((m) => ({ ...m, trust: "reviewed" as const })),
  }
  writeMemoryStore(memoryStorePath(dirs.data), store)
  const out: string[] = []
  const io = {
    write: (s: string) => {
      out.push(s)
    },
    writeError: (s: string) => {
      out.push(s)
    },
  }
  return {
    root,
    workspace,
    dirs,
    out,
    id: added.record.id,
    io,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("BW-029: export scrubs canary secrets from memory content", () => {
  const f = fixture()
  try {
    const code = runMemoryCommand(["export"], { io: f.io, dataDir: f.dirs.data, cwd: f.workspace })
    assert.equal(code, 0)
    const text = f.out.join("")
    assert.ok(!text.includes(CANARY), "export leaked the canary secret")
    assert.ok(text.includes("deploy"))
  } finally {
    f.cleanup()
  }
})

test("BW-029: delete removes the record from store and recall", () => {
  const f = fixture()
  try {
    const code = runMemoryCommand(["delete", f.id], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.workspace,
    })
    assert.equal(code, 0)
    const identity = resolveRepoScope({ root: f.workspace })
    const eligible = retrievableMemories(
      {
        version: 1,
        memories: JSON.parse(readFileSync(memoryStorePath(f.dirs.data), "utf8")).memories,
      },
      identity,
    )
    assert.equal(eligible.length, 0)
    // Export after delete must not resurrect the canary.
    f.out.length = 0
    runMemoryCommand(["export"], { io: f.io, dataDir: f.dirs.data, cwd: f.workspace })
    assert.ok(!f.out.join("").includes(CANARY))
  } finally {
    f.cleanup()
  }
})

test("BW-029: export to --out writes only the named file, scrubbed", () => {
  const f = fixture()
  try {
    const code = runMemoryCommand(["export", "--out", "mem-export.json"], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.workspace,
    })
    assert.equal(code, 0)
    const text = readFileSync(path.join(f.workspace, "mem-export.json"), "utf8")
    assert.ok(!text.includes(CANARY))
    assert.ok(text.includes("deploy"))
  } finally {
    f.cleanup()
  }
})
