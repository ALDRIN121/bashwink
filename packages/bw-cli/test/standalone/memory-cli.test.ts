import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  emptyQueue,
  enqueue,
  queuePath,
  readQueue,
  writeQueue,
} from "../../src/standalone/memory-review.ts"
import { memoryStorePath, readMemoryStore, resolveRepoScope } from "../../src/standalone/memory.ts"
import { runMemoryCommand } from "../../src/standalone/memory-cli.ts"

const NOW = "2026-11-29T00:00:00.000Z"

function capture() {
  const out: string[] = []
  const err: string[] = []
  return {
    io: {
      write: (text: string) => out.push(text),
      writeError: (text: string) => err.push(text),
    },
    out: () => out.join(""),
    err: () => err.join(""),
  }
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-mem-cli-"))
  const dataDir = path.join(root, "data")
  const cwd = path.join(root, "workspace")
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
      {
        kind: "gotcha",
        subject: "trust",
        content: "Trust is per workspace",
        sources: [{ kind: "message", ref: "assistant" }],
        proposedAt: NOW,
      },
    ],
    NOW,
    { projectKey: resolveRepoScope({ root: cwd }).key, workspace: cwd },
  )
  writeQueue(queuePath(dataDir), queue)
  return {
    root,
    dataDir,
    cwd,
    queue,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("memory list shows queued candidates and the empty store", () => {
  const f = fixture()
  const c = capture()
  try {
    const code = runMemoryCommand(["list"], { dataDir: f.dataDir, cwd: f.cwd, io: c.io })
    assert.equal(code, 0)
    assert.match(c.out(), /Memory store v1/)
    assert.match(c.out(), /Candidates \(2\)/)
    assert.match(c.out(), /Use node --test/)
  } finally {
    f.cleanup()
  }
})

test("memory reject removes a candidate without writing memory", () => {
  const f = fixture()
  const c = capture()
  try {
    const id = f.queue.candidates[0]!.id
    assert.equal(runMemoryCommand(["reject", id], { dataDir: f.dataDir, cwd: f.cwd, io: c.io }), 0)
    assert.equal(readQueue(queuePath(f.dataDir)).candidates.length, 1)
    const store = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(store.ok, true)
    if (store.ok) assert.equal(store.store.memories.length, 0)
    assert.match(c.out(), /not retrievable/)
  } finally {
    f.cleanup()
  }
})

test("memory accept-all requires --by and --evidence and then commits every candidate", () => {
  const f = fixture()
  const c = capture()
  try {
    assert.equal(runMemoryCommand(["accept-all"], { dataDir: f.dataDir, cwd: f.cwd, io: c.io }), 2)
    assert.match(c.err(), /--by/)

    const ok = capture()
    const code = runMemoryCommand(
      ["accept-all", "--by", "tester", "--evidence", "evidence:run-1"],
      { dataDir: f.dataDir, cwd: f.cwd, io: ok.io },
    )
    assert.equal(code, 0)
    assert.match(ok.out(), /Accepted /)

    const store = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(store.ok, true)
    if (store.ok) {
      assert.equal(store.store.memories.length, 2)
      assert.ok(store.store.memories.every((memory) => memory.trust === "reviewed"))
    }
    assert.equal(readQueue(queuePath(f.dataDir)).candidates.length, 0)
  } finally {
    f.cleanup()
  }
})

test("memory edit changes what the reviewer will store", () => {
  const f = fixture()
  const c = capture()
  try {
    const id = f.queue.candidates[0]!.id
    assert.equal(
      runMemoryCommand(["edit", id, "Use node --test with a TAP reporter"], {
        dataDir: f.dataDir,
        cwd: f.cwd,
        io: c.io,
      }),
      0,
    )
    const queue = readQueue(queuePath(f.dataDir))
    assert.equal(queue.candidates[0]!.content, "Use node --test with a TAP reporter")
  } finally {
    f.cleanup()
  }
})

test("memory delete removes a durable record and trust requires evidence", () => {
  const f = fixture()
  try {
    const accept = capture()
    assert.equal(
      runMemoryCommand(["accept-all", "--by", "tester", "--evidence", "e1"], {
        dataDir: f.dataDir,
        cwd: f.cwd,
        io: accept.io,
      }),
      0,
    )
    const store = readMemoryStore(memoryStorePath(f.dataDir))
    assert.equal(store.ok, true)
    if (!store.ok) return
    const id = store.store.memories[0]!.id

    const noEvidence = capture()
    assert.equal(
      runMemoryCommand(["trust", id], { dataDir: f.dataDir, cwd: f.cwd, io: noEvidence.io }),
      2,
    )
    assert.match(noEvidence.err(), /requires evidence/)

    const trust = capture()
    assert.equal(
      runMemoryCommand(["trust", id, "--evidence", "e2"], {
        dataDir: f.dataDir,
        cwd: f.cwd,
        io: trust.io,
      }),
      0,
    )
    const trusted = readMemoryStore(memoryStorePath(f.dataDir))
    if (trusted.ok) {
      assert.equal(trusted.store.memories.find((memory) => memory.id === id)!.trust, "trusted")
    }

    const del = capture()
    assert.equal(
      runMemoryCommand(["delete", id], { dataDir: f.dataDir, cwd: f.cwd, io: del.io }),
      0,
    )
    const after = readMemoryStore(memoryStorePath(f.dataDir))
    if (after.ok) assert.equal(after.store.memories.length, 1)
  } finally {
    f.cleanup()
  }
})
