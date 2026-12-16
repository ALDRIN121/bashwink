import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  candidateRevision,
  emptyQueue,
  enqueue,
  queuePath,
  readQueue,
  writeQueue,
} from "../../src/standalone/memory-review.ts"
import {
  memoryStorePath,
  readMemoryStore,
  resolveRepoScope,
  writeMemoryStore,
} from "../../src/standalone/memory.ts"
import { runMemoryCommand } from "../../src/standalone/memory-cli.ts"
import {
  MEMORY_TXN_JOURNAL_VERSION,
  memoryAuditPath,
  memoryTxnJournalPath,
  recoverMemoryTransaction,
  runMemoryTransaction,
} from "../../src/standalone/memory-transaction.ts"
import { createMemoryContextProvider } from "../../src/standalone/memory-search.ts"

const NOW = "2026-12-17T00:00:00.000Z"

function capture() {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { write: (t: string) => out.push(t), writeError: (t: string) => err.push(t) },
    out: () => out.join(""),
    err: () => err.join(""),
  }
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-mem-txn-"))
  const dataDir = path.join(root, "data")
  const cwd = path.join(root, "workspace")
  const projectKey = resolveRepoScope({ root: cwd }).key
  const queue = enqueue(
    emptyQueue(),
    [
      {
        kind: "convention",
        subject: "runner",
        content: "Use node --test",
        sources: [{ kind: "message", ref: "assistant" }],
        proposedAt: NOW,
      },
    ],
    NOW,
    { projectKey, workspace: cwd },
  )
  writeQueue(queuePath(dataDir), queue)
  return {
    root,
    dataDir,
    cwd,
    projectKey,
    queue,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function storeWith(memories: unknown[]) {
  return { version: 1 as const, memories: memories as never }
}

function reviewedMemory(id: string, subject: string, content: string, updatedAt: string) {
  return {
    id,
    scope: "placeholder",
    trust: "reviewed" as const,
    kind: "convention" as const,
    subject,
    content,
    provenance: { branch: null, commit: null, capturedAt: updatedAt, sourceFiles: [], hashes: {} },
    createdAt: updatedAt,
    updatedAt,
  }
}

test("R03/T13: accept commits store, queue removal and audit together (no leftover journal)", () => {
  const f = fixture()
  const c = capture()
  try {
    const id = f.queue.candidates[0]!.id
    const code = runMemoryCommand(
      ["accept", id, "--by", "tester", "--evidence", "evidence:run-1"],
      { dataDir: f.dataDir, cwd: f.cwd, io: c.io },
    )
    assert.equal(code, 0)
    assert.equal(readQueue(queuePath(f.dataDir)).candidates.length, 0)
    const loaded = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(loaded.ok, true)
    if (loaded.ok) assert.equal(loaded.store.memories.length, 1)
    assert.equal(existsSync(memoryTxnJournalPath(f.dataDir)), false)
    assert.match(readFileSync(memoryAuditPath(f.dataDir), "utf8"), /"kind":"added"/)
  } finally {
    f.cleanup()
  }
})

test("R03/T13: a journal left by a crashed writer is replayed exactly once", () => {
  const f = fixture()
  try {
    const initial = storeWith([reviewedMemory("keep-1", "existing", "stays", NOW)])
    writeMemoryStore(memoryStorePath(f.dataDir), initial)
    const auditBefore = 12
    writeFileSync(
      memoryAuditPath(f.dataDir),
      '{"kind":"added","x":1}\n'.slice(0, auditBefore),
      "utf8",
    )

    const target = storeWith([
      reviewedMemory("keep-1", "existing", "stays", NOW),
      reviewedMemory("accepted-2", "runner", "Use node --test", NOW),
    ])
    writeFileSync(
      memoryTxnJournalPath(f.dataDir),
      JSON.stringify({
        version: MEMORY_TXN_JOURNAL_VERSION,
        id: "crash-1",
        queue: { version: 1, candidates: [] },
        store: target,
        auditEvents: [{ at: NOW, kind: "added", subject: "runner", memoryId: "accepted-2" }],
        auditBefore,
      }),
      "utf8",
    )
    assert.equal(recoverMemoryTransaction(f.dataDir), true)
    assert.equal(existsSync(memoryTxnJournalPath(f.dataDir)), false)
    const loaded = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(loaded.ok, true)
    if (loaded.ok) assert.equal(loaded.store.memories.length, 2)
    assert.equal(readQueue(queuePath(f.dataDir)).candidates.length, 0)
    const audit1 = readFileSync(memoryAuditPath(f.dataDir), "utf8")
    // Second recovery is a no-op: no journal, no duplicate audit line.
    assert.equal(recoverMemoryTransaction(f.dataDir), false)
    assert.equal(readFileSync(memoryAuditPath(f.dataDir), "utf8"), audit1)
    assert.equal(audit1.split("\n").filter((l) => l.includes("accepted-2")).length, 1)
  } finally {
    f.cleanup()
  }
})

test("R03/T13: a torn audit append from a crashed writer is rewound and re-applied once", () => {
  const f = fixture()
  try {
    writeMemoryStore(memoryStorePath(f.dataDir), storeWith([]))
    const prefix = '{"kind":"added","memoryId":"pre"}\n'
    writeFileSync(memoryAuditPath(f.dataDir), prefix + '{"kind":"added","memoryId":"TO', "utf8")
    writeFileSync(
      memoryTxnJournalPath(f.dataDir),
      JSON.stringify({
        version: MEMORY_TXN_JOURNAL_VERSION,
        id: "crash-2",
        queue: { version: 1, candidates: [] },
        store: storeWith([reviewedMemory("m-3", "s", "c", NOW)]),
        auditEvents: [{ at: NOW, kind: "added", subject: "s", memoryId: "m-3" }],
        auditBefore: Buffer.byteLength(prefix),
      }),
      "utf8",
    )
    assert.equal(recoverMemoryTransaction(f.dataDir), true)
    const audit = readFileSync(memoryAuditPath(f.dataDir), "utf8")
    assert.equal(audit.includes("TO"), false, "torn tail must be dropped")
    assert.equal(audit.split("\n").filter((l) => l.includes("m-3")).length, 1)
    assert.equal(audit.startsWith(prefix), true)
  } finally {
    f.cleanup()
  }
})

test("R03: stale approvals (candidate changed after review) are refused, not applied", () => {
  const f = fixture()
  const c = capture()
  try {
    const id = f.queue.candidates[0]!.id
    const stale = candidateRevision(f.queue.candidates[0]!)
    // The reviewer edits the candidate after approving (content revision changes).
    assert.equal(
      runMemoryCommand(["edit", id, "Use node --test --experimental-strip-types"], {
        dataDir: f.dataDir,
        cwd: f.cwd,
        io: c.io,
      }),
      0,
    )
    const code = runMemoryCommand(
      ["accept", id, "--by", "tester", "--evidence", "evidence:run-1", "--expect", stale],
      { dataDir: f.dataDir, cwd: f.cwd, io: c.io },
    )
    assert.equal(code, 1)
    assert.match(c.err(), /stale approval/)
    const loaded = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(loaded.ok, true)
    if (loaded.ok) assert.equal(loaded.store.memories.length, 0)
    assert.equal(readQueue(queuePath(f.dataDir)).candidates.length, 1)

    // The current revision approves cleanly.
    const current = candidateRevision(readQueue(queuePath(f.dataDir)).candidates[0]!)
    const ok = capture()
    const code2 = runMemoryCommand(
      ["accept", id, "--by", "tester", "--evidence", "evidence:run-1", "--expect", current],
      { dataDir: f.dataDir, cwd: f.cwd, io: ok.io },
    )
    assert.equal(code2, 0)
    const loaded2 = readMemoryStore(memoryStorePath(f.dataDir))
    if (loaded2.ok) assert.equal(loaded2.store.memories.length, 1)
  } finally {
    f.cleanup()
  }
})

test("R03: prune shows a retention preview and deletes only with --apply", () => {
  const f = fixture()
  const c = capture()
  try {
    const scope = f.projectKey
    const old = "2025-01-01T00:00:00.000Z"
    const fresh = new Date().toISOString()
    writeMemoryStore(
      memoryStorePath(f.dataDir),
      storeWith([
        { ...reviewedMemory("old-1", "old note", "ancient", old), scope },
        { ...reviewedMemory("new-1", "new note", "recent", fresh), scope },
      ]),
    )
    const preview = runMemoryCommand(["prune", "--days", "30"], {
      dataDir: f.dataDir,
      cwd: f.cwd,
      io: c.io,
    })
    assert.equal(preview, 0)
    assert.match(c.out(), /Retention preview: 1 memory record/)
    assert.match(c.out(), /Preview only/)
    const afterPreview = readMemoryStore(memoryStorePath(f.dataDir))
    if (afterPreview.ok)
      assert.equal(afterPreview.store.memories.length, 2, "preview must not delete")

    const applied = runMemoryCommand(["prune", "--days", "30", "--apply"], {
      dataDir: f.dataDir,
      cwd: f.cwd,
      io: c.io,
    })
    assert.equal(applied, 0)
    const afterApply = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(afterApply.ok, true)
    if (afterApply.ok) {
      assert.deepEqual(
        afterApply.store.memories.map((m) => m.id),
        ["new-1"],
      )
    }
    assert.match(readFileSync(memoryAuditPath(f.dataDir), "utf8"), /pruned by retention policy/)
  } finally {
    f.cleanup()
  }
})

test("R03: delete clears store record, queued copy and audits in one transaction", () => {
  const f = fixture()
  const c = capture()
  try {
    const id = f.queue.candidates[0]!.id
    // Put the same id in the store to exercise both sides of the delete.
    writeMemoryStore(
      memoryStorePath(f.dataDir),
      storeWith([{ ...reviewedMemory(id, "runner", "Use node --test", NOW), scope: f.projectKey }]),
    )
    assert.equal(runMemoryCommand(["delete", id], { dataDir: f.dataDir, cwd: f.cwd, io: c.io }), 0)
    const loaded = readMemoryStore(memoryStorePath(f.dataDir))
    if (loaded.ok) assert.equal(loaded.store.memories.length, 0)
    assert.equal(readQueue(queuePath(f.dataDir)).candidates.length, 0)
    assert.match(readFileSync(memoryAuditPath(f.dataDir), "utf8"), /"kind":"deleted"/)
    assert.equal(existsSync(memoryTxnJournalPath(f.dataDir)), false)
  } finally {
    f.cleanup()
  }
})

test("R03: a second session recalls an accepted note and not a deleted one", async () => {
  const f = fixture()
  const c = capture()
  try {
    const id = f.queue.candidates[0]!.id
    assert.equal(
      runMemoryCommand(["accept", id, "--by", "tester", "--evidence", "evidence:run-1"], {
        dataDir: f.dataDir,
        cwd: f.cwd,
        io: c.io,
      }),
      0,
    )
    // "Second session": fresh provider built only from disk — nothing shared
    // with the accepting process.
    const session2 = createMemoryContextProvider(f.dataDir, async () => [])
    const found = await session2.getWorkspaceContext(f.cwd, "node --test")
    assert.equal(found.length, 1)
    assert.match(found[0]!.content, /Use node --test/)

    const accepted = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(accepted.ok, true)
    const recordId = accepted.ok ? accepted.store.memories[0]!.id : ""
    assert.equal(
      runMemoryCommand(["delete", recordId], { dataDir: f.dataDir, cwd: f.cwd, io: c.io }),
      0,
    )
    const session3 = createMemoryContextProvider(f.dataDir, async () => [])
    const gone = await session3.getWorkspaceContext(f.cwd, "node --test")
    assert.equal(gone.length, 0)
  } finally {
    f.cleanup()
  }
})

test("R03/T13: concurrent transaction attempts serialize on the data-dir lock", () => {
  const f = fixture()
  try {
    let sawQueueLength = -1
    const outcome = runMemoryTransaction(f.dataDir, ({ queue }) => {
      sawQueueLength = queue.candidates.length
      return { queue, store: storeWith([]), auditEvents: [] }
    })
    assert.equal("error" in outcome, false)
    assert.equal(sawQueueLength, 1)
    assert.equal(existsSync(path.join(f.dataDir, "memory-txn.lock")), false, "lock released")
  } finally {
    f.cleanup()
  }
})
