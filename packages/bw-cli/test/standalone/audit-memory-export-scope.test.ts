import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { runMemoryCommand } from "../../src/standalone/memory-cli.ts"
import { memoryStorePath, resolveRepoScope, writeMemoryStore } from "../../src/standalone/memory.ts"
import { queuePath } from "../../src/standalone/memory-review.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-mem-export2-"))
  const projA = path.join(root, "projA")
  const projB = path.join(root, "projB")
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })
  writeFileSync(path.join(projA, "src.ts"), "export const a = 1\n")
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  const now = new Date().toISOString()
  const mk = (id: string, dir: string, content: string) => ({
    id,
    scope: resolveRepoScope({ root: dir }).key,
    kind: "convention" as const,
    subject: "Layout",
    content,
    trust: "reviewed" as const,
    createdAt: now,
    updatedAt: now,
    provenance: { branch: null, commit: null, capturedAt: now, sourceFiles: [], hashes: {} },
  })
  writeMemoryStore(memoryStorePath(dirs.data), {
    version: 1,
    memories: [mk("noteA", projA, "alpha note"), mk("noteB", projB, "beta secret note")],
  })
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
    projA,
    projB,
    dirs,
    io,
    out,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("RECHECK2-BW029: export from project A never includes project B by default", () => {
  const f = fixture()
  try {
    const code = runMemoryCommand(["export"], { io: f.io, dataDir: f.dirs.data, cwd: f.projA })
    assert.equal(code, 0)
    const data = JSON.parse(f.out.join(""))
    assert.equal(data.memories.length, 1)
    assert.equal(data.memories[0].id, "noteA")
    assert.ok(!f.out.join("").includes("beta"))
  } finally {
    f.cleanup()
  }
})

test("RECHECK2-BW029: --all is the explicit broader export", () => {
  const f = fixture()
  try {
    const code = runMemoryCommand(["export", "--all"], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.projA,
    })
    assert.equal(code, 0)
    const data = JSON.parse(f.out.join(""))
    assert.equal(data.memories.length, 2)
    assert.equal(data.scope, "all-projects")
  } finally {
    f.cleanup()
  }
})

test("RECHECK2-BW029: acceptance stamps real source hashes; audit trail persists", () => {
  const f = fixture()
  try {
    // Seed a candidate queue entry referencing src.ts, then accept via CLI.
    const dirs = f.dirs
    const queueFile = queuePath(dirs.data)
    writeFileSync(
      queueFile,
      JSON.stringify({
        version: 1,
        candidates: [
          {
            id: "cand1",
            kind: "convention",
            subject: "Layout",
            content: "see src.ts for the layout",
            sources: [{ kind: "file", ref: "src.ts" }],
            createdAt: new Date().toISOString(),
            projectKey: resolveRepoScope({ root: f.projA }).key,
            workspace: f.projA,
          },
        ],
      }),
    )
    const code = runMemoryCommand(["accept", "cand1", "--by", "qa", "--evidence", "ev-1"], {
      io: f.io,
      dataDir: dirs.data,
      cwd: f.projA,
    })
    assert.equal(code, 0, f.out.join(""))
    const store = JSON.parse(readFileSync(memoryStorePath(dirs.data), "utf8"))
    const accepted = store.memories.find((m: { content: string }) => m.content.includes("src.ts"))
    assert.ok(accepted, "candidate was not accepted")
    assert.ok(
      accepted.provenance.hashes["src.ts"],
      `acceptance stamped no source hash: ${JSON.stringify(accepted.provenance)}`,
    )
    assert.ok(existsSync(path.join(dirs.data, "memory-audit.jsonl")), "audit trail not persisted")
    const audit = readFileSync(path.join(dirs.data, "memory-audit.jsonl"), "utf8")
    assert.match(audit, /"kind":"added"/)
  } finally {
    f.cleanup()
  }
})
