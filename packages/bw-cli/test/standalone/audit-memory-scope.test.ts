import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { runMemoryCommand } from "../../src/standalone/memory-cli.ts"
import {
  addMemory,
  emptyMemoryStore,
  memoryStorePath,
  resolveRepoScope,
  writeMemoryStore,
} from "../../src/standalone/memory.ts"
import {
  enqueue,
  queuePath,
  readQueue,
  writeQueue,
  type MemoryQueue,
} from "../../src/standalone/memory-review.ts"

function twoProjects() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memscope-"))
  const projA = path.join(root, "projA")
  const projB = path.join(root, "projB")
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  const out: string[] = []
  const io = {
    write: (s: string) => {
      out.push(s)
    },
    writeError: (s: string) => {
      out.push(s)
    },
  }
  const idA = resolveRepoScope({ root: projA })
  const idB = resolveRepoScope({ root: projB })
  return {
    root,
    projA,
    projB,
    dirs,
    io,
    out,
    idA,
    idB,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function seedReviewed(
  f: ReturnType<typeof twoProjects>,
  dir: string,
  scopeKey: string,
  id: string,
  content: string,
) {
  const now = new Date().toISOString()
  const added = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope: scopeKey,
    subject: "Layout",
    content,
    provenance: { branch: null, commit: null, capturedAt: now, sourceFiles: [], hashes: {} },
    now,
  })
  const record = { ...added.record, id, trust: "reviewed" as const }
  const existing = f.dirs.data
  void existing
  void dir
  return record
}

test("SCOPE: list from project B hides project A records; delete of A id from B refused", () => {
  const f = twoProjects()
  try {
    const recA = seedReviewed(f, f.projA, f.idA.key, "noteA", "alpha secret layout")
    const recB = seedReviewed(f, f.projB, f.idB.key, "noteB", "beta layout")
    writeMemoryStore(memoryStorePath(f.dirs.data), { version: 1, memories: [recA, recB] })

    f.out.length = 0
    runMemoryCommand(["list"], { io: f.io, dataDir: f.dirs.data, cwd: f.projB })
    assert.ok(!f.out.join("").includes("alpha"), "B list leaked A record")
    assert.ok(f.out.join("").includes("beta"))

    const delCode = runMemoryCommand(["delete", "noteA"], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.projB,
    })
    assert.notEqual(delCode, 0, "B deleted A's record")
    const after = JSON.parse(readFileSync(memoryStorePath(f.dirs.data), "utf8"))
    assert.ok(after.memories.some((m: { id: string }) => m.id === "noteA"))

    // Positive control: A manages its own record.
    const ownCode = runMemoryCommand(["delete", "noteA"], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.projA,
    })
    assert.equal(ownCode, 0)
  } finally {
    f.cleanup()
  }
})

test("SCOPE: foreign candidate cannot be accepted or batch-adopted from project B", () => {
  const f = twoProjects()
  try {
    const queue: MemoryQueue = enqueue(
      { version: 1, candidates: [] },
      [
        {
          kind: "verified-failure",
          subject: "failure-x",
          content: "check failed in project A",
          sources: [{ kind: "test", ref: "node --test", digest: "d".repeat(64) }],
          proposedAt: new Date().toISOString(),
        },
      ],
      new Date().toISOString(),
    )
    writeQueue(queuePath(f.dirs.data), queue)
    const candId = queue.candidates[0]!.id

    // B lists: foreign candidate must not appear as actionable.
    f.out.length = 0
    runMemoryCommand(["list"], { io: f.io, dataDir: f.dirs.data, cwd: f.projB })
    assert.ok(!f.out.join("").includes("check failed in project A"), "B saw A's candidate")

    const acceptCode = runMemoryCommand(["accept", candId, "--by", "qa", "--evidence", "ev"], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.projB,
    })
    assert.notEqual(acceptCode, 0, "B accepted A's candidate")

    const batchCode = runMemoryCommand(["accept-all", "--by", "qa", "--evidence", "ev"], {
      io: f.io,
      dataDir: f.dirs.data,
      cwd: f.projB,
    })
    const storeText = existsSync(memoryStorePath(f.dirs.data))
      ? readFileSync(memoryStorePath(f.dirs.data), "utf8")
      : '{"memories":[]}'
    const store = JSON.parse(storeText)
    assert.ok(
      !store.memories.some((m: { content: string }) => m.content.includes("project A")),
      `batch adopted foreign failure: exit ${batchCode}`,
    )
    // Candidate still queued (quarantined, not deleted).
    assert.ok(readQueue(queuePath(f.dirs.data)).candidates.length >= 1)
  } finally {
    f.cleanup()
  }
})

test("SCOPE: export scrubs provenance hash KEYS as well as values", () => {
  const f = twoProjects()
  try {
    const marker = "TESTCANARY20261214EXAMPLEONLY"
    const rel = `${marker}.ts`
    writeFileSync(path.join(f.projA, rel), "// fixture\n")
    const now = new Date().toISOString()
    const added = addMemory(emptyMemoryStore(), {
      kind: "convention",
      scope: f.idA.key,
      subject: "file rule",
      content: `see ${rel}`,
      provenance: {
        branch: null,
        commit: null,
        capturedAt: now,
        sourceFiles: [rel],
        hashes: { [rel]: "a".repeat(64) },
      },
      now,
    })
    writeMemoryStore(memoryStorePath(f.dirs.data), {
      version: 1,
      memories: [{ ...added.record, trust: "reviewed" as const }],
    })
    f.out.length = 0
    const code = runMemoryCommand(["export"], { io: f.io, dataDir: f.dirs.data, cwd: f.projA })
    assert.equal(code, 0)
    assert.ok(!f.out.join("").includes(marker), "canary leaked via provenance hash key")
  } finally {
    f.cleanup()
  }
})
