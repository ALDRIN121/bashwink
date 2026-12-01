import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  ProtectedArtifactError,
  assertWritableReport,
  readAuthorArtifact,
  runIndependentCheck,
} from "../../src/standalone/verifier.ts"

const NOW = "2026-11-29T00:00:00.000Z"

function sha(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-verifier-"))
  const evidenceDir = path.join(root, "data", "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  const evidenceFile = path.join(evidenceDir, "evidence.jsonl")
  // A tampered chain: the second entry does not link to the first.
  writeFileSync(
    evidenceFile,
    [
      JSON.stringify({ seq: 1, prev: "0".repeat(64), hash: "a".repeat(64), payload: {} }),
      JSON.stringify({ seq: 2, prev: "b".repeat(64), hash: "c".repeat(64), payload: {} }),
    ].join("\n") + "\n",
    "utf8",
  )
  const baselineFile = path.join(root, "baseline.json")
  writeFileSync(baselineFile, JSON.stringify({ tests: ["sum.test.js"], hash: "deadbeef" }), "utf8")
  const verifierDir = path.join(root, "state", "verifier")
  return {
    root,
    evidenceDir,
    evidenceFile,
    baselineFile,
    verifierDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("a verifier report is tagged independent and records what it read", () => {
  const f = fixture()
  try {
    const before = sha(f.evidenceFile)
    const { report, reportPath } = runIndependentCheck({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "repo:github.com/acme/repo",
      now: NOW,
    })

    assert.equal(report.independent, true)
    assert.equal(report.version, 1)
    assert.equal(report.authorEvidence.digest, before)
    assert.equal(report.authorEvidence.ok, false, "a tampered chain is reported, not accepted")
    assert.match(report.findings.join(" "), /evidence chain/)
    assert.equal(report.verdict, "fail")

    assert.ok(reportPath.startsWith(f.verifierDir))
    assert.ok(existsSync(reportPath))
    if (process.platform !== "win32") assert.equal(statSync(reportPath).mode & 0o777, 0o600)
    const written = JSON.parse(readFileSync(reportPath, "utf8")) as { independent?: boolean }
    assert.equal(written.independent, true, "the tag survives the round-trip")
  } finally {
    f.cleanup()
  }
})

test("the checker does not alter the author's evidence or the protected baseline", () => {
  const f = fixture()
  try {
    const evidenceBefore = sha(f.evidenceFile)
    const baselineBefore = sha(f.baselineFile)
    runIndependentCheck({
      evidenceFile: f.evidenceFile,
      baselineFile: f.baselineFile,
      verifierDir: f.verifierDir,
      scope: "repo:github.com/acme/repo",
      now: NOW,
    })
    assert.equal(sha(f.evidenceFile), evidenceBefore)
    assert.equal(sha(f.baselineFile), baselineBefore)
    assert.equal(readAuthorArtifact(f.evidenceFile).digest, evidenceBefore)
  } finally {
    f.cleanup()
  }
})

test("a write aimed at author-owned artifacts is refused at runtime", () => {
  const f = fixture()
  try {
    assert.throws(
      () =>
        assertWritableReport(path.join(f.evidenceDir, "forged.jsonl"), {
          evidencePath: f.evidenceFile,
        }),
      ProtectedArtifactError,
    )
    assert.throws(
      () => assertWritableReport(f.evidenceFile, { evidencePath: f.evidenceFile }),
      ProtectedArtifactError,
    )
    assert.throws(
      () =>
        assertWritableReport(f.baselineFile, {
          evidencePath: f.evidenceFile,
          baselinePath: f.baselineFile,
        }),
      ProtectedArtifactError,
    )
    // The checker's own directory is the one place it may write.
    assert.doesNotThrow(() =>
      assertWritableReport(path.join(f.verifierDir, "report.json"), {
        evidencePath: f.evidenceFile,
      }),
    )
  } finally {
    f.cleanup()
  }
})

test("pointing the report directory into the evidence tree fails instead of writing", () => {
  const f = fixture()
  try {
    const evidenceBefore = sha(f.evidenceFile)
    assert.throws(
      () =>
        runIndependentCheck({
          evidenceFile: f.evidenceFile,
          verifierDir: f.evidenceDir,
          scope: "repo:github.com/acme/repo",
          now: NOW,
        }),
      ProtectedArtifactError,
    )
    assert.equal(sha(f.evidenceFile), evidenceBefore)
  } finally {
    f.cleanup()
  }
})
