/**
 * BW-038 five-scenario multi-agent fixture suite.
 *
 * Deterministic outcomes through the real stack (scheduler + worktrees +
 * run ledger + board), no provider:
 *  1. independent-file — two writers, disjoint scopes → both succeed, worktrees distinct.
 *  2. same-file conflict — two writers, overlapping scopes → serialize, both succeed in order.
 *  3. provider timeout — a child exceeding its budget → failed, dependent blocked.
 *  4. budget exhaustion — shared ledger admits one child, refuses the second undispatched.
 *  5. one child failure — a failing child blocks its dependent; the run reports both.
 *
 * No scenario pushes or deploys anything: worktrees stay local under the repo.
 */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  MessageBoard,
  allocateWorktree,
  patchDigest,
  integrateChildren,
  releaseWorktree,
  scheduleChildren,
  type ChildArtifact,
  type ChildEnvelope,
  type ChildResult,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const parent: ParentGrant = {
  tools: ["list_files", "read_file", "edit_file", "run_command"],
  writablePaths: ["src"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: {
    maxRequests: 1_000,
    maxTokens: 10_000_000,
    maxSteps: 200,
    maxCostUsd: 100,
    timeoutMs: 60_000,
  },
  model: "test-model",
}

function envelope(id: string, overrides: Partial<ChildEnvelope> = {}): ChildEnvelope {
  return {
    id,
    goal: `goal ${id}`,
    mode: "write",
    readablePaths: ["."],
    writablePaths: ["src"],
    testChecks: ["node --test"],
    model: "test-model",
    budget: { maxRequests: 5, maxTokens: 50_000, maxSteps: 50, maxCostUsd: 0, timeoutMs: 10_000 },
    tools: ["read_file", "edit_file", "run_command"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...overrides,
  }
}

function fixtureRepo(): { root: string; repo: string; head: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "bw-fixture038-"))
  const repo = path.join(root, "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" })
  git(["init", "-q"])
  git(["config", "user.email", "t@example.com"])
  git(["config", "user.name", "Tester"])
  writeFileSync(path.join(repo, "src", "value.cjs"), "module.exports = 0\n")
  git(["add", "."])
  git(["commit", "-qm", "seed"])
  const head = git(["rev-parse", "HEAD"]).trim()
  return { root, repo, head, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function writerExecutor(behaviour: (envelope: ChildEnvelope, worktree: string) => void) {
  return async (input: {
    envelope: ChildEnvelope
    worktree: string | null
    branch: string | null
  }): Promise<ChildArtifact> => {
    const worktree = input.worktree!
    behaviour(input.envelope, worktree)
    // Paths the child touched (vs the seed commit), whether or not the
    // behaviour committed them — the artifact gate requires real changed
    // paths for a write child's 'done' claim.
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: worktree, encoding: "utf8" })
    const uncommitted = status.stdout
      .split("\n")
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
    const committed = spawnSync("git", ["diff", "--name-only", "HEAD~1", "HEAD"], {
      cwd: worktree,
      encoding: "utf8",
    })
    const committedPaths =
      committed.status === 0
        ? committed.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : []
    const changedPaths = [...new Set([...committedPaths, ...uncommitted])]
    // R4-010: exact patch identity over the observed diff bytes (committed
    // + uncommitted vs the worktree HEAD parent seed). Paths alone never gate.
    const diffRun = spawnSync("git", ["diff", "HEAD~1"], { cwd: worktree, encoding: "utf8" })
    const diffText = diffRun.status === 0 ? diffRun.stdout : ""
    return {
      childId: input.envelope.id,
      changedPaths,
      patchId: patchDigest(diffText),
      commitId: null,
      testExitCode: 0,
      checkRecords: [{ check: "node --test", exitCode: 0 }],
      knownRisks: [],
      claim: "done",
      requestsUsed: 1,
      tokensUsed: 10,
      stepsUsed: 1,
      costUsd: 0,
    }
  }
}

function releaseAll(repo: string, results: readonly ChildResult[]): void {
  for (const r of results) {
    if (r.worktree !== undefined) {
      releaseWorktree({
        repoDir: repo,
        worktree: r.worktree,
        force: true,
        ...(r.branch !== undefined ? { branch: r.branch } : {}),
      })
    }
  }
  rmSync(path.join(repo, ".bashwink-worktrees", "integration"), { recursive: true, force: true })
}

test("BW-038 S1 independent-file: two disjoint writers succeed in distinct worktrees", async () => {
  const f = fixtureRepo()
  try {
    const results = await scheduleChildren(
      [
        envelope("kid-a", { writablePaths: ["src/a"] }),
        envelope("kid-b", { writablePaths: ["src/b"] }),
      ],
      parent,
      {
        repoDir: f.repo,
        baseCommit: f.head,
        executor: writerExecutor((env, wt) => {
          const dir = path.join(wt, env.id === "kid-a" ? "src/a" : "src/b")
          mkdirSync(dir, { recursive: true })
          writeFileSync(path.join(dir, "value.cjs"), `module.exports = "${env.id}"\n`)
        }),
      },
    )
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded"],
    )
    assert.notEqual(results[0]!.worktree, results[1]!.worktree)
    assert.match(readFileSync(path.join(results[0]!.worktree!, "src/a/value.cjs"), "utf8"), /kid-a/)
    assert.match(readFileSync(path.join(results[1]!.worktree!, "src/b/value.cjs"), "utf8"), /kid-b/)
    releaseAll(f.repo, results)
  } finally {
    f.cleanup()
  }
})

test("BW-038 S2 same-file conflict: overlapping writers serialize and both succeed", async () => {
  const f = fixtureRepo()
  try {
    const order: string[] = []
    const results = await scheduleChildren(
      [
        envelope("kid-a", { writablePaths: ["src/value.cjs"] }),
        envelope("kid-b", { writablePaths: ["src/value.cjs"] }),
      ],
      parent,
      {
        repoDir: f.repo,
        baseCommit: f.head,
        executor: writerExecutor((env, wt) => {
          order.push(env.id)
          writeFileSync(path.join(wt, "src/value.cjs"), `module.exports = "${env.id}"\n`)
        }),
      },
    )
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded"],
    )
    assert.deepEqual(
      order,
      ["kid-a", "kid-b"],
      "overlapping scopes must serialize in declaration order",
    )
    releaseAll(f.repo, results)
  } finally {
    f.cleanup()
  }
})

test("BW-038 S3 provider timeout: over-budget child fails, dependent blocked", async () => {
  const f = fixtureRepo()
  try {
    const results = await scheduleChildren(
      [
        envelope("kid-slow", {
          mode: "read",
          writablePaths: [],
          tools: ["read_file"],
          budget: { maxRequests: 5, maxTokens: 1000, maxSteps: 5, timeoutMs: 120 },
        }),
        envelope("kid-after", {
          mode: "read",
          writablePaths: [],
          tools: ["read_file"],
          dependsOn: ["kid-slow"],
        }),
      ],
      parent,
      {
        repoDir: f.repo,
        baseCommit: f.head,
        executor: async (input) => {
          if (input.envelope.id === "kid-slow") {
            await new Promise((resolve) => {
              input.signal.addEventListener("abort", () => resolve(undefined), { once: true })
              setTimeout(resolve, 5_000)
            })
            throw new Error("provider never answered")
          }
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
      },
    )
    const byId = new Map(results.map((r) => [r.envelope.id, r]))
    assert.equal(byId.get("kid-slow")?.status, "failed")
    assert.match(byId.get("kid-slow")?.reasons.join(" ") ?? "", /timeout/)
    assert.equal(byId.get("kid-after")?.status, "blocked")
  } finally {
    f.cleanup()
  }
})

test("BW-038 S4 budget exhaustion: second child refused by the ledger without dispatch", async () => {
  const f = fixtureRepo()
  const ledgerDir = mkdtempSync(path.join(tmpdir(), "bw-fixture038-ledger-"))
  try {
    const ledger = RunLedger.create({
      dir: ledgerDir,
      runId: "fixture038-budget",
      limits: { maxRequests: 6, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    const dispatched: string[] = []
    const results = await scheduleChildren(
      [
        envelope("kid-1", { mode: "read", writablePaths: [], tools: ["read_file"] }),
        envelope("kid-2", { mode: "read", writablePaths: [], tools: ["read_file"] }),
      ],
      parent,
      {
        repoDir: f.repo,
        baseCommit: f.head,
        ledger,
        executor: async (input) => {
          dispatched.push(input.envelope.id)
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
      },
    )
    // R4-005: exact outcomes. Each child reserves its full envelope budget
    // (5 requests) up front; the shared pool (6) admits exactly ONE at full
    // size -- the other is refused BEFORE dispatch (never launched).
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "rejected"],
      results.map((r) => `${r.envelope.id}:${r.status} ${r.reasons.join(";")}`).join(" | "),
    )
    assert.deepEqual(dispatched, ["kid-1"], "only the admitted child dispatched")
    assert.match(results[1]!.reasons.join(" "), /reservation refused/)
    assert.equal(ledger.usage().requests, 1, "only the admitted child's measured spend is booked")
  } finally {
    rmSync(ledgerDir, { recursive: true, force: true })
    f.cleanup()
  }
})

test("BW-038 S5 one child failure: failing child fails, dependent blocked, sibling succeeds", async () => {
  const f = fixtureRepo()
  try {
    const board = new MessageBoard(
      "fixture038",
      new Set(["coordinator", "kid-ok", "kid-bad", "kid-dep"]),
    )
    const results = await scheduleChildren(
      [
        envelope("kid-ok", { mode: "read", writablePaths: [], tools: ["read_file"] }),
        envelope("kid-bad", { mode: "read", writablePaths: [], tools: ["read_file"] }),
        envelope("kid-dep", {
          mode: "read",
          writablePaths: [],
          tools: ["read_file"],
          dependsOn: ["kid-bad"],
        }),
      ],
      parent,
      {
        repoDir: f.repo,
        baseCommit: f.head,
        board,
        executor: async (input) => {
          if (input.envelope.id === "kid-bad") {
            board.post({
              id: "bad-1",
              sender: "kid-bad",
              text: "blocked on missing fixture",
              mentions: ["coordinator"],
            })
            throw new Error("fixture missing")
          }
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
      },
    )
    const byId = new Map(results.map((r) => [r.envelope.id, r]))
    assert.equal(byId.get("kid-ok")?.status, "succeeded")
    assert.equal(byId.get("kid-bad")?.status, "failed")
    assert.equal(byId.get("kid-dep")?.status, "blocked")
    assert.equal(board.wakeupsFor("coordinator").length, 1)
    // No unauthorized pushes/deploys: the repo has no remotes and no new refs beyond local branches.
    const remotes = execFileSync("git", ["remote"], { cwd: f.repo, encoding: "utf8" }).trim()
    assert.equal(remotes, "")
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)
  } finally {
    f.cleanup()
  }
})

test("BW-038 integration: succeeded children merge into the integration worktree (conflicts reported, never forced)", async () => {
  const f = fixtureRepo()
  try {
    const results = await scheduleChildren(
      [
        envelope("kid-a", { writablePaths: ["src/a"] }),
        envelope("kid-b", { writablePaths: ["src/b"] }),
      ],
      parent,
      {
        repoDir: f.repo,
        baseCommit: f.head,
        executor: writerExecutor((env, wt) => {
          const rel = env.id === "kid-a" ? "src/a/value.cjs" : "src/b/value.cjs"
          mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true })
          writeFileSync(path.join(wt, rel), `module.exports = "${env.id}"\n`)
          execFileSync("git", ["add", "."], { cwd: wt })
          execFileSync("git", ["commit", "-qm", env.id], { cwd: wt })
        }),
      },
    )
    const { worktree, merged, conflicts } = integrateChildren({
      repoDir: f.repo,
      baseCommit: f.head,
      children: results,
    })
    assert.deepEqual([...merged].sort(), ["kid-a", "kid-b"])
    assert.equal(conflicts.length, 0)
    assert.match(readFileSync(path.join(worktree, "src/a/value.cjs"), "utf8"), /kid-a/)
    releaseAll(f.repo, results)
    rmSync(worktree, { recursive: true, force: true })
  } finally {
    f.cleanup()
  }
})

// Keep allocateWorktree referenced: the suite exercises it via the scheduler.
void allocateWorktree
