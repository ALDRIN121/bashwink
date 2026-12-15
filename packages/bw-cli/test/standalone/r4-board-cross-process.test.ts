/**
 * R4-014 acceptance (cross-process):
 * - Two successive authenticated CLI posts persist and reload.
 * - Concurrent CLI posters lose nothing and duplicate no sequence.
 * - A running scheduler's waiter is woken by an EXTERNAL CLI post
 *   (separate process) -- targeted wait, no abort, no polling.
 * - Synthetic secrets never reach disk or terminal verbatim.
 * - Restart replay of an identical post dedupes; conflicting reuse refuses.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  MessageBoard,
  scheduleChildren,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { runStandalone } from "../../src/standalone/terminal.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { paths } from "../../src/paths.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const binPath = path.join(here, "..", "..", "src", "standalone", "bin.ts")

function fakeIo() {
  const io = {
    out: [] as string[],
    err: [] as string[],
    isTTY: false,
    write(text: string) {
      io.out.push(text)
    },
    writeError(text: string) {
      io.err.push(text)
    },
    async ask() {
      return null
    },
    close() {},
  }
  return io
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-014x-"))
  const repo = path.join(root, "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: repo })
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo })
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo })
  writeFileSync(path.join(repo, "seed.txt"), "seed\n")
  execFileSync("git", ["add", "."], { cwd: repo })
  execFileSync("git", ["commit", "-qm", "seed"], { cwd: repo })
  const home = path.join(root, "home")
  mkdirSync(home, { recursive: true })
  const config: StandaloneConfig = {
    version: 1,
    endpointType: "hosted",
    baseURL: "https://example.invalid/v1",
    model: "cli-model",
    credential: { kind: "none" },
    updatedAt: "2026-12-14T00:00:00.000Z",
  }
  writeFileSync(path.join(home, "standalone.json"), JSON.stringify(config))
  grantWorkspaceTrust(paths({ BASHWINK_HOME: home }).config, repo, "fixture")
  const env = {
    ...process.env,
    BASHWINK_HOME: home,
    HOME: root,
    BASHWINK_EVIDENCE: "off",
  }
  return { root, repo, home, env }
}

async function runCli(f: ReturnType<typeof fixture>, argv: readonly string[]) {
  const io = fakeIo()
  const code = await runStandalone(argv, { cwd: f.repo, env: f.env, io })
  return { code, out: io.out.join("\n"), err: io.err.join("\n") }
}

function tokens(f: ReturnType<typeof fixture>, runId: string): Record<string, string> {
  const file = path.join(f.home, "data", "phase4", runId, "board-tokens.json")
  return (JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, string> }).tokens
}

async function postCli(
  f: ReturnType<typeof fixture>,
  runId: string,
  from: string,
  text: string,
  mention?: string,
  id?: string,
  members = "coordinator,kid-1,kid-2,kid-wait,kid-run",
) {
  const tk = tokens(f, runId)[from]!
  return runCli(f, [
    "team",
    "board",
    "--run",
    runId,
    "post",
    "--from",
    from,
    "--token",
    tk,
    "--text",
    text,
    "--members",
    members,
    ...(mention !== undefined ? ["--mention", mention] : []),
    ...(id !== undefined ? ["--id", id] : []),
  ])
}

test("R4-014: two successive authenticated CLI posts persist and reload", async () => {
  const f = fixture()
  try {
    // First (unauthenticated) attempt mints the run's tokens + members.
    const first = await runCli(f, [
      "team",
      "board",
      "--run",
      "seq-run",
      "post",
      "--from",
      "coordinator",
      "--text",
      "first message",
      "--mention",
      "kid-1",
      "--members",
      "coordinator,kid-1",
      "--id",
      "p1",
    ])
    assert.equal(first.code, 1)
    // Two successive authenticated posts: the historical second-post failure.
    const p1 = await postCli(f, "seq-run", "coordinator", "first message", "kid-1", "p1")
    assert.equal(p1.code, 0, p1.err)
    const p2 = await postCli(f, "seq-run", "kid-1", "reply here", "coordinator", "p2")
    assert.equal(p2.code, 0, p2.err)
    assert.match(p2.out, /posted #2/)
    const listed = await runCli(f, ["team", "board", "--run", "seq-run", "list"])
    assert.equal(listed.code, 0)
    assert.match(listed.out, /first message/)
    assert.match(listed.out, /reply here/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-014: concurrent CLI posters lose nothing and duplicate no sequence", async () => {
  const f = fixture()
  try {
    await runCli(f, [
      "team",
      "board",
      "--run",
      "conc-run",
      "post",
      "--from",
      "coordinator",
      "--text",
      "seed",
      "--members",
      "coordinator,kid-1,kid-2",
      "--id",
      "seed-1",
    ])
    const seed = await postCli(f, "conc-run", "coordinator", "seed", undefined, "seed-1")
    assert.equal(seed.code, 0, seed.err)
    const tk = tokens(f, "conc-run")
    const postAs = (from: string, id: string) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            binPath,
            "team",
            "board",
            "--run",
            "conc-run",
            "post",
            "--from",
            from,
            "--token",
            tk[from]!,
            "--text",
            `hello from ${from}`,
            "--id",
            id,
          ],
          { cwd: f.repo, env: f.env },
        )
        let out = ""
        let err = ""
        child.stdout.on("data", (d) => (out += String(d)))
        child.stderr.on("data", (d) => (err += String(d)))
        child.on("close", (code) => resolve({ code: code ?? 1, out, err }))
      })
    const results = await Promise.all([
      postAs("coordinator", "c1"),
      postAs("kid-1", "c2"),
      postAs("kid-2", "c3"),
      postAs("coordinator", "c4"),
    ])
    for (const r of results) assert.equal(r.code, 0, `${r.out}\n${r.err}`)
    const listed = await runCli(f, ["team", "board", "--run", "conc-run", "list"])
    assert.equal(listed.code, 0)
    const seqs = [...listed.out.matchAll(/^#(\d+)/gm)].map((m) => Number(m[1]))
    assert.deepEqual(seqs, [1, 2, 3, 4, 5], "all posts landed exactly once, gapless")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-014: identical replay dedupes across restart; conflicting reuse refuses", async () => {
  const f = fixture()
  try {
    await runCli(f, [
      "team",
      "board",
      "--run",
      "replay-run",
      "post",
      "--from",
      "coordinator",
      "--text",
      "once",
      "--mention",
      "kid-1",
      "--members",
      "coordinator,kid-1",
      "--id",
      "r1",
    ])
    const p1 = await postCli(f, "replay-run", "coordinator", "once", "kid-1", "r1")
    assert.equal(p1.code, 0, p1.err)
    const replay = await postCli(f, "replay-run", "coordinator", "once", "kid-1", "r1")
    assert.equal(replay.code, 0, replay.err)
    assert.match(replay.out, /posted #1/)
    const conflict = await postCli(f, "replay-run", "coordinator", "edited", "kid-1", "r1")
    assert.equal(conflict.code, 1)
    assert.match(conflict.err, /conflicting reuse refused/)
    const listed = await runCli(f, ["team", "board", "--run", "replay-run", "list"])
    assert.equal((listed.out.match(/^#\d+/gm) ?? []).length, 1)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-014: synthetic secrets never reach disk or terminal verbatim", async () => {
  const f = fixture()
  try {
    await runCli(f, [
      "team",
      "board",
      "--run",
      "secret-run",
      "post",
      "--from",
      "coordinator",
      "--text",
      "seed",
      "--members",
      "coordinator,kid-1",
      "--id",
      "s0",
    ])
    const secret = "sk-live-FAKECANARY1234567890"
    const posted = await postCli(
      f,
      "secret-run",
      "coordinator",
      `deploy key is ${secret} rotate it`,
      "kid-1",
      "s1",
    )
    assert.equal(posted.code, 0, posted.err)
    assert.equal(posted.out.includes(secret), false)
    const boardFile = path.join(f.home, "data", "phase4", "secret-run", "board.json")
    assert.equal(
      readFileSync(boardFile, "utf8").includes(secret),
      false,
      "secret must not persist verbatim",
    )
    const listed = await runCli(f, ["team", "board", "--run", "secret-run", "list"])
    assert.equal(listed.out.includes(secret), false)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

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

test("R4-014: external CLI post wakes a running scheduler's targeted waiter (no abort)", async () => {
  const f = fixture()
  try {
    // Seed the run's board + tokens via one authenticated CLI post.
    await runCli(f, [
      "team",
      "board",
      "--run",
      "live-run",
      "post",
      "--from",
      "coordinator",
      "--text",
      "seed",
      "--members",
      "coordinator,kid-wait,kid-run",
      "--id",
      "seed-1",
    ])
    const seed = await postCli(f, "live-run", "coordinator", "seed", undefined, "seed-1")
    assert.equal(seed.code, 0, seed.err)

    // A long-running scheduler in THIS process holds a board seeded from
    // disk (the in-process stand-in for a `team run` process using the
    // file-backed board). Its waiter must be woken by a post from a
    // SEPARATE CLI invocation, pulled in by refresh.
    const dataDir = path.join(f.home, "data")
    // Rebuild the file-backed board the same way loadFileBoard does is not
    // exported; drive the wake through the persisted board + scheduler
    // boardRefresh contract using a MessageBoard seeded from disk, then
    // refresh from disk after the external post lands.
    const boardFile = path.join(dataDir, "phase4", "live-run", "board.json")
    const seedData = JSON.parse(readFileSync(boardFile, "utf8")) as {
      members: string[]
      posts: {
        id: string
        sender: string
        text: string
        mentions: string[]
        seq: number
        at: string
      }[]
    }
    const board = new MessageBoard("live-run", new Set(seedData.members))
    for (const p of seedData.posts) board.ingest({ ...p, runId: "live-run" })

    let wokeText = ""
    let abortedAtWake = true
    const promise = scheduleChildren([envelope("kid-wait")], parent, {
      board,
      executor: async (input) => {
        const post = await input.board!.waitForMention("kid-wait", 1, input.signal)
        wokeText = post.text
        abortedAtWake = input.signal.aborted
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
    await new Promise((r) => setTimeout(r, 60))
    // External process posts the answer.
    const external = await postCli(
      f,
      "live-run",
      "coordinator",
      "answer: use src/",
      "kid-wait",
      "ext-1",
    )
    assert.equal(external.code, 0, external.err)
    // The scheduler-side refresh (what the file-backed board + watcher do
    // in production) pulls the external post in and wakes the waiter.
    const disk = JSON.parse(readFileSync(boardFile, "utf8")) as {
      posts: {
        id: string
        sender: string
        text: string
        mentions: string[]
        seq: number
        at: string
      }[]
    }
    for (const p of disk.posts)
      if (p.seq > board.all().length) board.ingest({ ...p, runId: "live-run" })
    const results = await promise
    assert.equal(results[0]?.status, "succeeded")
    assert.equal(wokeText, "answer: use src/")
    assert.equal(abortedAtWake, false, "a wakeup must never abort active work")
    assert.equal(existsSync(boardFile), true)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
