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

test("a confined comparison still classifies a real red-to-green fix", async () => {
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
})

test("the reported digest attests the policy the comparison actually ran under", async () => {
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
})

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
