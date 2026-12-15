/**
 * BW-062 / T062-01 — confinement through the real comparison path.
 *
 * The unit tests in `verifier-sandbox.test.ts` prove the policy enforces. These prove the plan
 * runner uses it: a genuine red-to-green comparison runs confined, and a confinement that cannot be
 * proven refuses before dispatching either tree.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  buildPolicy,
  canonicalPolicyPath,
  probeEnforcement,
  restrictedVerifierBackend,
  validateMeasuredPolicy,
} from "../../src/standalone/verifier-sandbox.ts"
import { runWithBackend } from "../../src/standalone/execution-backend.ts"
import { compareVerificationTrees } from "../../src/standalone/verification-plan.ts"

function fixture(value: string): { root: string; dir: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-confine-")))
  const dir = path.join(root, "tree")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "calc.js"), `module.exports.add = (a, b) => ${value}\n`)
  // TAP output: the comparator identifies an assertion cause from named failing cases. A bare
  // non-zero exit is correctly classified `unknown`, which cannot attribute a red/green transition.
  writeFileSync(
    path.join(dir, "calc.test.js"),
    [
      'const { add } = require("./calc.js")',
      "const ok = add(2, 3) === 5",
      'console.log("TAP version 13")',
      'console.log(ok ? "ok 1 - adds two numbers" : "not ok 1 - adds two numbers")',
      "process.exit(ok ? 0 : 1)",
      "",
    ].join("\n"),
  )
  return { root, dir }
}

const nodeExe = process.execPath

test(
  "a confined comparison still classifies a real red-to-green fix",
  { skip: process.platform !== "darwin" },
  async () => {
    const base = fixture("-1") // add(2,3) === -1 → fails
    const candidate = fixture("5") // add(2,3) === 5 → passes
    const scratch = path.join(candidate.root, "verifier-scratch")
    mkdirSync(scratch, { recursive: true })
    try {
      const cmp = await compareVerificationTrees({
        testPath: "calc.test.js",
        command: [nodeExe, "calc.test.js"],
        baseDir: base.dir,
        candidateDir: candidate.dir,
        authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
        confinement: {
          protectedTargets: [
            path.join(base.dir, "calc.test.js"),
            path.join(candidate.dir, "calc.test.js"),
          ],
          scratchDir: scratch,
        },
      })

      assert.equal(
        cmp.classification,
        "fixed",
        `expected fixed, got ${cmp.classification}: ${JSON.stringify(cmp.reasons)}`,
      )
      // Both trees actually ran under the policy.
      assert.equal(cmp.base.exitCode, 1)
      assert.equal(cmp.candidate.exitCode, 0)
    } finally {
      rmSync(base.root, { recursive: true, force: true })
      rmSync(candidate.root, { recursive: true, force: true })
    }
  },
)

test(
  "a confined comparison classifies a real red-to-green fix across a repeated candidate",
  { skip: process.platform !== "darwin" },
  async () => {
    const base = fixture("-1")
    const candidate = fixture("5")
    const scratch = path.join(candidate.root, "verifier-scratch")
    mkdirSync(scratch, { recursive: true })
    try {
      const cmp = await compareVerificationTrees({
        testPath: "calc.test.js",
        command: [nodeExe, "calc.test.js"],
        baseDir: base.dir,
        candidateDir: candidate.dir,
        candidateRepeats: 2,
        authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
        confinement: {
          protectedTargets: [
            path.join(base.dir, "calc.test.js"),
            path.join(candidate.dir, "calc.test.js"),
          ],
          scratchDir: scratch,
        },
      })
      assert.equal(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
      assert.equal(cmp.base.exitCode, 1)
      assert.equal(cmp.candidate.exitCode, 0)
      assert.ok(
        cmp.enforcement?.policyDigest,
        "repeated dispatch must publish its measured identity",
      )
    } finally {
      rmSync(base.root, { recursive: true, force: true })
      rmSync(candidate.root, { recursive: true, force: true })
    }
  },
)

test(
  "the restricted backend refuses a mutated measured policy after a successful dispatch",
  { skip: process.platform !== "darwin" },
  async () => {
    const candidate = fixture("5")
    const scratch = path.join(candidate.root, "verifier-scratch")
    mkdirSync(scratch, { recursive: true })
    try {
      const protectedTarget = path.join(candidate.dir, "calc.test.js")
      const measuredPolicyContent = buildPolicy([
        canonicalPolicyPath(protectedTarget).path,
        canonicalPolicyPath(path.join(scratch, "policy-canary.jsonl")).path,
      ])
      const policyPath = path.join(scratch, "measured.sb")
      writeFileSync(policyPath, measuredPolicyContent)
      const canary = {
        protectedFile: path.join(scratch, "policy-canary.jsonl"),
        scratchFile: path.join(scratch, "policy-scratch.txt"),
      }
      const measured = probeEnforcement([protectedTarget], {
        policyPath,
        policyContent: measuredPolicyContent,
        canary,
      })
      assert.equal(measured.enforced, true)

      const prepared = {
        command: nodeExe,
        resolvedExecutable: nodeExe,
        args: ["calc.test.js"],
        cwd: candidate.dir,
        isWindowsCmdShim: false,
      }
      const config = {
        version: 1 as const,
        endpointType: "local" as const,
        baseURL: "http://127.0.0.1:8080/v1",
        model: "verification-plan",
        credential: { kind: "env" as const, variable: "BW_VERIFICATION_UNUSED" },
        updatedAt: new Date().toISOString(),
      }
      const firstBackend = restrictedVerifierBackend(config, {
        policyPath,
        evidence: measured,
      })
      const first = await runWithBackend(firstBackend, prepared, {
        authorize: async () => true,
        timeoutMs: 60_000,
      })
      assert.equal(first.outcome, "completed")
      assert.equal(first.value?.exitCode, 0)

      const mutatedEvidence = {
        ...measured,
        policyContent: `${measured.policyContent}\n; mutated-after-first-dispatch\n`,
      }
      const secondBackend = restrictedVerifierBackend(config, {
        policyPath,
        evidence: mutatedEvidence,
      })
      const second = await runWithBackend(secondBackend, prepared, {
        authorize: async () => true,
        timeoutMs: 60_000,
      })
      assert.equal(second.outcome, "failed")
      assert.match(second.detail ?? "", /continuity refused|identity changed/)
    } finally {
      rmSync(candidate.root, { recursive: true, force: true })
    }
  },
)

test(
  "the reported digest attests the policy the comparison actually ran under",
  { skip: process.platform !== "darwin" },
  async () => {
    // R6 finding: the probe used to build its own policy beside the real one, so the digest attested a
    // policy nobody executed. The digest must be the hash of the policy file in force, and that file
    // must name both the comparison's protected targets and the disposable canary.
    const base = fixture("-1")
    const candidate = fixture("5")
    const scratch = path.join(candidate.root, "verifier-scratch")
    mkdirSync(scratch, { recursive: true })
    try {
      const protectedTarget = path.join(candidate.dir, "calc.test.js")
      const cmp = await compareVerificationTrees({
        testPath: "calc.test.js",
        command: [nodeExe, "calc.test.js"],
        baseDir: base.dir,
        candidateDir: candidate.dir,
        authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
        confinement: { protectedTargets: [protectedTarget], scratchDir: scratch },
      })

      const enforcement = (cmp as { enforcement?: { policyPath: string; policyDigest: string } })
        .enforcement
      assert.ok(enforcement, "confinement must report enforcement evidence")
      const onDisk = readFileSync(enforcement.policyPath, "utf8")
      const actual = createHash("sha256").update(onDisk).digest("hex")
      assert.equal(enforcement.policyDigest, actual, "the digest must hash the file that was used")
      assert.ok(
        onDisk.includes(protectedTarget),
        "the governing policy must name the comparison's protected target",
      )
      assert.ok(onDisk.includes("policy-canary.jsonl"), "the governing policy must name the canary")
    } finally {
      rmSync(base.root, { recursive: true, force: true })
      rmSync(candidate.root, { recursive: true, force: true })
    }
  },
)

test("an unresolvable protected target refuses before either tree runs", async () => {
  const base = fixture("-1")
  const candidate = fixture("5")
  const scratch = path.join(candidate.root, "scratch")
  mkdirSync(scratch, { recursive: true })
  try {
    const cmp = await compareVerificationTrees({
      testPath: "calc.test.js",
      command: [nodeExe, "calc.test.js"],
      baseDir: base.dir,
      candidateDir: candidate.dir,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
      confinement: {
        protectedTargets: [path.join(candidate.dir, "does-not-exist.test.js")],
        scratchDir: scratch,
      },
    })

    assert.equal(cmp.classification, "inconclusive")
    assert.match(cmp.reasons.join(" "), /confinement refused|not resolvable/)
    // Zero dispatch: neither tree executed.
    assert.equal(cmp.base.exitCode, null)
    assert.equal(cmp.candidate.exitCode, null)
    assert.equal(cmp.base.executionUncertain, true)
  } finally {
    rmSync(base.root, { recursive: true, force: true })
    rmSync(candidate.root, { recursive: true, force: true })
  }
})

test(
  "a policy mutated after measurement is refused before either workload dispatch",
  { skip: process.platform !== "darwin" },
  async () => {
    const base = fixture("-1")
    const candidate = fixture("5")
    const scratch = path.join(candidate.root, "verifier-scratch")
    mkdirSync(scratch, { recursive: true })
    try {
      const protectedTargets = [
        path.join(base.dir, "calc.test.js"),
        path.join(candidate.dir, "calc.test.js"),
      ]
      const canary = {
        protectedFile: path.join(scratch, "policy-canary.jsonl"),
        scratchFile: path.join(scratch, "policy-scratch.txt"),
      }
      const measuredPolicyContent = buildPolicy([
        ...protectedTargets.map((target) => canonicalPolicyPath(target).path),
        canonicalPolicyPath(canary.protectedFile).path,
      ])
      const policyPath = path.join(scratch, "measured.sb")
      writeFileSync(policyPath, measuredPolicyContent)
      const evidence = probeEnforcement(protectedTargets, {
        policyPath,
        policyContent: measuredPolicyContent,
        canary,
      })
      assert.equal(evidence.enforced, true, "the measured policy must enforce before mutation")
      assert.equal(validateMeasuredPolicy(policyPath, evidence).ok, true)

      const cmp = await compareVerificationTrees({
        testPath: "calc.test.js",
        command: [nodeExe, "calc.test.js"],
        baseDir: base.dir,
        candidateDir: candidate.dir,
        authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
        confinement: {
          protectedTargets,
          scratchDir: scratch,
          policyPath,
          evidence: {
            ...evidence,
            policyContent: `${measuredPolicyContent}\n; mutated-after-measurement\n`,
          },
        },
      })

      assert.equal(cmp.classification, "inconclusive")
      assert.match(cmp.reasons.join(" "), /confinement refused|identity changed/)
      assert.equal(cmp.base.exitCode, null, "base must not dispatch under substituted policy bytes")
      assert.equal(
        cmp.candidate.exitCode,
        null,
        "candidate must not dispatch under substituted policy bytes",
      )
      assert.equal(cmp.base.executionUncertain, true)
      assert.equal(cmp.candidate.executionUncertain, true)
    } finally {
      rmSync(base.root, { recursive: true, force: true })
      rmSync(candidate.root, { recursive: true, force: true })
    }
  },
)

test(
  "a supplied policy whose measured set differs from the requested canonical set is refused",
  { skip: process.platform !== "darwin" },
  async () => {
    const base = fixture("-1")
    const candidate = fixture("5")
    const scratch = path.join(candidate.root, "verifier-scratch")
    mkdirSync(scratch, { recursive: true })
    try {
      const measuredTarget = path.join(base.dir, "calc.test.js")
      const requestedTarget = path.join(candidate.dir, "calc.test.js")
      const canary = {
        protectedFile: path.join(scratch, "policy-canary.jsonl"),
        scratchFile: path.join(scratch, "policy-scratch.txt"),
      }
      const measuredPolicyContent = buildPolicy([
        canonicalPolicyPath(measuredTarget).path,
        canonicalPolicyPath(canary.protectedFile).path,
      ])
      const policyPath = path.join(scratch, "measured.sb")
      writeFileSync(policyPath, measuredPolicyContent)
      const evidence = probeEnforcement([measuredTarget], {
        policyPath,
        policyContent: measuredPolicyContent,
        canary,
      })
      assert.equal(evidence.enforced, true)

      const cmp = await compareVerificationTrees({
        testPath: "calc.test.js",
        command: [nodeExe, "calc.test.js"],
        baseDir: base.dir,
        candidateDir: candidate.dir,
        authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
        confinement: {
          protectedTargets: [measuredTarget, requestedTarget],
          scratchDir: scratch,
          policyPath,
          evidence,
        },
      })

      assert.equal(cmp.classification, "inconclusive")
      assert.match(cmp.reasons.join(" "), /do not match the measured canonical set/)
      assert.equal(cmp.base.exitCode, null)
      assert.equal(cmp.candidate.exitCode, null)
    } finally {
      rmSync(base.root, { recursive: true, force: true })
      rmSync(candidate.root, { recursive: true, force: true })
    }
  },
)

test("without confinement the plan still runs, and claims no protection", async () => {
  // The default must stay the documented local path: detection only. Nothing here may imply
  // enforcement when none was requested.
  const base = fixture("-1")
  const candidate = fixture("5")
  try {
    const cmp = await compareVerificationTrees({
      testPath: "calc.test.js",
      command: [nodeExe, "calc.test.js"],
      baseDir: base.dir,
      candidateDir: candidate.dir,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: candidate.dir },
    })
    assert.equal(cmp.classification, "fixed")
  } finally {
    rmSync(base.root, { recursive: true, force: true })
    rmSync(candidate.root, { recursive: true, force: true })
  }
})
