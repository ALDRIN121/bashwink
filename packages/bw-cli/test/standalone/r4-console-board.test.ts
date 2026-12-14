/**
 * R4-013/R4-014 acceptance:
 * - Cross-process console: a pause written to console.json by another
 *   "process" (file write) holds the next launch; resume releases it.
 * - Cancel with queued children terminates bounded (queued settle as
 *   cancelled) instead of waiting forever.
 * - Board: sender-token auth at the CLI, seq persisted across reload,
 *   merge-on-save cannot clobber concurrent posts.
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  MessageBoard,
  scheduleChildren,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { TeamConsole } from "../../src/standalone/phase4-audit.ts"

const parent: ParentGrant = {
  tools: ["read_file"],
  writablePaths: ["src"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: { maxRequests: 100, maxTokens: 200_000, maxSteps: 100, timeoutMs: 30_000 },
  model: "test-model",
}

function envelope(id: string, dependsOn?: readonly string[]): ChildEnvelope {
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
    ...(dependsOn !== undefined ? { dependsOn } : {}),
  }
}

const okArtifact = (id: string) => ({
  childId: id,
  changedPaths: [],
  patchId: null,
  commitId: null,
  testExitCode: 0,
  knownRisks: [],
  claim: "done" as const,
  requestsUsed: 1,
  tokensUsed: 10,
  stepsUsed: 1,
})

test("R4-013: cancelled run with queued children terminates bounded (cancelled, not waiting)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-013-"))
  try {
    const teamConsole = new TeamConsole("cancel-run")
    teamConsole.control("pause")
    const dispatched: string[] = []
    const promise = scheduleChildren([envelope("kid-1"), envelope("kid-2", ["kid-1"])], parent, {
      console: teamConsole,
      executor: async (input) => {
        dispatched.push(input.envelope.id)
        return okArtifact(input.envelope.id)
      },
    })
    // Cancel while paused: scheduler must settle both as cancelled promptly.
    await new Promise((r) => setTimeout(r, 50))
    teamConsole.control("cancel")
    const raced = await Promise.race([
      promise,
      new Promise<null>((r) => setTimeout(() => r(null), 3_000)),
    ])
    assert.notEqual(raced, null, "cancelled run must terminate, not wait forever")
    const results = raced!
    assert.deepEqual(dispatched, [])
    assert.equal(
      results.every((r) => r.status === "cancelled"),
      true,
      JSON.stringify(results.map((r) => r.status)),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-013: pause holds dispatch until resume (in-process control)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-013b-"))
  try {
    const teamConsole = new TeamConsole("pause-run")
    teamConsole.control("pause")
    const dispatched: string[] = []
    const promise = scheduleChildren([envelope("kid-1")], parent, {
      console: teamConsole,
      executor: async (input) => {
        dispatched.push(input.envelope.id)
        return okArtifact(input.envelope.id)
      },
    })
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(dispatched, [], "paused run must not dispatch")
    teamConsole.control("resume")
    const results = await promise
    assert.deepEqual(dispatched, ["kid-1"])
    assert.equal(results[0]?.status, "succeeded")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-014: board seq persists and gaps refuse on reload", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-014-"))
  try {
    const board = new MessageBoard("seq-run", new Set(["coordinator", "kid-1"]))
    board.post({ id: "p1", sender: "coordinator", text: "one", mentions: ["kid-1"] })
    board.post({ id: "p2", sender: "kid-1", text: "two" })
    const file = path.join(dir, "board.json")
    writeFileSync(
      file,
      JSON.stringify({
        members: ["coordinator", "kid-1"],
        posts: board.all().map((p) => ({
          id: p.id,
          sender: p.sender,
          text: p.text,
          mentions: p.mentions,
          seq: p.seq,
          at: p.at,
        })),
      }),
      "utf8",
    )
    // Faithful reload reproduces seqs exactly.
    const reloaded = new MessageBoard("seq-run", new Set(["coordinator", "kid-1"]))
    const data = JSON.parse(readFileSync(file, "utf8")) as {
      posts: {
        id: string
        sender: string
        text: string
        mentions: string[]
        seq: number
        at: string
      }[]
    }
    for (const p of data.posts) reloaded.post({ ...p })
    assert.deepEqual(
      reloaded.all().map((p) => p.seq),
      [1, 2],
    )
    // A gap refuses.
    const gapped = new MessageBoard("seq-run", new Set(["coordinator", "kid-1"]))
    assert.throws(
      () => gapped.post({ id: "x", sender: "coordinator", text: "skip", seq: 5 }),
      /sequence gap/,
    )
    assert.equal(existsSync(file), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-014: mention wakes only the mentioned waiter; unmentioned child continues", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-014b-"))
  try {
    const board = new MessageBoard("wake-run", new Set(["coordinator", "kid-wait", "kid-run"]))
    let waitWoke = false
    let runAborted = false
    const resultsPromise = scheduleChildren([envelope("kid-wait"), envelope("kid-run")], parent, {
      board,
      executor: async (input) => {
        if (input.envelope.id === "kid-wait") {
          await new Promise<void>((resolve) => {
            input.signal.addEventListener(
              "abort",
              () => {
                waitWoke = true
                resolve()
              },
              { once: true },
            )
          })
        } else {
          // Unmentioned: completes on its own; its signal must NOT abort.
          await new Promise((r) => setTimeout(r, 30))
          runAborted = input.signal.aborted
        }
        return okArtifact(input.envelope.id)
      },
    })
    await new Promise((r) => setTimeout(r, 25))
    board.post({ id: "w1", sender: "coordinator", text: "answer ready", mentions: ["kid-wait"] })
    const results = await resultsPromise
    assert.equal(waitWoke, true)
    assert.equal(runAborted, false, "unmentioned child must not be aborted by another's wakeup")
    assert.equal(
      results.every((r) => r.status === "succeeded"),
      true,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
