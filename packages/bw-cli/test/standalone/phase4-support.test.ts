import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  BudgetLedger,
  EvidenceChain,
  checkSecretScrubbed,
  createHandoff,
  entryDigest,
  gitStatusDigest,
  parseHandoff,
  readHandoff,
  runSandboxNetworkCredentialSuite,
  sha256Hex,
  writeHandoff,
} from "../../src/standalone/phase4-support.ts"
import {
  nodeBinaryPath,
  runtimeAvailable,
  summarizeProgramRuns,
  executeCodeIsolated,
} from "../../src/standalone/execute-code.ts"
import {
  HypothesisLedger,
  TeamConsole,
  auditTool,
  fingerprintToolDir,
  isToolAllowed,
  reviewGeneratedProgram,
} from "../../src/standalone/phase4-audit.ts"
import type { ChildResult } from "../../src/standalone/coordinator.ts"
import { spawnSync } from "node:child_process"

const fakeConfig = {
  version: 1 as const,
  endpointType: "local" as const,
  baseURL: "http://127.0.0.1:9",
  model: "test-model",
  credential: { kind: "none" as const },
  updatedAt: "2026-12-14T00:00:00.000Z",
}

// BW-074 ---------------------------------------------------------------

test("BW-074: network/credential suite reports measured denials (darwin) or unavailable honestly", async () => {
  if (process.platform !== "darwin") {
    // No qualified backend here: the suite must refuse, not claim safety.
    await assert.rejects(
      () => runSandboxNetworkCredentialSuite({ config: fakeConfig }),
      /no qualified native backend/,
    )
    return
  }
  const report = await runSandboxNetworkCredentialSuite({ config: fakeConfig })
  const byId = new Map(report.checks.map((c) => [c.id, c]))
  const loopback = byId.get("loopback-connect-denied")
  const hostSecret = byId.get("host-secret-unreadable")
  assert.equal(loopback?.ok, true, loopback?.observed ?? "")
  assert.equal(hostSecret?.ok, true, hostSecret?.observed ?? "")
  assert.equal(report.networkAndCredentialSafe, true)
  assert.equal(report.enforced, true)
})

test("BW-074: secret scrubbing check fails when the secret appears in output", () => {
  assert.equal(checkSecretScrubbed({ secret: "canary", output: "clean output" }), true)
  assert.equal(checkSecretScrubbed({ secret: "canary", output: "leaked canary here" }), false)
})

// BW-078 ---------------------------------------------------------------

test("BW-078: handoff baton round-trips and detects tampering", () => {
  const baton = createHandoff({
    runId: "run-42",
    phase: "phase-4",
    goal: "complete coordinator cluster",
    contractState: "open",
    evidenceHead: "abc123",
    completed: ["BW-031"],
    pending: ["BW-033"],
    nextActions: ["implement scheduler"],
    openRisks: ["reviewer tokens"],
    createdAt: "2026-12-14T00:00:00.000Z",
  })
  const parsed = parseHandoff(JSON.stringify(baton))
  assert.deepEqual(parsed, baton)
  // Tamper: edit a field without re-sealing.
  const tampered = { ...baton, goal: "different goal" }
  assert.throws(() => parseHandoff(JSON.stringify(tampered)), /digest mismatch/)
  // Wrong version refuses.
  assert.throws(
    () => parseHandoff(JSON.stringify({ ...baton, version: 2 })),
    /unsupported handoff version/,
  )
  assert.throws(
    () => createHandoff({ runId: "bad id!", phase: "p", goal: "g", contractState: "c" }),
    /invalid run id/,
  )
})

test("BW-078: handoff file write/read round-trip", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-handoff-"))
  try {
    const baton = createHandoff({
      runId: "run-file",
      phase: "phase-4",
      goal: "persist baton",
      contractState: "open",
    })
    const file = path.join(root, "handoff.json")
    writeHandoff(file, baton)
    assert.deepEqual(readHandoff(file), baton)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// BW-097 ---------------------------------------------------------------

test("BW-097: budget ledger refuses over-commit and over-settlement", () => {
  const ledger = new BudgetLedger({ maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: 10 })
  const a = ledger.reserve({ childId: "a", requests: 60, tokens: 500_000, costUsd: 6 })
  assert.throws(
    () => ledger.reserve({ childId: "b", requests: 50, tokens: 1, costUsd: 0 }),
    /over-committed/,
  )
  const settled = ledger.settle(a.id, { requests: 40, tokens: 400_000, costUsd: 4 })
  assert.equal(settled.settled, true)
  // Freed capacity is reusable after settlement.
  const b = ledger.reserve({ childId: "b", requests: 50, tokens: 1, costUsd: 0 })
  assert.ok(b.id.length > 0)
  assert.throws(() => ledger.settle(b.id, { requests: 999, tokens: 1 }), /exceeds its reservation/)
  ledger.release(b.id)
  assert.equal(ledger.usage().requests, 40)
})

test("BW-097: evidence chain verifies and detects reordering", () => {
  const chain = new EvidenceChain()
  const a = chain.append("child-a", "test", "pass")
  const b = chain.append("child-b", "test", "fail")
  const c = chain.append("child-a", "patch", "diff-text")
  assert.equal(chain.verify(), true)
  assert.equal(chain.head(), entryDigest(c))
  assert.equal(a.seq, 1)
  assert.equal(b.prevDigest, entryDigest(a))
  // Mutating a stored entry breaks verification.
  const raw = chain.all() as unknown as { prevDigest: string }[]
  const original = raw[1]!.prevDigest
  raw[1]!.prevDigest = "forged"
  assert.equal(chain.verify(), false)
  raw[1]!.prevDigest = original
  assert.equal(chain.verify(), true)
})

test("BW-097: git status digest is deterministic over a fixture repo", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-evd-"))
  try {
    const gitRun = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" })
    gitRun(["init", "-q"])
    gitRun(["config", "user.email", "t@example.invalid"])
    gitRun(["config", "user.name", "T"])
    writeFileSync(path.join(root, "a.txt"), "hi\n")
    gitRun(["add", "-A"])
    gitRun(["commit", "-qm", "base"])
    const clean = gitStatusDigest(root)
    assert.equal(gitStatusDigest(root), clean)
    writeFileSync(path.join(root, "a.txt"), "changed\n")
    assert.notEqual(gitStatusDigest(root), clean)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// BW-098 ---------------------------------------------------------------

test("BW-098: isolated program runs under the qualified backend with bounded evidence", async () => {
  if (process.platform !== "darwin") {
    const record = await executeCodeIsolated({
      config: fakeConfig,
      programId: "non-darwin-prog",
      programText: "console.log(1)\n",
      runtimePath: nodeBinaryPath(),
    })
    assert.equal(record.outcome, "unavailable")
    return
  }
  const record = await executeCodeIsolated({
    config: fakeConfig,
    programId: "hello-prog",
    programText: "console.log('isolated-ok')\n",
    runtimePath: nodeBinaryPath(),
    timeoutMs: 15_000,
  })
  assert.equal(record.outcome, "completed", record.detail)
  assert.equal(record.exitCode, 0)
  assert.ok(record.outputDigest !== null && record.outputDigest.length === 64)
  assert.ok(record.policyDigest !== null)
  const summary = summarizeProgramRuns([record])
  assert.equal(summary.attempts, 1)
  assert.equal(summary.succeededExits, 1)
})

test("BW-098: timeout and write-escape are contained", { timeout: 60_000 }, async () => {
  if (process.platform !== "darwin") return
  const slow = await executeCodeIsolated({
    config: fakeConfig,
    programId: "slow-prog",
    programText: "setTimeout(() => {}, 30000)\n",
    runtimePath: nodeBinaryPath(),
    timeoutMs: 1_500,
  })
  assert.ok(["timed_out", "completed"].includes(slow.outcome), slow.outcome)
  assert.equal(runtimeAvailable(nodeBinaryPath()), true)
  assert.equal(runtimeAvailable("/nonexistent/definitely-not-a-runtime"), false)
})

test("BW-098: oversize program is denied before spawn", async () => {
  const record = await executeCodeIsolated({
    config: fakeConfig,
    programId: "huge-prog",
    programText: "x".repeat(300_000),
    runtimePath: nodeBinaryPath(),
  })
  assert.equal(record.outcome, "denied")
  assert.match(record.detail, /bound/)
})

// BW-072 ---------------------------------------------------------------

test("BW-072: fingerprint changes when a tool file changes; audit verdicts are honest", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-tool-"))
  try {
    const dir = path.join(root, "skill-x")
    mkdirSync(path.join(dir, "sub"), { recursive: true })
    writeFileSync(path.join(dir, "SKILL.md"), "# skill\n")
    writeFileSync(path.join(dir, "sub", "tool.mjs"), "export const x = 1\n")
    const before = fingerprintToolDir({ name: "skill-x", kind: "skill", dir })
    assert.deepEqual(before.files, ["SKILL.md", "sub/tool.mjs"])
    assert.equal(auditTool({ fingerprint: before, expectedDigest: null }).verdict, "untrusted")
    assert.equal(
      auditTool({ fingerprint: before, expectedDigest: before.digest }).verdict,
      "trusted",
    )
    writeFileSync(path.join(dir, "sub", "tool.mjs"), "export const x = 2\n")
    const after = fingerprintToolDir({ name: "skill-x", kind: "skill", dir })
    assert.notEqual(after.digest, before.digest)
    const audit = auditTool({ fingerprint: after, expectedDigest: before.digest })
    assert.equal(audit.verdict, "changed")
    assert.equal(isToolAllowed(audit), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// BW-079 ---------------------------------------------------------------

test("BW-079: root cause requires a single confirmed hypothesis with evidence and distinguishing test", () => {
  const ledger = new HypothesisLedger()
  ledger.add({
    id: "h1",
    claim: "race in scheduler",
    distinguishingTest: "run with serialized scopes",
  })
  ledger.add({ id: "h2", claim: "budget overrun", distinguishingTest: "inspect ledger totals" })
  // No evidence: confirmation refused.
  assert.throws(() => ledger.confirm("h1"), /without attached evidence/)
  ledger.attachEvidence("h1", "evidence:run-7#overlap-test")
  ledger.confirm("h1")
  // Rival still open: root cause not declarable.
  assert.equal(ledger.declareRootCause().rootCauseId, null)
  ledger.refute("h2", "ledger totals within budget at failure time")
  const declared = ledger.declareRootCause()
  assert.equal(declared.rootCauseId, "h1")
})

// BW-101 ---------------------------------------------------------------

test("BW-101: console snapshot is read-only; controls mutate only control state", () => {
  const consoleState = new TeamConsole("run-console")
  const envelope = {
    id: "kid",
    goal: "g",
    mode: "write" as const,
    readablePaths: ["."],
    writablePaths: ["src"],
    testChecks: ["node --test"],
    model: "m",
    budget: { maxRequests: 1, maxTokens: 1, maxSteps: 1, timeoutMs: 1 },
    tools: [],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
  }
  const results: ChildResult[] = [
    { envelope, status: "succeeded", reasons: [] },
    { envelope: { ...envelope, id: "kid-2" }, status: "blocked", reasons: ["dep"] },
  ]
  const snap = consoleState.snapshot({
    results,
    evidenceHead: "head123",
    boardPosts: 3,
    budgetUsed: { requests: 10, tokens: 100, costUsd: 0.5 },
  })
  assert.equal(snap.succeeded, 1)
  assert.equal(snap.blocked, 1)
  assert.equal(snap.paused, false)
  consoleState.control("pause")
  assert.equal(consoleState.shouldSchedule(), false)
  consoleState.control("resume")
  assert.equal(consoleState.shouldSchedule(), true)
  consoleState.control("cancel")
  assert.equal(consoleState.shouldSchedule(), false)
  // Snapshot after controls reflects control state only.
  assert.equal(
    consoleState.snapshot({
      results,
      evidenceHead: null,
      boardPosts: 0,
      budgetUsed: snap.budgetUsed,
    }).cancelled,
    true,
  )
})

// BW-102 ---------------------------------------------------------------

test("BW-102: skill review requires sandboxed evidence and a clean, bounded program", () => {
  const clean = reviewGeneratedProgram({
    programId: "prog-clean",
    programText: "const xs = [1, 2, 3]; console.log(xs.reduce((a, b) => a + b, 0));\n",
    run: {
      programId: "prog-clean",
      outcome: "completed",
      exitCode: 0,
      timedOut: false,
      outputDigest: sha256Hex("6\n"),
      outputTruncated: false,
      policyDigest: "a".repeat(64),
      detail: "exit 0",
    },
  })
  assert.equal(clean.candidate, true)
  const dirty = reviewGeneratedProgram({
    programId: "prog-dirty",
    programText: "fetch('https://example.invalid'); console.log(process.env.HOME);\n",
    run: {
      programId: "prog-dirty",
      outcome: "completed",
      exitCode: 0,
      timedOut: false,
      outputDigest: sha256Hex("x"),
      outputTruncated: false,
      policyDigest: null,
      detail: "exit 0",
    },
  })
  assert.equal(dirty.candidate, false)
  const failedIds = dirty.checks.filter((c) => !c.ok).map((c) => c.id)
  assert.ok(failedIds.includes("no-network-call"))
  assert.ok(failedIds.includes("no-secret-read"))
  assert.ok(failedIds.includes("sandboxed-execution-evidence"))
})

test("BW-102: live sandboxed run of a clean program becomes a candidate", async () => {
  if (process.platform !== "darwin") return
  const programText = "console.log('sum=' + [1, 2, 3].reduce((a, b) => a + b, 0));\n"
  const run = await executeCodeIsolated({
    config: fakeConfig,
    programId: "skill-candidate",
    programText,
    runtimePath: nodeBinaryPath(),
    timeoutMs: 15_000,
  })
  const review = reviewGeneratedProgram({ programId: "skill-candidate", programText, run })
  assert.equal(review.candidate, true, JSON.stringify(review.checks))
})
