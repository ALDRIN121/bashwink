import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { SkillCandidateStore } from "../../src/standalone/skill-store.ts"

test("BW-102: createFromProgram records review + run provenance; changed program loses approval", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-skill-program-"))
  try {
    const store = new SkillCandidateStore(dir)
    const record = store.createFromProgram({
      name: "count-responses",
      title: "Count inconsistent API responses",
      objective: "Count inconsistent entries in a fixture corpus",
      steps: ["Load corpus", "Count inconsistencies"],
      programText: "console.log('ok')\n",
      reviewDigest: "abc123",
      runRef: "run:prog-1",
      originRuns: ["run-a", "run-b"],
      verifiedRun: {
        programId: "prog-1",
        outcome: "completed",
        exitCode: 0,
        policyDigest: "f".repeat(64),
        outputDigest: "e".repeat(64),
      },
    })
    assert.equal(record.state, "proposed")
    assert.match(record.proposal.prerequisites?.join("\n") ?? "", /program-review: abc123/)
    assert.match(record.proposal.prerequisites?.join("\n") ?? "", /sandboxed-run: run:prog-1/)
    // No automatic promotion: load still refused until accept+evaluate+promote.
    assert.throws(() => store.loadForUse(record.id), /only a promoted skill may load/)

    store.accept(record.id, { reviewer: "aldrin", evidence: ["run:run-a"] })
    store.evaluate(record.id, [
      {
        id: "g1",
        kind: "gold",
        description: "gold",
        outcome: "success",
        observedEvidence: "run:heldout-1",
      },
      {
        id: "a1",
        kind: "adversarial",
        description: "attack",
        outcome: "success",
        observedEvidence: "run:heldout-adv",
      },
    ])
    store.promote(record.id, { reviewer: "aldrin", evidence: ["run:run-a"] })
    assert.equal(store.loadForUse(record.id).untrusted, true)

    // Changed program text => the recorded program-sha256 no longer describes
    // the candidate; the digest gate refuses a fresh load after tampering.
    const file = SkillCandidateStore.fileFor(dir)
    const data = JSON.parse(readFileSync(file, "utf8")) as {
      candidates: { proposal: { markdown: string } }[]
    }
    data.candidates[0]!.proposal.markdown = "# Changed program\n"
    writeFileSync(file, JSON.stringify(data, null, 2), "utf8")
    assert.throws(() => store.loadForUse(record.id), /digest mismatch/)
    assert.equal(existsSync(file), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
