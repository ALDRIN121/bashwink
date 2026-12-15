import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  MessageBoard,
  scheduleChildren,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"

const parent: ParentGrant = {
  tools: ["read_file"],
  writablePaths: ["src"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: { maxRequests: 100, maxTokens: 200_000, maxSteps: 100, timeoutMs: 30_000 },
  model: "test-model",
}

function envelope(id: string): ChildEnvelope {
  return {
    id,
    goal: `goal ${id}`,
    mode: "read",
    readablePaths: ["."],
    writablePaths: [],
    testChecks: ["node --test"],
    model: "test-model",
    budget: { maxRequests: 5, maxTokens: 10_000, maxSteps: 10, timeoutMs: 10_000 },
    tools: ["read_file"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
  }
}

test("BW-100: a mentioning post wakes a targeted waiter (no abort), no polling", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-board-wake-"))
  try {
    const board = new MessageBoard("board-run", new Set(["coordinator", "kid-wait", "kid-post"]))
    let wokeWithMention = false
    const resultsPromise = scheduleChildren([envelope("kid-wait")], parent, {
      board,
      executor: async (input) => {
        assert.notEqual(input.board, null)
        // R4-014: targeted wait -- resolves on a mention, never aborts the
        // child's signal, never polls.
        const post = await input.board!.waitForMention("kid-wait", 0, input.signal)
        assert.equal(input.signal.aborted, false, "a wakeup must never abort active work")
        wokeWithMention = post.text.includes("answer")
        return {
          childId: input.envelope.id,
          changedPaths: [],
          patchId: null,
          commitId: null,
          testExitCode: 0,
          checkRecords: [{ check: "node --test", exitCode: 0 }],
          knownRisks: [],
          claim: "done" as const,
          requestsUsed: 1,
          tokensUsed: 10,
          stepsUsed: 1,
          costUsd: 0,
        }
      },
    })
    // Give the executor a tick to subscribe, then post the wakeup mention.
    await new Promise((r) => setTimeout(r, 25))
    board.post({
      id: "p1",
      sender: "coordinator",
      text: "answer: use src/",
      mentions: ["kid-wait"],
    })
    const results = await resultsPromise
    assert.equal(results[0]?.status, "succeeded")
    assert.equal(wokeWithMention, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-100: duplicate posts are idempotent; forged senders, non-member mentions and conflicting reuse refuse", () => {
  const board = new MessageBoard("board-run", new Set(["coordinator", "kid-a"]))
  const first = board.post({ id: "p1", sender: "coordinator", text: "hello", mentions: ["kid-a"] })
  const again = board.post({ id: "p1", sender: "coordinator", text: "hello", mentions: ["kid-a"] })
  assert.equal(again.seq, first.seq)
  assert.equal(again.text, "hello", "identical replay returns the original post")
  assert.equal(board.all().length, 1)
  // R4-014: id reuse with different content is a conflict, never a silent return.
  assert.throws(
    () => board.post({ id: "p1", sender: "coordinator", text: "hello (edited?)" }),
    /conflicting reuse refused/,
  )
  assert.equal(board.all().length, 1, "conflicting reuse never lands")

  assert.throws(
    () => board.post({ id: "p2", sender: "mallory", text: "forged" }),
    /forged authority/,
  )
  assert.throws(
    () => board.post({ id: "p3", sender: "coordinator", text: "hi", mentions: ["mallory"] }),
    /non-member/,
  )
  assert.equal(board.all().length, 1, "refused posts never land")
})
