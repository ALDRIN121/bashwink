import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { runIndependentCheck } from "../../src/standalone/verifier.ts"
import { createStandaloneRecorder } from "../../src/standalone/security.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-audit-verifier-"))
  const evidenceDir = path.join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  const recorder = createStandaloneRecorder(evidenceDir, "run-1")
  recorder.recordTool(
    "after",
    { id: "c1", tool: "run_command", sessionID: "run-1" },
    { status: "completed" },
  )
  const evidenceFile = path.join(evidenceDir, "evidence.jsonl")
  return { root, evidenceFile, verifierDir: path.join(root, "reports") }
}

test("AUDIT-062: a valid log with NO protected baseline must not pass", () => {
  const f = fixture()
  try {
    const { report } = runIndependentCheck({
      evidenceFile: f.evidenceFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
    })
    assert.notEqual(report.verdict, "pass", "verifier passed without a baseline")
    assert.ok(report.findings.some((x) => x.includes("baseline")))
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("AUDIT-062: empty evidence must not pass even with a baseline", () => {
  const f = fixture()
  try {
    const baselineFile = path.join(f.root, "baseline.json")
    writeFileSync(baselineFile, "{}\n")
    const emptyEvidence = path.join(f.root, "empty-evidence", "evidence.jsonl")
    mkdirSync(path.dirname(emptyEvidence), { recursive: true })
    writeFileSync(emptyEvidence, "")
    const { report } = runIndependentCheck({
      evidenceFile: emptyEvidence,
      baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
    })
    assert.notEqual(report.verdict, "pass")
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("AUDIT-062: valid chain + baseline present positively controls to pass", () => {
  const f = fixture()
  try {
    const baselineFile = path.join(f.root, "baseline.json")
    writeFileSync(baselineFile, JSON.stringify({ protected: ["a.test.cjs"] }) + "\n")
    const { report } = runIndependentCheck({
      evidenceFile: f.evidenceFile,
      baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
    })
    assert.equal(report.verdict, "pass", JSON.stringify(report.findings))
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("AUDIT-062: report still hashes and protects author artifacts (positive control)", () => {
  const f = fixture()
  try {
    const baselineFile = path.join(f.root, "baseline.json")
    writeFileSync(baselineFile, "{}\n")
    const before = readFileSync(f.evidenceFile, "utf8")
    const { report } = runIndependentCheck({
      evidenceFile: f.evidenceFile,
      baselineFile,
      verifierDir: f.verifierDir,
      scope: "fixture",
    })
    assert.equal(report.independent, true)
    assert.equal(readFileSync(f.evidenceFile, "utf8"), before)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
