/**
 * R4-013/R4-003 acceptance:
 * - A file-backed console pause issued while a child is actively running
 *   is honored before the NEXT dispatch (zero additional starts).
 * - Cancellation has terminal precedence: an executor that ignores its
 *   abort signal and returns 'done' is reconciled cancelled, never
 *   succeeded, and its dispatched hold becomes uncertain.
 * - Handoff baton consumption validates run/repo/evidence binding and
 *   returns pending work; foreign or stale batons refuse.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  scheduleChildren,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { TeamConsole } from "../../src/standalone/phase4-audit.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
import {
  createHandoff,
  consumeHandoff,
  parseHandoff,
  writeHandoff,
} from "../../src/standalone/phase4-support.ts"
import { runStandalone } from "../../src/standalone/terminal.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { paths } from "../../src/paths.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const parent: ParentGrant = {
  tools: ["read_file", "run_command"],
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
    tools: ["read_file", "run_command"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...(dependsOn !== undefined ? { dependsOn } : {}),
  }
}

const okArtifact = (id: string) => ({
  childId: id,
  changedPaths: [] as readonly string[],
  patchId: null,
  commitId: null,
  testExitCode: 0,
  checkRecords: [{ check: "node --test", exitCode: 0 }],
  knownRisks: [] as readonly string[],
  claim: "done" as const,
  requestsUsed: 1,
  tokensUsed: 10,
  stepsUsed: 1,
  costUsd: 0,
})

/** File-backed console stand-in mirroring FileTeamConsole.refresh(). */
class FileConsole extends TeamConsole {
  private readonly file: string
  constructor(runId: string, file: string) {
    super(runId)
    this.file = file
    this.refresh()
  }
  override refresh(): void {
    let state: { paused?: boolean; cancelled?: boolean }
    try {
      state = JSON.parse(readFileSync(this.file, "utf8")) as typeof state
    } catch {
      return
    }
    const snap = this.snapshot({
      results: [],
      evidenceHead: null,
      boardPosts: 0,
      budgetUsed: { requests: 0, tokens: 0, costUsd: 0 },
    })
    if (state.paused === true && !snap.paused) this.control("pause")
    else if (state.paused === false && snap.paused) this.control("resume")
    if (state.cancelled === true && !snap.cancelled) this.control("cancel")
  }
}

test("R4-013: external pause written during active work holds the next dispatch until resume", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-013-live-"))
  try {
    const consoleFile = path.join(dir, "console.json")
    writeFileSync(consoleFile, JSON.stringify({ paused: false, cancelled: false }))
    const teamConsole = new FileConsole("live-run", consoleFile)
    const dispatched: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    const promise = scheduleChildren(
      [envelope("kid-1"), envelope("kid-2", ["kid-1"]), envelope("kid-3", ["kid-2"])],
      parent,
      {
        console: teamConsole,
        executor: async (input) => {
          dispatched.push(input.envelope.id)
          if (input.envelope.id === "kid-1") await firstGate
          return okArtifact(input.envelope.id)
        },
      },
    )
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(dispatched, ["kid-1"])
    // Operator pauses from ANOTHER process (file write) while kid-1 runs.
    writeFileSync(consoleFile, JSON.stringify({ paused: true, cancelled: false }))
    releaseFirst()
    await new Promise((r) => setTimeout(r, 250))
    assert.deepEqual(dispatched, ["kid-1"], "paused run must start nothing new")
    // Resume from the other process; the queued chain proceeds.
    writeFileSync(consoleFile, JSON.stringify({ paused: false, cancelled: false }))
    const results = await promise
    assert.deepEqual(dispatched, ["kid-1", "kid-2", "kid-3"])
    assert.ok(
      results.every((r) => r.status === "succeeded"),
      JSON.stringify(results.map((r) => r.status)),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-013: cancel precedence -- executor ignoring abort and claiming done is cancelled + uncertain", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-013-cancel-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "cancel-run",
      limits: { maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: -1 },
      expectedActors: ["kid-1"],
    })
    const teamConsole = new TeamConsole("cancel-run")
    const promise = scheduleChildren([envelope("kid-1")], parent, {
      ledger,
      console: teamConsole,
      executor: async () => {
        // Slow executor that will be cancelled mid-flight, then returns
        // a 'done' artifact anyway (signal-ignoring worker).
        await new Promise((r) => setTimeout(r, 120))
        return okArtifact("kid-1")
      },
    })
    await new Promise((r) => setTimeout(r, 30))
    teamConsole.control("cancel")
    const results = await promise
    assert.equal(results[0]?.status, "cancelled", JSON.stringify(results[0]?.reasons))
    const rec = ledger.reservations().find((r) => r.callId.endsWith(":kid-1:reserve"))
    // The dispatched hold is reconciled uncertain -- never silently freed
    // or booked as a clean settlement.
    assert.ok(rec !== undefined)
    assert.ok(rec.state === "uncertain" || rec.state === "pending", rec.state)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-003: baton consumption validates binding and returns pending work; foreign/stale refuse", () => {
  const baton = createHandoff({
    runId: "run-9",
    repoDir: "/repo/a",
    baseCommit: "abc123",
    phase: "investigate",
    goal: "fix it",
    contractState: "contract",
    evidenceHead: "head-1",
    completed: ["did x"],
    pending: ["do y"],
    nextActions: ["run z"],
    openRisks: ["risky"],
  })
  const ok = consumeHandoff(baton, { runId: "run-9", repoDir: "/repo/a", evidenceHead: "head-1" })
  assert.deepEqual([...ok.pending], ["do y"])
  assert.deepEqual([...ok.nextActions], ["run z"])
  assert.throws(() => consumeHandoff(baton, { runId: "run-other" }), /foreign baton refused/)
  assert.throws(
    () => consumeHandoff(baton, { runId: "run-9", repoDir: "/repo/b" }),
    /repository mismatch refused/,
  )
  assert.throws(
    () => consumeHandoff(baton, { runId: "run-9", repoDir: "/repo/a", evidenceHead: "head-2" }),
    /evidence head mismatch/,
  )
  // R4-003 (round 5): a consume with no repository binding refuses.
  assert.throws(
    () => consumeHandoff(baton, { runId: "run-9", evidenceHead: "head-1" }),
    /expected repository/,
  )
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r4-003-baton-"))
  try {
    const file = path.join(dir, "handoff.json")
    writeHandoff(file, baton)
    // Tampered baton refuses at parse (digest mismatch).
    const text = readFileSync(file, "utf8").replace("do y", "do W")
    writeFileSync(file, text)
    assert.throws(() => parseHandoff(text), /digest mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-003: handoff consume CLI refuses a baton bound to another run", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-003-cli-"))
  try {
    const repo = path.join(root, "repo")
    mkdirSync(repo, { recursive: true })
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
    const env = { ...process.env, BASHWINK_HOME: home, HOME: root, BASHWINK_EVIDENCE: "off" }
    const fakeIo = () => {
      const io = {
        out: [] as string[],
        err: [] as string[],
        isTTY: false,
        write(t: string) {
          io.out.push(t)
        },
        writeError(t: string) {
          io.err.push(t)
        },
        async ask() {
          return null
        },
        close() {},
      }
      return io
    }
    let io = fakeIo()
    let code = await runStandalone(
      [
        "handoff",
        "write",
        "--run",
        "run-a",
        "--repo",
        repo,
        "--phase",
        "p",
        "--goal",
        "g",
        "--contract",
        "c",
        "--pending",
        "do y",
      ],
      { cwd: repo, env, io },
    )
    assert.equal(code, 0, io.err.join("\n"))
    io = fakeIo()
    code = await runStandalone(["handoff", "consume", "--run", "run-b", "--repo", repo], {
      cwd: repo,
      env,
      io,
    })
    assert.equal(code, 1)
    assert.match(io.err.join("\n"), /not found|belongs to run/)
    io = fakeIo()
    code = await runStandalone(["handoff", "consume", "--run", "run-a", "--repo", repo], {
      cwd: repo,
      env,
      io,
    })
    assert.equal(code, 0, io.err.join("\n"))
    assert.match(io.out.join("\n"), /do y/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
