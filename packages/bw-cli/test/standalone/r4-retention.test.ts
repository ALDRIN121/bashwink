/**
 * R4-018 acceptance: retention requires verified run binding; fabricated
 * run records refuse; secret-bearing proposals refuse before persistence;
 * enriched digest is bound BEFORE load checks (no digest computed pre-bind).
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { SkillCandidateStore } from "../../src/standalone/skill-store.ts"
import { reviewGeneratedProgram } from "../../src/standalone/phase4-audit.ts"
import type { ProgramRunRecord } from "../../src/standalone/execute-code.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-018-"))
  return {
    root,
    store: new SkillCandidateStore(path.join(root, "skills")),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const goodRun: ProgramRunRecord = {
  programId: "prog-1",
  outcome: "completed",
  exitCode: 0,
  timedOut: false,
  outputDigest: "e".repeat(64),
  outputTruncated: false,
  policyDigest: "f".repeat(64),
  detail: "exit 0",
}

test("R4-018: fabricated run record (wrong programId) fails review identity binding", () => {
  const review = reviewGeneratedProgram({
    programId: "prog-1",
    programText: "console.log(1)\n",
    run: { ...goodRun, programId: "forged" },
  })
  assert.equal(review.candidate, false)
  assert.match(review.checks.find((c) => c.id === "run-identity-bound")?.observed ?? "", /forged/)
})

test("R4-018: retention without verifiedRun refuses; with binding records digest-bound prerequisites", () => {
  const f = fixture()
  try {
    assert.throws(
      () =>
        f.store.createFromProgram({
          name: "count-responses",
          title: "Count",
          objective: "Count entries",
          steps: ["Load", "Count"],
          programText: "console.log(1)\n",
          reviewDigest: "abc",
          runRef: "run:prog-1",
          originRuns: ["run-a", "run-b"],
        }),
      /verified sandboxed run record/,
    )
    const record = f.store.createFromProgram({
      name: "count-responses",
      title: "Count",
      objective: "Count entries",
      steps: ["Load", "Count"],
      programText: "console.log(1)\n",
      reviewDigest: "abc",
      runRef: "run:prog-1",
      originRuns: ["run-a", "run-b"],
      verifiedRun: {
        programId: "prog-1",
        outcome: "completed",
        exitCode: 0,
        policyDigest: "f".repeat(64),
        outputDigest: "e".repeat(64),
      },
      repository: "github.com/ALDRIN121/bashwink",
      grants: ["read_file"],
    })
    const prereq = record.proposal.prerequisites.join("\n")
    assert.match(prereq, /program-id: prog-1/)
    assert.match(prereq, /repository: github\.com\/ALDRIN121\/bashwink/)
    // Digest bound AFTER enrichment: accept+evaluate+promote then load works
    // (would fail if contentDigest were computed before prerequisites added).
    f.store.accept(record.id, { reviewer: "aldrin", evidence: ["run:run-a"] })
    f.store.evaluate(record.id, [
      { id: "g1", kind: "gold", description: "g", outcome: "success", observedEvidence: "run:h1" },
      {
        id: "a1",
        kind: "adversarial",
        description: "a",
        outcome: "success",
        observedEvidence: "run:h2",
      },
    ])
    f.store.promote(record.id, { reviewer: "aldrin", evidence: ["run:run-a"] })
    assert.equal(f.store.loadForUse(record.id).untrusted, true)
  } finally {
    f.cleanup()
  }
})

test("R4-018: secret-bearing proposal fields refuse before persistence", () => {
  const f = fixture()
  try {
    assert.throws(
      () =>
        f.store.create({
          name: "leaky",
          title: "Leaky",
          // Built at run time: a contiguous credential-shaped literal in the
          // tree trips the CI secret scan (it found exactly this string).
          objective: "use api_key = " + "AKIA" + "IOSFODNN7EXAMPLE",
          steps: ["step"],
          origin: "local-verified",
          originRuns: ["run-a", "run-b"],
        }),
      /sensitive content/,
    )
    assert.equal(f.store.list().length, 0)
    assert.equal(existsSync(path.join(f.root, "skills", "skill-candidates.json")), false)
  } finally {
    f.cleanup()
  }
})
