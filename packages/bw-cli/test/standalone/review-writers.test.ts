import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { acquireFileLock } from "../../../bw-evidence/src/file-lock.ts"
import type { MemoryCandidate } from "../../src/standalone/memory-candidates.ts"
import {
  emptyQueue,
  enqueue,
  queuePath,
  readQueue,
  updateQueue,
  writeQueue,
} from "../../src/standalone/memory-review.ts"

const NOW = "2026-12-16T00:00:00.000Z"

function candidate(subject: string): MemoryCandidate {
  return {
    kind: "convention",
    subject,
    content: "Use node --test",
    sources: [{ kind: "message", ref: "assistant" }],
    proposedAt: NOW,
  }
}

test("T13: updateQueue persists its mutation", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-review-writers-"))
  try {
    const file = queuePath(root)
    const next = updateQueue(file, (queue) =>
      enqueue(queue, [candidate("runner")], NOW, { projectKey: "repo:acme", workspace: "/w" }),
    )
    assert.equal(next.candidates.length, 1)
    assert.equal(readQueue(file).candidates.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T13: updateQueue blocks on the cross-process queue lock", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-review-writers-"))
  try {
    const file = queuePath(root)
    writeQueue(file, emptyQueue())
    const held = acquireFileLock(`${file}.lock`, { timeoutMs: 1_000 })
    try {
      assert.throws(
        () => updateQueue(file, (queue) => queue, { timeoutMs: 100 }),
        /lock|busy|timed out/i,
      )
    } finally {
      held.release()
    }
    const merged = updateQueue(file, (queue) =>
      enqueue(queue, [candidate("runner")], NOW, { projectKey: "repo:acme", workspace: "/w" }),
    )
    assert.equal(merged.candidates.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
