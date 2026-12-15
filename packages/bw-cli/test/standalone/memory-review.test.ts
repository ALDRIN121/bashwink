import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  addMemory,
  emptyMemoryStore,
  resolveRepoScope,
  setMemoryTrust,
  type MemoryProvenance,
  type MemoryStore,
} from "../../src/standalone/memory.ts"
import type { MemoryCandidate } from "../../src/standalone/memory-candidates.ts"
import {
  applyDecision,
  deleteMemory,
  editCandidate,
  emptyQueue,
  enqueue,
  queuePath,
  readQueue,
  retrievableMemories,
  reviewBatch,
  writeQueue,
} from "../../src/standalone/memory-review.ts"

const NOW = "2026-11-29T00:00:00.000Z"
const SCOPE = "repo:github.com/acme/repo"
const identity = resolveRepoScope({ root: "/work/repo", remote: "git@github.com:acme/repo.git" })

function provenance(): MemoryProvenance {
  return {
    branch: "main",
    commit: "abc123",
    capturedAt: NOW,
    sourceFiles: ["src/sum.ts"],
    hashes: { "src/sum.ts": "deadbeef" },
  }
}

const context = {
  scope: SCOPE,
  provenance: provenance(),
  approvedBy: "aldrin",
  evidence: ["evidence:run-1"],
  now: NOW,
  projectKey: SCOPE,
}

function candidate(
  subject: string,
  content: string,
  kind: MemoryCandidate["kind"] = "convention",
): MemoryCandidate {
  return {
    kind,
    subject,
    content,
    sources: [{ kind: "message", ref: "assistant" }],
    proposedAt: NOW,
  }
}

function seededQueue() {
  return enqueue(
    emptyQueue(),
    [candidate("runner", "Use node --test"), candidate("pkg", "Use bun")],
    NOW,
    // R3-005: candidates carry their origin project stamp; the review
    // context must name the same project or decisions are skipped.
    { projectKey: SCOPE, workspace: SCOPE },
  )
}

test("the queue round-trips on disk with owner-only permissions", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-queue-"))
  try {
    const file = queuePath(root)
    const queue = seededQueue()
    writeQueue(file, queue)
    assert.deepEqual(readQueue(file), queue)
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(readQueue(path.join(root, "absent.json")).candidates.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an edited candidate is committed with its edited content", () => {
  const queue = seededQueue()
  const id = queue.candidates[0]!.id
  const edited = editCandidate(queue, id, { content: "Use node --test with --test-reporter=tap" })
  assert.match(edited.candidates[0]!.content, /test-reporter=tap/)

  const result = applyDecision(edited, emptyMemoryStore(), { id, action: "accept" }, context)
  assert.ok(result.record)
  assert.equal(result.record.content, "Use node --test with --test-reporter=tap")
  assert.equal(result.queue.candidates.length, 1, "the accepted item leaves the queue")
})

test("a rejected candidate never reaches the store or retrieval", () => {
  const queue = seededQueue()
  const id = queue.candidates[0]!.id
  const result = applyDecision(queue, emptyMemoryStore(), { id, action: "reject" }, context)

  assert.equal(result.store.memories.length, 0)
  assert.equal(result.queue.candidates.length, 1)
  assert.equal(
    result.queue.candidates.some((entry) => entry.id === id),
    false,
    "a rejected candidate leaves the queue",
  )
  assert.deepEqual(retrievableMemories(result.store, identity), [])
})

test("batch review accepts some, rejects others, and leaves retrieval clean", () => {
  const queue = seededQueue()
  const [first, second] = queue.candidates
  const batch = reviewBatch(
    queue,
    emptyMemoryStore(),
    [
      { id: first!.id, action: "accept" },
      { id: second!.id, action: "reject" },
    ],
    context,
  )

  assert.equal(batch.accepted.length, 1)
  assert.deepEqual(batch.rejected, [second!.id])
  assert.equal(batch.queue.candidates.length, 0)
  assert.equal(batch.store.memories.length, 1)
  assert.equal(batch.store.memories[0]!.trust, "reviewed")

  const retrievable = retrievableMemories(batch.store, identity)
  assert.equal(retrievable.length, 1)
  assert.equal(retrievable[0]!.content, "Use node --test")
  assert.equal(
    retrievable.some((memory) => memory.content === "Use bun"),
    false,
    "the rejected item is absent from retrieval",
  )
})

test("batch review reports a candidate that cannot be accepted instead of throwing", () => {
  const queue = seededQueue()
  const id = queue.candidates[0]!.id
  const batch = reviewBatch(queue, emptyMemoryStore(), [{ id, action: "accept" }], {
    ...context,
    evidence: [],
  })
  assert.equal(batch.accepted.length, 0)
  assert.equal(batch.skipped.length, 1)
  assert.match(batch.skipped[0]!.reason, /evidence/)
  assert.equal(batch.store.memories.length, 0)
})

test("an edited candidate may not become empty", () => {
  const queue = seededQueue()
  const id = queue.candidates[0]!.id
  const result = applyDecision(
    queue,
    emptyMemoryStore(),
    { id, action: "edit", content: "  " },
    context,
  )
  assert.equal(result.record, undefined)
  assert.match(result.reason ?? "", /empty/)
})

test("a deleted memory is absent from retrieval, and unverified memory never appears", () => {
  const first = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope: SCOPE,
    subject: "runner",
    content: "Use node --test",
    provenance: provenance(),
    now: NOW,
  })
  let store: MemoryStore = setMemoryTrust(first.store, first.record.id, "reviewed")
  const unreviewed = addMemory(store, {
    kind: "convention",
    scope: SCOPE,
    subject: "pkg",
    content: "Use bun",
    provenance: provenance(),
    now: NOW,
  })
  store = unreviewed.store

  const before = retrievableMemories(store, identity)
  assert.equal(before.length, 1, "only reviewed memory is retrievable")
  assert.equal(before[0]!.content, "Use node --test")

  const after = deleteMemory(store, first.record.id)
  assert.deepEqual(
    retrievableMemories(after, identity),
    [],
    "deleted memory is gone from retrieval",
  )
})
