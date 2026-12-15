import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import {
  createStandaloneRecorder,
  evidenceRangeOf,
  isWorkspaceTrusted,
} from "../../src/standalone/security.ts"
import { captureWorkspaceTreeDigest } from "../../src/standalone/workspace-digest.ts"
import { compareVerificationTrees } from "../../src/standalone/verification-plan.ts"
import { runIndependentVerification } from "../../src/standalone/verifier.ts"
import type { TaskContract } from "../../src/contract.ts"

const BODY =
  'const test=require("node:test"),x=require("./value.cjs");\n' +
  'test("required example",{skip:x==="skip"},()=>require("node:assert/strict").equal(x,1))\n' +
  'test("unrelated example",()=>{})\n'

/** R3-001: see audit-round2.test.ts for the real local-backend refusal. */
const ENFORCING_FIXTURE = {
  source: "fixture-test-double",
  protectedWritePrevention: true,
  osIsolation: true,
} as const

function fixture(valueBase: unknown, valueCandidate: unknown, command = "node --test a.test.cjs") {
  const root = mkdtempSync(path.join(tmpdir(), "bw-recheck2-"))
  const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
  const mk = (name: string, value: unknown) => {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "a.test.cjs"), BODY)
    writeFileSync(path.join(dir, "value.cjs"), `module.exports=${JSON.stringify(value)}\n`)
    return dir
  }
  const baseDir = mk("base", valueBase)
  const candidateDir = mk("candidate", valueCandidate)
  const evidenceDir = path.join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  const recorder = createStandaloneRecorder(evidenceDir, "run-1")
  recorder.recordTool(
    "after",
    { id: "r", tool: "read_file", sessionID: "run-1" },
    { status: "completed" },
  )
  const baselineFile = path.join(root, "baseline.json")
  const frozen: Record<string, string> = {}
  for (const rel of ["a.test.cjs", "value.cjs"]) {
    const full = path.join(baseDir, rel)
    if (existsSync(full))
      frozen[rel] = createHash("sha256").update(readFileSync(full)).digest("hex")
  }
  writeFileSync(baselineFile, JSON.stringify({ files: frozen }) + "\n")
  const env = { ...process.env, PATH: process.env.PATH ?? process.env.Path }
  const contractFor = (approve: boolean): TaskContract => {
    createStandaloneContract(dirs.data, candidateDir, {
      objective: "Verify example",
      allowedPaths: ["a.test.cjs", "value.cjs"],
      criteria: [{ id: "example", statement: "Required example passes", command }],
    })
    return (approve
      ? approveActiveContract(dirs.data, candidateDir, "fixture")
      : undefined) as unknown as TaskContract
  }
  return {
    root,
    dirs,
    baseDir,
    candidateDir,
    evidenceFile: path.join(evidenceDir, "evidence.jsonl"),
    baselineFile,
    verifierDir: path.join(root, "verifier"),
    env,
    contractFor,
    // R3-004 (round-1): acceptance requires a valid run binding. The
    // binding is sealed over this fixture's evidence range and the
    // candidate's CURRENT tree digest (computed per call).
    bindingFor: (contract: { id: string; revision: number }) => ({
      runId: "run-1",
      workspace: candidateDir,
      contractId: contract.id,
      contractRevision: contract.revision,
      ...(captureWorkspaceTreeDigest(candidateDir).digest !== undefined
        ? { finalTreeDigest: captureWorkspaceTreeDigest(candidateDir).digest }
        : {}),
      evidenceEntries: evidenceRangeOf(path.join(evidenceDir, "evidence.jsonl")).entries,
      evidencePrefixDigest: evidenceRangeOf(path.join(evidenceDir, "evidence.jsonl")).prefixDigest,
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("RECHECK2: verification grants NO persistent trust to either tree", async () => {
  const f = fixture(0, 1)
  try {
    createStandaloneContract(f.dirs.data, f.candidateDir, {
      objective: "Verify example",
      allowedPaths: ["a.test.cjs", "value.cjs"],
      criteria: [{ id: "example", statement: "x", command: "node --test a.test.cjs" }],
    })
    const contract = approveActiveContract(f.dirs.data, f.candidateDir, "fixture")
    assert.equal(isWorkspaceTrusted(f.dirs.config, f.baseDir), false)
    assert.equal(isWorkspaceTrusted(f.dirs.config, f.candidateDir), false)
    const { report } = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract,
      runBinding: f.bindingFor(contract),
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
    })
    void report
    assert.equal(isWorkspaceTrusted(f.dirs.config, f.baseDir), false, "base tree gained trust")
    assert.equal(
      isWorkspaceTrusted(f.dirs.config, f.candidateDir),
      false,
      "candidate tree gained trust",
    )
  } finally {
    f.cleanup()
  }
})

test("RECHECK2: empty comparison set never passes (unmapped command)", async () => {
  const f = fixture(0, 0, "node --test")
  try {
    const contract = f.contractFor(true)
    const { report } = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract,
      runBinding: f.bindingFor(contract),
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
    })
    assert.equal(
      report.verdict,
      "unverified",
      `empty comparisons passed: ${JSON.stringify(report.comparisons)}`,
    )
  } finally {
    f.cleanup()
  }
})

test("RECHECK2: skipped required case never classifies fixed", async () => {
  const f = fixture(0, "skip")
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: ["node", "--test", "a.test.cjs"],
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture", baseDir: f.baseDir, candidateDir: f.candidateDir },
    })
    assert.notEqual(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
    assert.ok(!cmp.candidate.passingCases.some((c) => c.endsWith(":required example")))
  } finally {
    f.cleanup()
  }
})

test("RECHECK2: still-failing required test is not an accepted pass", async () => {
  const f = fixture(0, 0)
  try {
    const contract = f.contractFor(true)
    const { report } = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract,
      runBinding: f.bindingFor(contract),
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
    })
    assert.notEqual(
      report.verdict,
      "pass",
      "still-failing required criterion reported pass (preexisting mislabeled as acceptance)",
    )
  } finally {
    f.cleanup()
  }
})

test("RECHECK2: required criterion without comparison accounting never passes", async () => {
  const f = fixture(0, 1)
  try {
    createStandaloneContract(f.dirs.data, f.candidateDir, {
      objective: "Verify example",
      allowedPaths: ["a.test.cjs", "value.cjs"],
      criteria: [
        { id: "example", statement: "Required example passes", command: "node --test a.test.cjs" },
        { id: "unmapped", statement: "No command bound", command: "node --test" },
      ],
    })
    const contract = approveActiveContract(f.dirs.data, f.candidateDir, "fixture")
    const { report } = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract,
      runBinding: f.bindingFor(contract),
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
    })
    assert.equal(report.verdict, "unverified")
    assert.ok(!existsSync(path.join(f.root, "should-not-exist.json")))
    void readFileSync
  } finally {
    f.cleanup()
  }
})

test("RECHECK3: duplicate test title cannot recover the skipped target case", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-dup-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const body =
      'const test=require("node:test"),x=require("./value.cjs");\n' +
      'test("required example",{skip:x==="skip"},()=>require("node:assert/strict").equal(x,1))\n' +
      'test("required example",()=>{})\n'
    const mk = (name: string, value: unknown) => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "a.test.cjs"), body)
      writeFileSync(path.join(dir, "value.cjs"), `module.exports=${JSON.stringify(value)}\n`)
      return dir
    }
    const baseDir = mk("base", 0)
    const candidateDir = mk("candidate", "skip")
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: ["node", "--test", "a.test.cjs"],
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.notEqual(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("RECHECK3: changing the first of two pinned test files invalidates comparison", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-multi-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const aBody = (expected: number) =>
      'const test=require("node:test"),x=require("./value.cjs");\n' +
      `test("required example",()=>require("node:assert/strict").equal(x,${expected}))\n`
    const mk = (name: string, expected: number) => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "a.test.cjs"), aBody(expected))
      writeFileSync(path.join(dir, "b.test.cjs"), 'require("node:test")("another test",()=>{})\n')
      writeFileSync(path.join(dir, "value.cjs"), "module.exports=0\n")
      return dir
    }
    const baseDir = mk("base", 1)
    const candidateDir = mk("candidate", 0) // weakened first file; second unchanged
    const cmp = await compareVerificationTrees({
      testPath: "b.test.cjs",
      testPaths: ["a.test.cjs", "b.test.cjs"],
      command: ["node", "--test", "a.test.cjs", "b.test.cjs"],
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.notEqual(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
    assert.equal(cmp.classification, "inconclusive")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("RECHECK3: absent and unfrozen baselines block dispatch (preflight)", async () => {
  const f = fixture(0, 1)
  try {
    const contract = f.contractFor(true)
    const missing = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: path.join(f.root, "does-not-exist.json"),
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract,
      runBinding: f.bindingFor(contract),
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture" },
      capability: ENFORCING_FIXTURE,
    })
    assert.equal(missing.report.verdict, "unverified")
    assert.ok(
      !(missing.report.comparisons ?? []).some((c) => c.classification === "fixed"),
      "absent baseline still dispatched comparisons",
    )
    writeFileSync(f.baselineFile, "{}\n")
    const unfrozen = await runIndependentVerification({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
      contract,
      runBinding: f.bindingFor(contract),
      baseDir: f.baseDir,
      candidateDir: f.candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture" },
      capability: ENFORCING_FIXTURE,
    })
    assert.equal(unfrozen.report.verdict, "unverified")
    assert.ok(
      unfrozen.report.findings.some((x) => /does not freeze/.test(x)),
      JSON.stringify(unfrozen.report.findings),
    )
  } finally {
    f.cleanup()
  }
})
