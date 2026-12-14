/**
 * R4-011 acceptance: team integrate verifies exact patches, requires
 * approval, and runs declared checks in the integrated tree.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { allocateWorktree } from "../../src/standalone/coordinator.ts"
import { runStandalone } from "../../src/standalone/terminal.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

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
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-011-"))
  const repo = path.join(root, "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" })
  git(["init", "-q"])
  git(["config", "user.email", "t@example.com"])
  git(["config", "user.name", "Tester"])
  writeFileSync(path.join(repo, "src", "value.cjs"), "module.exports = 0\n")
  git(["add", "."])
  git(["commit", "-qm", "seed"])
  const base = git(["rev-parse", "HEAD"]).trim()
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
  const env = { ...process.env, BASHWINK_HOME: home, HOME: root, BASHWINK_EVIDENCE: "off" }

  // One real child: allocate, write + commit on its branch, record results.
  const a = allocateWorktree({ repoDir: repo, childId: "kid-a", baseCommit: base })
  mkdirSync(path.join(a.worktree, "src", "a"), { recursive: true })
  writeFileSync(path.join(a.worktree, "src", "a", "value.cjs"), "module.exports = 'a'\n")
  git(["add", "."], a.worktree)
  git(["commit", "-qm", "kid-a work"], a.worktree)

  const runDir = path.join(home, "data", "phase4", "run-011")
  mkdirSync(runDir, { recursive: true })
  const envelope = {
    id: "kid-a",
    goal: "build a",
    mode: "write",
    readablePaths: ["."],
    writablePaths: ["src/a"],
    testChecks: ["node -e process.exit(0)"],
    model: "cli-model",
    budget: { maxRequests: 5, maxTokens: 10_000, maxSteps: 10, maxCostUsd: 0, timeoutMs: 10_000 },
    tools: ["read_file", "edit_file"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
  }
  writeFileSync(
    path.join(runDir, "results.json"),
    JSON.stringify([
      {
        envelope,
        status: "succeeded",
        worktree: a.worktree,
        branch: a.branch,
        artifact: {
          childId: "kid-a",
          changedPaths: ["src/a/value.cjs"],
          patchId: null,
          commitId: null,
          testExitCode: 0,
          knownRisks: [],
          claim: "done",
          requestsUsed: 1,
          tokensUsed: 0,
          stepsUsed: 1,
          costUsd: 0,
        },
        reasons: [],
      },
    ]),
    "utf8",
  )
  return {
    root,
    repo,
    base,
    home,
    env,
    runDir,
    git,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

async function runIntegrate(f: ReturnType<typeof fixture>, extra: readonly string[]) {
  const io = fakeIo()
  const code = await runStandalone(
    ["team", "integrate", "--run", "run-011", "--base", f.base, "--repo", f.repo, ...extra],
    { cwd: f.repo, env: f.env, io },
  )
  return { code, out: io.out.join("\n"), err: io.err.join("\n") }
}

test("R4-011: preview verifies patches and merges nothing; unapproved apply merges nothing", async () => {
  const f = fixture()
  try {
    const preview = await runIntegrate(f, ["--preview"])
    assert.equal(preview.code, 0, preview.err)
    assert.match(preview.out, /kid-a: patch verified/)
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)

    const unapproved = await runIntegrate(f, [])
    assert.equal(unapproved.code, 1)
    assert.match(unapproved.err, /nothing approved-and-verified/)
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)
  } finally {
    f.cleanup()
  }
})

test("R4-011: approved integration merges the verified patch and runs integrated checks", async () => {
  const f = fixture()
  try {
    const applied = await runIntegrate(f, ["--approve", "kid-a"])
    assert.equal(applied.code, 0, applied.out + applied.err)
    assert.match(applied.out, /merged: kid-a/)
    assert.match(applied.out, /integrated checks passed/)
    const integratedFile = path.join(
      f.repo,
      ".bashwink-worktrees",
      "integration",
      "src",
      "a",
      "value.cjs",
    )
    assert.match(readFileSync(integratedFile, "utf8"), /'a'/)
    const record = JSON.parse(readFileSync(path.join(f.runDir, "integration.json"), "utf8")) as {
      merged: string[]
    }
    assert.deepEqual(record.merged, ["kid-a"])
  } finally {
    f.cleanup()
  }
})

test("R4-011: a branch drifted since the run is refused (observed != claimed paths)", async () => {
  const f = fixture()
  try {
    // Someone commits an extra file onto the child branch after the run.
    const wt = path.join(f.repo, ".bashwink-worktrees", "kid-a")
    writeFileSync(path.join(wt, "src", "sneaky.cjs"), "module.exports = 'sneaky'\n")
    f.git(["add", "."], wt)
    f.git(["commit", "-qm", "post-run drift"], wt)
    const preview = await runIntegrate(f, ["--preview", "--approve", "kid-a"])
    assert.equal(preview.code, 1)
    assert.match(preview.out, /REFUSED.*branch drift/)
    const applied = await runIntegrate(f, ["--approve", "kid-a"])
    assert.equal(applied.code, 1)
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)
  } finally {
    f.cleanup()
  }
})
