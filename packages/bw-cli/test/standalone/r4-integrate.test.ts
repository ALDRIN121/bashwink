/**
 * R4-011 acceptance: team integrate verifies exact patches against the
 * run's RECORDED pinned base + recorded content digests, requires
 * approval, and runs declared checks in the integrated tree. The fixture
 * records results the way a real pinned-base run would (real branch,
 * real diff digest, real tree digest) -- caller-supplied --base and
 * same-path content drift both refuse.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  lstatSync as fsLstat,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync as fsReadlink,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { allocateWorktree, patchDigest } from "../../src/standalone/coordinator.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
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

/** Seed a REAL run ledger whose expected actors carry valid linked evidence chains. */
function seedRunLedger(runDir: string, runId: string, actorIds: readonly string[]): void {
  mkdirSync(runDir, { recursive: true })
  if (RunLedger.exists(runDir)) return
  const ledger = RunLedger.create({
    dir: runDir,
    runId,
    limits: { maxRequests: 1000, maxTokens: 1_000_000, maxCostUsd: 1000 },
    expectedActors: [...actorIds],
  })
  for (const actorId of actorIds) {
    const recorder = ledger.actorRecorder(actorId)
    recorder.recordTool(
      "after",
      { id: `${actorId}:seed`, tool: "seed", sessionID: runId },
      { status: "completed", note: "fixture evidence" },
    )
    ledger.linkActorHead(
      actorId,
      path.join(runDir, `evidence-${actorId}.jsonl`),
      recorder.head,
      recorder.length,
    )
    ledger.bindActorSession(actorId, runId)
  }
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
  // R4-011: recorded content identity exactly as production derives it --
  // patchId over observedDiffText (diff vs base + untracked section), tree
  // digest over HEAD + that same text.
  // R4-011 (round 3): derive exactly as production observedDiffText does
  // (--binary tracked diff + untracked bytes/mode/symlink section).
  const observedDiffText = (wt: string) => {
    const committed = git(["diff", "--binary", "--no-color", base], wt)
    const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], wt)
    const chunks: string[] = [committed]
    for (const rel of untracked.split("\0").filter(Boolean).sort()) {
      const abs = path.join(wt, rel)
      const st = fsLstat(abs)
      if (st.isSymbolicLink()) chunks.push(`U ${rel} symlink -> ${fsReadlink(abs)}`)
      else if (st.isFile()) {
        const bytes = readFileSync(abs)
        chunks.push(
          `U ${rel} mode=${(st.mode & 0o777).toString(8)} bytes=${bytes.length} sha=${patchDigest(bytes.toString("latin1"))}`,
        )
      } else chunks.push(`U ${rel} non-file mode=${(st.mode & 0o777).toString(8)}`)
    }
    return chunks.join("\n")
  }
  const recordedDiffText = observedDiffText(a.worktree)
  const recordedPatchId = patchDigest(recordedDiffText)
  const headText = git(["rev-parse", "HEAD"], a.worktree).trim()
  const recordedTreeDigest = patchDigest(`${headText}\n${recordedDiffText}`)

  const runDir = path.join(home, "data", "phase4", "run-011")
  mkdirSync(runDir, { recursive: true })
  // R4-011 (round 6): integration now REQUIRES a verifiable ledger.
  seedRunLedger(runDir, "run-011", ["kid-a"])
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
        baseCommit: base,
        repoDir: repo,
        artifact: {
          childId: "kid-a",
          changedPaths: ["src/a/value.cjs"],
          patchId: recordedPatchId,
          commitId: null,
          testExitCode: 0,
          checkRecords: [{ check: "node -e process.exit(0)", exitCode: 0 }],
          observedTreeDigest: recordedTreeDigest,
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

test(
  "R4-011: approved integration merges the verified patch and runs integrated checks",
  { skip: process.platform !== "darwin" },
  async () => {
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
  },
)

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
    assert.match(preview.out, /REFUSED.*content drift/)
    const applied = await runIntegrate(f, ["--approve", "kid-a"])
    assert.equal(applied.code, 1)
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)
  } finally {
    f.cleanup()
  }
})

test("R4-011: same-path content drift (approved file edited since the run) refuses integration", async () => {
  const f = fixture()
  try {
    const wt = path.join(f.repo, ".bashwink-worktrees", "kid-a")
    writeFileSync(path.join(wt, "src", "a", "value.cjs"), "module.exports = 'tampered'\n")
    f.git(["add", "."], wt)
    f.git(["commit", "-qm", "same-path drift"], wt)
    const preview = await runIntegrate(f, ["--preview", "--approve", "kid-a"])
    assert.equal(preview.code, 1, preview.out + preview.err)
    assert.match(preview.out, /REFUSED.*(patch identity mismatch|tree drift)/)
    const applied = await runIntegrate(f, ["--approve", "kid-a"])
    assert.equal(applied.code, 1)
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)
  } finally {
    f.cleanup()
  }
})

test("R4-011: caller-supplied --base mismatching the recorded base refuses (stale selection)", async () => {
  const f = fixture()
  try {
    const io = fakeIo()
    const code = await runStandalone(
      [
        "team",
        "integrate",
        "--run",
        "run-011",
        "--base",
        "0".repeat(40),
        "--repo",
        f.repo,
        "--preview",
      ],
      { cwd: f.repo, env: f.env, io },
    )
    assert.equal(code, 1)
    assert.match(io.err.join("\n"), /does not match the run's recorded base/)
  } finally {
    f.cleanup()
  }
})

test("R4-011: mixed approved set with a drifted member refuses the whole merge", async () => {
  const f = fixture()
  try {
    // Drift kid-a after the run, then approve it alongside a preview:
    // integration must refuse outright, never merge a partial set.
    const wt = path.join(f.repo, ".bashwink-worktrees", "kid-a")
    writeFileSync(path.join(wt, "src", "a", "value.cjs"), "module.exports = 'tampered'\n")
    f.git(["add", "."], wt)
    f.git(["commit", "-qm", "drift"], wt)
    const applied = await runIntegrate(f, ["--approve", "kid-a"])
    assert.equal(applied.code, 1)
    assert.match(applied.err, /refusing to merge a partial set/)
    assert.equal(existsSync(path.join(f.repo, ".bashwink-worktrees", "integration")), false)
  } finally {
    f.cleanup()
  }
})
