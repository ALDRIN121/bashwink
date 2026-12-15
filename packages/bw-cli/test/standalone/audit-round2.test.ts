import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { captureWorkspaceTreeDigest } from "../../src/standalone/workspace-digest.ts"
import { createStandaloneRecorder, evidenceRangeOf } from "../../src/standalone/security.ts"
import {
  addMemory,
  emptyMemoryStore,
  parseMemoryStore,
  setMemoryTrust,
  type MemoryProvenance,
} from "../../src/standalone/memory.ts"
import {
  applyDecision,
  emptyQueue,
  enqueue,
  type ReviewContext,
} from "../../src/standalone/memory-review.ts"
import {
  localVerifierCapability,
  runIndependentVerification,
} from "../../src/standalone/verifier.ts"

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function provenance(): MemoryProvenance {
  return {
    branch: "main",
    commit: null,
    capturedAt: "2026-12-14T00:00:00.000Z",
    sourceFiles: ["alpha.ts"],
    hashes: { "alpha.ts": sha("alpha") },
  }
}

function candidate(overrides: Partial<{ subject: string; content: string }> = {}) {
  return {
    kind: "gotcha" as const,
    subject: overrides.subject ?? "csv-parser",
    content: overrides.content ?? "csv parser splits quoted newlines",
    sources: [{ kind: "file" as const, ref: "alpha.ts" }],
    proposedAt: "2026-12-14T00:00:00.000Z",
  }
}

test("R3-005: an omitted runtime projectKey cannot authorize an unstamped candidate", () => {
  const queue = enqueue(emptyQueue(), [candidate()], "2026-12-14T00:00:00.000Z")
  const id = queue.candidates[0]!.id
  // A caller without a project identity (type-level required, runtime absent).
  const context = {
    scope: "repo:a",
    provenance: provenance(),
    approvedBy: "qa",
    evidence: ["evidence:1"],
  } as unknown as ReviewContext
  const outcome = applyDecision(queue, emptyMemoryStore(), { id, action: "accept" }, context)
  assert.equal(outcome.record, undefined)
  assert.match(outcome.reason ?? "", /no project identity/)
  assert.equal(outcome.queue.candidates.length, 1, "queue must not mutate on refusal")
  assert.equal(outcome.store.memories.length, 0, "store must not mutate on refusal")
})

test("R3-005: a mismatched scope cannot redirect a candidate into another project", () => {
  const queue = enqueue(emptyQueue(), [candidate()], "2026-12-14T00:00:00.000Z", {
    projectKey: "repo:a",
    workspace: "/work/a",
  })
  const id = queue.candidates[0]!.id
  const outcome = applyDecision(
    queue,
    emptyMemoryStore(),
    { id, action: "accept" },
    {
      // The reviewer acts for project A but supplies project B's scope.
      scope: "repo:b",
      provenance: provenance(),
      approvedBy: "qa",
      evidence: ["evidence:1"],
      projectKey: "repo:a",
    },
  )
  assert.ok(outcome.record !== undefined, outcome.reason ?? "acceptance was refused")
  assert.equal(outcome.record!.scope, "repo:a", "the record belongs to the candidate's origin")
})

test("R3-006: expiry survives creation and a persisted reload", () => {
  const added = addMemory(emptyMemoryStore(), {
    kind: "architecture",
    scope: "repo:a",
    subject: "node-version",
    content: "Node 22.13+",
    provenance: provenance(),
    expiresAt: "2027-01-01T00:00:00+05:30",
  })
  assert.equal(added.record.expiresAt, "2026-12-31T18:30:00.000Z")
  const parsed = parseMemoryStore(JSON.parse(JSON.stringify(added.store)))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.store.memories[0]!.expiresAt, "2026-12-31T18:30:00.000Z")
})

test("R3-006: conflicting revisions are independently traceable and trust is scoped", () => {
  const first = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope: "repo:a",
    subject: "test-runner",
    content: "use node --test",
    provenance: provenance(),
  })
  const second = addMemory(first.store, {
    kind: "convention",
    scope: "repo:a",
    subject: "test-runner",
    content: "use bun test",
    provenance: provenance(),
  })
  assert.notEqual(second.record.id, first.record.id, "conflicting revisions need distinct ids")
  assert.equal(second.record.revision, 2)
  assert.equal(second.conflict, true)
  const trusted = setMemoryTrust(second.store, second.record.id, "reviewed")
  const firstAfter = trusted.memories.find((m) => m.id === first.record.id)!
  const secondAfter = trusted.memories.find((m) => m.id === second.record.id)!
  assert.equal(firstAfter.trust, "unverified", "trusting one revision must not trust the other")
  assert.equal(secondAfter.trust, "reviewed")
})

/** Small verifier fixture: approved contract + frozen baseline + one recorded run. */
function verifierFixture(options: {
  readonly protectHelper: boolean
  readonly helperChanges: boolean
  readonly otherRun: boolean
  readonly capability?: { source: string; protectedWriteProtection: boolean }
}) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-round2-"))
  const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
  const body =
    'const test=require("node:test"),x=require("./value.cjs"),e=require("./expected.cjs");\n' +
    'test("required example",()=>require("node:assert/strict").equal(x,e))\n'
  const mk = (name: string, value: number, expected: number): string => {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "a.test.cjs"), body)
    writeFileSync(path.join(dir, "value.cjs"), `module.exports=${value}\n`)
    writeFileSync(path.join(dir, "expected.cjs"), `module.exports=${expected}\n`)
    return dir
  }
  const baseDir = mk("base", 0, 1)
  const candidateDir = mk("candidate", 1, options.helperChanges ? 1 : 1)
  if (options.helperChanges) {
    // Legitimate implementation fix (value 0 -> 1) plus a changed oracle.
    writeFileSync(path.join(candidateDir, "value.cjs"), "module.exports=1\n")
    writeFileSync(path.join(candidateDir, "expected.cjs"), "module.exports=0\n")
  }
  const frozen = {
    version: 1,
    files: {
      "a.test.cjs": { digest: sha(body), role: "test" },
      "expected.cjs": {
        digest: sha(readFileSync(path.join(baseDir, "expected.cjs"), "utf8")),
        role: "assertion-helper",
      },
      "value.cjs": {
        digest: sha(readFileSync(path.join(baseDir, "value.cjs"), "utf8")),
        role: "implementation",
      },
    },
    protected: ["a.test.cjs", "expected.cjs"],
    treeDigest: captureWorkspaceTreeDigest(baseDir).digest,
  }
  const baselineFile = path.join(root, "baseline.json")
  writeFileSync(baselineFile, JSON.stringify(frozen))
  const evidenceDir = path.join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  const rec = createStandaloneRecorder(evidenceDir, "run-1")
  const sessionID = options.otherRun ? "someone-else" : "run-1"
  rec.recordTool("after", { id: "t1", tool: "read_file", sessionID }, { status: "completed" })
  if (!options.otherRun) {
    rec.recordTool(
      "after",
      { id: "proof-binding", tool: "proof_binding", sessionID },
      { status: "completed", input: { digest: "d" } },
    )
  }
  createStandaloneContract(dirs.data, candidateDir, {
    objective: "Verify",
    allowedPaths: ["a.test.cjs", "value.cjs", "expected.cjs"],
    criteria: [{ id: "example", statement: "passes", command: "node --test a.test.cjs" }],
  })
  const contract = approveActiveContract(dirs.data, candidateDir, "fixture")
  const range = evidenceRangeOf(path.join(evidenceDir, "evidence.jsonl"))
  const finalTreeDigest = captureWorkspaceTreeDigest(candidateDir).digest
  return {
    root,
    dirs,
    baseDir,
    candidateDir,
    baselineFile,
    evidenceDir,
    contract,
    range,
    finalTreeDigest,
  }
}

test(
  "R3-002: an explicitly protected helper stays protected even inside allowedPaths",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = verifierFixture({ protectHelper: true, helperChanges: true, otherRun: false })
    try {
      const { report } = await runIndependentVerification({
        evidenceFile: path.join(f.evidenceDir, "evidence.jsonl"),
        baselineFile: f.baselineFile,
        verifierDir: path.join(f.root, "verifier"),
        scope: "fixture",
        contract: f.contract,
        runBinding: {
          runId: "run-1",
          workspace: f.candidateDir,
          contractId: f.contract.id,
          contractRevision: f.contract.revision,
          ...(f.finalTreeDigest === undefined ? {} : { finalTreeDigest: f.finalTreeDigest }),
          evidenceEntries: f.range.entries,
          evidencePrefixDigest: f.range.prefixDigest,
        },
        baseDir: f.baseDir,
        candidateDir: f.candidateDir,
        env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
        paths: f.dirs,
        authority: { actor: "fixture" },
        // A stub capability models the downstream logic; real enforcement is
        // gated separately (see the R3-001 tests below).
        capability: { source: "fixture", protectedWritePrevention: true, osIsolation: true },
      })
      assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
      assert.equal(report.comparisons?.[0]?.classification, "inconclusive")
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)

test("R3-004: a sealed prefix holding only another run's entries cannot pass", async () => {
  const f = verifierFixture({ protectHelper: false, helperChanges: false, otherRun: true })
  try {
    const { report } = await runIndependentVerification({
      evidenceFile: path.join(f.evidenceDir, "evidence.jsonl"),
      baselineFile: f.baselineFile,
      verifierDir: path.join(f.root, "verifier"),
      scope: "fixture",
      contract: f.contract,
      runBinding: {
        runId: "run-1",
        workspace: f.candidateDir,
        contractId: f.contract.id,
        contractRevision: f.contract.revision,
        ...(f.finalTreeDigest === undefined ? {} : { finalTreeDigest: f.finalTreeDigest }),
        evidenceEntries: f.range.entries,
        evidencePrefixDigest: f.range.prefixDigest,
      },
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: f.dirs,
      authority: { actor: "fixture" },
      capability: { source: "fixture", protectedWritePrevention: true, osIsolation: true },
    })
    assert.equal(report.verdict, "unverified")
    assert.match(report.findings.join(" "), /no entry attributable to run 'run-1'/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R3-001: acceptance is refused with zero dispatch on a non-enforcing backend", async () => {
  const f = verifierFixture({ protectHelper: false, helperChanges: false, otherRun: false })
  try {
    const { report } = await runIndependentVerification({
      evidenceFile: path.join(f.evidenceDir, "evidence.jsonl"),
      baselineFile: f.baselineFile,
      verifierDir: path.join(f.root, "verifier"),
      scope: "fixture",
      contract: f.contract,
      runBinding: {
        runId: "run-1",
        workspace: f.candidateDir,
        contractId: f.contract.id,
        contractRevision: f.contract.revision,
        ...(f.finalTreeDigest === undefined ? {} : { finalTreeDigest: f.finalTreeDigest }),
        evidenceEntries: f.range.entries,
        evidencePrefixDigest: f.range.prefixDigest,
      },
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: f.dirs,
      authority: { actor: "fixture" },
      // The default now MEASURES isolation and succeeds on a capable host. This test is about the
      // refusal path itself, so it names an incapable backend instead of relying on the old default.
      capability: localVerifierCapability(),
      // The host here can enforce isolation, so the refusal path is reached by simulating a host
      // that cannot. This seam can only make the verifier refuse; it never enables execution.
      simulateUnenforceableHost: true,
    })
    assert.equal(report.verdict, "unverified")
    assert.deepEqual(report.comparisons, [], "acceptance refusal must dispatch zero comparisons")
    assert.match(report.findings.join(" "), /cannot enforce protection/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R3-001: a diagnostic run compares but can never claim acceptance", async () => {
  const f = verifierFixture({ protectHelper: false, helperChanges: false, otherRun: false })
  try {
    const { report } = await runIndependentVerification({
      evidenceFile: path.join(f.evidenceDir, "evidence.jsonl"),
      baselineFile: f.baselineFile,
      verifierDir: path.join(f.root, "verifier"),
      scope: "fixture",
      contract: f.contract,
      runBinding: {
        runId: "run-1",
        workspace: f.candidateDir,
        contractId: f.contract.id,
        contractRevision: f.contract.revision,
        ...(f.finalTreeDigest === undefined ? {} : { finalTreeDigest: f.finalTreeDigest }),
        evidenceEntries: f.range.entries,
        evidencePrefixDigest: f.range.prefixDigest,
      },
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: f.dirs,
      authority: { actor: "fixture" },
      mode: "diagnostic",
    })
    assert.equal(report.verdict, "unverified")
    assert.equal(report.comparisons?.[0]?.classification, "fixed")
    assert.match(report.findings.join(" "), /diagnostic comparison only/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
