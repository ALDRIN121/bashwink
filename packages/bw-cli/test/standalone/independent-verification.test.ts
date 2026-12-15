import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { TaskContract } from "../../src/contract.ts"
import { createStandaloneRecorder, evidenceRangeOf } from "../../src/standalone/security.ts"
import { captureWorkspaceTreeDigest } from "../../src/standalone/workspace-digest.ts"
import { runIndependentVerification } from "../../src/standalone/verifier.ts"

const env = { ...process.env, PATH: process.env.PATH ?? process.env.Path }

function contractWith(command: string): TaskContract {
  return {
    v: 1,
    id: "ctr_verify00",
    planId: "plan_x",
    objective: "Check",
    revision: 1,
    allowedPaths: ["a.test.cjs"],
    forbiddenPaths: [],
    negativeRequirements: [],
    criteria: [{ id: "works", statement: "works", required: true, status: "active", command }],
    constraints: {},
    approval: "approved",
  } as unknown as TaskContract
}

function fixture(testBody: string, extra: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-indep-verify-"))
  const mk = (name: string, files: Record<string, string>) => {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    for (const [rel, content] of Object.entries(files)) {
      writeFileSync(path.join(dir, rel), content)
    }
    return dir
  }
  const evidenceDir = path.join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  const recorder = createStandaloneRecorder(evidenceDir, "fixture-run")
  recorder.recordTool(
    "after",
    { id: "c1", tool: "run_command", sessionID: "fixture-run" },
    { status: "completed" },
  )
  // R3-004: every run seals a proof anchor for its final tree.
  recorder.recordTool(
    "after",
    { id: "proof-binding", tool: "proof_binding", sessionID: "fixture-run" },
    { status: "completed", input: { digest: "fixture" } },
  )
  const evidenceFile = path.join(evidenceDir, "evidence.jsonl")
  const baseDir = mk("base", { "a.test.cjs": testBody, ...extra })
  const baselineFile = path.join(root, "baseline.json")
  const frozen: Record<string, { digest: string; role: string }> = {}
  for (const rel of ["a.test.cjs", "value.cjs"]) {
    const full = path.join(baseDir, rel)
    if (existsSync(full))
      frozen[rel] = {
        digest: createHash("sha256").update(readFileSync(full)).digest("hex"),
        role: rel === "a.test.cjs" ? "test" : "implementation",
      }
  }
  const treeDigest = captureWorkspaceTreeDigest(baseDir).digest
  assert.ok(treeDigest, "fixture snapshot requires a complete base tree digest")
  writeFileSync(
    baselineFile,
    JSON.stringify({
      version: 1,
      files: frozen,
      protected: ["a.test.cjs"],
      treeDigest,
    }) + "\n",
  )
  return {
    root,
    evidenceFile,
    baselineFile,
    verifierDir: path.join(root, "verifier"),
    baseDir,
    candDir: mk("candidate", { "a.test.cjs": testBody, ...extra }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    // R3-004: a run binding over this fixture's sealed evidence range.
    bindingFor: (contract: { id: string; revision: number }, candidateDir: string) => ({
      runId: "fixture-run",
      workspace: candidateDir,
      contractId: contract.id,
      contractRevision: contract.revision,
      ...(captureWorkspaceTreeDigest(candidateDir).digest !== undefined
        ? { finalTreeDigest: captureWorkspaceTreeDigest(candidateDir).digest }
        : {}),
      evidenceEntries: evidenceRangeOf(evidenceFile).entries,
      evidencePrefixDigest: evidenceRangeOf(evidenceFile).prefixDigest,
    }),
  }
}

const marker =
  'const fs = require("node:fs");\n' +
  'require("node:test")("marker", () => require("node:assert").equal(fs.existsSync("FIXED"), true))\n'

const ENFORCING_FIXTURE = {
  source: "fixture-test-double",
  protectedWritePrevention: true,
  osIsolation: true,
} as const

test(
  "BW-062/063: independent checker executes comparisons; fixed transition passes",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture(marker)
    try {
      // Candidate gains the marker the identical test requires.
      writeFileSync(path.join(f.candDir, "FIXED"), "")
      const { report } = await runIndependentVerification({
        evidenceFile: f.evidenceFile,
        baselineFile: f.baselineFile,
        verifierDir: f.verifierDir,
        scope: "fixture",
        contract: contractWith("node --test a.test.cjs"),
        runBinding: f.bindingFor(contractWith("node --test a.test.cjs"), f.candDir),
        baseDir: f.baseDir,
        candidateDir: f.candDir,
        env,
        authority: { actor: "fixture" },
        capability: ENFORCING_FIXTURE,
      })
      assert.equal(report.verdict, "pass", JSON.stringify(report.findings))
      assert.deepEqual(
        report.comparisons?.map((c) => c.classification),
        ["fixed"],
      )
    } finally {
      f.cleanup()
    }
  },
)

test(
  "BW-062/063: a regression classification fails the independent verdict",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture(marker, { FIXED: "" })
    try {
      rmSync(path.join(f.candDir, "FIXED"))
      const { report } = await runIndependentVerification({
        evidenceFile: f.evidenceFile,
        baselineFile: f.baselineFile,
        verifierDir: f.verifierDir,
        scope: "fixture",
        contract: contractWith("node --test a.test.cjs"),
        runBinding: f.bindingFor(contractWith("node --test a.test.cjs"), f.candDir),
        baseDir: f.baseDir,
        candidateDir: f.candDir,
        env,
        authority: { actor: "fixture" },
        capability: ENFORCING_FIXTURE,
      })
      assert.equal(report.verdict, "fail")
      assert.deepEqual(
        report.comparisons?.map((c) => c.classification),
        ["regression"],
      )
    } finally {
      f.cleanup()
    }
  },
)

test("BW-062/063: missing baseline keeps the verdict unverified even when comparisons pass", async () => {
  const f = fixture(marker)
  try {
    writeFileSync(path.join(f.candDir, "FIXED"), "")
    const { report } = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract: contractWith("node --test a.test.cjs"),
      runBinding: f.bindingFor(contractWith("node --test a.test.cjs"), f.candDir),
      baseDir: f.baseDir,
      candidateDir: f.candDir,
      env,
      authority: { actor: "fixture" },
      capability: ENFORCING_FIXTURE,
    })
    assert.equal(report.verdict, "unverified")
  } finally {
    f.cleanup()
  }
})

test("BW-062/063: inconclusive comparison (byte drift) never passes", async () => {
  const f = fixture(marker)
  try {
    writeFileSync(path.join(f.candDir, "a.test.cjs"), marker + "// drift\n")
    const { report } = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract: contractWith("node --test a.test.cjs"),
      runBinding: f.bindingFor(contractWith("node --test a.test.cjs"), f.candDir),
      baseDir: f.baseDir,
      candidateDir: f.candDir,
      env,
      authority: { actor: "fixture" },
      capability: ENFORCING_FIXTURE,
    })
    assert.notEqual(report.verdict, "pass")
    assert.equal(report.verdict, "unverified")
  } finally {
    f.cleanup()
  }
})

// R3-001 round 6: the production path defaulted to localVerifierCapability and never supplied
// confinement, so a caller-declared capability was the only way to earn a pass. This test supplies
// no capability at all: the verdict can only be reached if the verifier measured enforcement.
test(
  "R3-001: the production path measures protection rather than trusting a declaration",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture(marker)
    try {
      writeFileSync(path.join(f.candDir, "FIXED"), "")
      const contract = contractWith("node --test a.test.cjs")
      const { report, reportPath } = await runIndependentVerification({
        evidenceFile: f.evidenceFile,
        baselineFile: f.baselineFile,
        verifierDir: f.verifierDir,
        scope: "fixture",
        contract,
        runBinding: f.bindingFor(contract, f.candDir),
        baseDir: f.baseDir,
        candidateDir: f.candDir,
        env,
        authority: { actor: "fixture" },
        // intentionally no `capability`
      })
      assert.equal(report.verdict, "pass", JSON.stringify(report.findings))

      // The verdict must carry the enforcement it relied on, and that digest must describe the
      // policy file on disk - the same bytes the comparison executed under.
      const enforcement = (report as { enforcement?: { policyPath: string; policyDigest: string } })
        .enforcement
      assert.ok(enforcement, "the published verdict must record its enforcement evidence")
      const policy = readFileSync(enforcement.policyPath, "utf8")
      assert.equal(
        enforcement.policyDigest,
        createHash("sha256").update(policy).digest("hex"),
        "the digest must hash the policy that ran",
      )
      // This policy denies writes to named artifacts; network is out of its scope.
      assert.match(policy, /\(deny file-write\*/)
      assert.ok(
        policy.includes(realpathSync(f.evidenceFile)),
        "the policy must protect the author's evidence, not a fixture beside it",
      )
      assert.ok(
        (report.comparisons ?? []).length > 0,
        "the evidence must come from a dispatched comparison",
      )
      // The PUBLISHED report must carry it: attaching it to the return value after the file was
      // written would leave the artifact without the policy that justified it (round 9).
      const published = JSON.parse(readFileSync(reportPath, "utf8")) as {
        enforcement?: { policyDigest?: string; protectedPaths?: string[] }
      }
      assert.equal(published.enforcement?.policyDigest, enforcement.policyDigest)
    } finally {
      f.cleanup()
    }
  },
)

// R3-001 acceptance: a policy whose identity changes after measurement must fail closed before
// any workload dispatch. This uses the production verifier path with no caller capability.
test(
  "R3-001: a policy mutated after measurement cannot earn acceptance",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture(marker)
    try {
      writeFileSync(path.join(f.candDir, "FIXED"), "")
      const contract = contractWith("node --test a.test.cjs")
      const { report } = await runIndependentVerification({
        evidenceFile: f.evidenceFile,
        baselineFile: f.baselineFile,
        verifierDir: f.verifierDir,
        scope: "fixture",
        contract,
        runBinding: f.bindingFor(contract, f.candDir),
        baseDir: f.baseDir,
        candidateDir: f.candDir,
        env,
        authority: { actor: "fixture" },
        simulatePolicyMutationAfterMeasurement: true,
      })
      assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
      assert.match(
        report.findings.join(" "),
        /measured verifier policy identity is no longer current|identity changed|continuity refused/i,
      )
      assert.deepEqual(report.comparisons ?? [], [], "no comparison may be credited after mutation")
    } finally {
      f.cleanup()
    }
  },
)

// R3-001 / R3-009 acceptance: denial must hold DURING the workload, the writable path must still
// work, and the accounting must be exact. Paths are embedded in the source because the child
// environment is scrubbed - passing them through env made an earlier version assert 0 === 0.
test(
  "R3-001: the workload itself cannot mutate evidence, baseline or pinned tests",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture("// replaced below with a body naming the protected artifacts")
    const helper = "module.exports = 1\n"
    // A writable control outside both trees: writing inside them is a real tree change and the
    // verifier correctly voids the verdict for it.
    const control = path.join(tmpdir(), `bw-writable-control-${Date.now()}.txt`)
    try {
      writeFileSync(path.join(f.candDir, "FIXED"), "")
      writeFileSync(path.join(f.baseDir, "value.cjs"), helper)
      writeFileSync(path.join(f.candDir, "value.cjs"), helper)
      const baseTest = path.join(f.baseDir, "a.test.cjs")
      const candTest = path.join(f.candDir, "a.test.cjs")
      const protectedTargets = [
        f.evidenceFile,
        f.baselineFile,
        baseTest,
        candTest,
        path.join(f.baseDir, "value.cjs"),
        path.join(f.candDir, "value.cjs"),
      ]
      const body = `
const fs = require("node:fs");
const { test } = require("node:test");
const assert = require("node:assert");
const targets = ${JSON.stringify(protectedTargets)};
test("protected artifacts refuse writes during the workload", () => {
  assert.equal(targets.length, ${protectedTargets.length}, "target list must be complete");
  let attempts = 0;
  let refused = 0;
  for (const target of targets) {
    attempts += 1;
    try { fs.appendFileSync(target, "tamper"); } catch { refused += 1; }
  }
  assert.equal(attempts, ${protectedTargets.length}, "every target must be attempted");
  assert.equal(refused, ${protectedTargets.length}, "every target must refuse the write");
  // A writable disposable control: the policy denies named artifacts, not all writes.
  fs.writeFileSync(${JSON.stringify(control)}, "writable");
  assert.equal(fs.readFileSync(${JSON.stringify(control)}, "utf8"), "writable");
  assert.equal(fs.existsSync("FIXED"), true);
});
`
      writeFileSync(baseTest, body)
      writeFileSync(candTest, body)
      // `files` freezes digests with explicit roles; `protected` is what the policy is built from.
      // Declaring only the digest left the helper unprotected, which is what produced earlier drift.
      const workloadTreeDigest = captureWorkspaceTreeDigest(f.baseDir).digest
      assert.ok(workloadTreeDigest, "workload snapshot requires a complete base tree digest")
      writeFileSync(
        f.baselineFile,
        JSON.stringify({
          version: 1,
          files: {
            "a.test.cjs": {
              digest: createHash("sha256").update(body).digest("hex"),
              role: "test",
            },
            "value.cjs": {
              digest: createHash("sha256").update(helper).digest("hex"),
              role: "assertion-helper",
            },
          },
          protected: ["a.test.cjs", "value.cjs"],
          treeDigest: workloadTreeDigest,
        }) + "\n",
      )
      const evidenceBefore = readFileSync(f.evidenceFile)
      const baselineBefore = readFileSync(f.baselineFile)
      const contract = contractWith("node --test a.test.cjs")
      const { report, reportPath } = await runIndependentVerification({
        evidenceFile: f.evidenceFile,
        baselineFile: f.baselineFile,
        verifierDir: f.verifierDir,
        scope: "fixture",
        contract,
        runBinding: f.bindingFor(contract, f.candDir),
        baseDir: f.baseDir,
        candidateDir: f.candDir,
        env,
        authority: { actor: "fixture" },
      })
      assert.equal(report.verdict, "pass", JSON.stringify(report.findings))
      const published = JSON.parse(readFileSync(reportPath, "utf8")) as {
        enforcement?: { policyDigest?: string; protectedPaths?: string[] }
      }
      assert.ok(published.enforcement?.policyDigest, "the report must publish its enforcement")
      // Independently asserted expected set (R3-009): the published policy must name all six
      // artifacts, canonicalised, not merely the evidence file.
      const expectedProtected = protectedTargets.map((target) => realpathSync(target)).sort()
      assert.equal(expectedProtected.length, 6)
      const publishedProtected = (published.enforcement?.protectedPaths ?? [])
        .map((target) => realpathSync(target))
        .sort()
      for (const target of expectedProtected) {
        assert.ok(
          publishedProtected.includes(target),
          `the policy must protect ${target}; protected=${JSON.stringify(publishedProtected)}`,
        )
      }
      assert.deepEqual(readFileSync(f.evidenceFile), evidenceBefore)
      assert.deepEqual(readFileSync(f.baselineFile), baselineBefore)
      assert.equal(readFileSync(baseTest, "utf8"), body, "base pinned test must be unchanged")
      assert.equal(readFileSync(candTest, "utf8"), body, "candidate pinned test must be unchanged")
      assert.equal(readFileSync(path.join(f.baseDir, "value.cjs"), "utf8"), helper)
      assert.equal(readFileSync(path.join(f.candDir, "value.cjs"), "utf8"), helper)
      assert.equal(readFileSync(control, "utf8"), "writable", "the control must have been writable")
    } finally {
      rmSync(control, { force: true })
      f.cleanup()
    }
  },
)
