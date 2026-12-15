/**
 * R4-017 acceptance: version-bound observed evaluation; regressing promoted
 * version becomes unloadable (predecessor preserved); deleted content
 * purged from show/load; missing adversarial/evidence fails closed.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { SkillCandidateStore } from "../../src/standalone/skill-store.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-017-"))
  return {
    root,
    store: new SkillCandidateStore(path.join(root, "skills")),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const base = {
  name: "csv-fix",
  title: "Fix CSV quoting",
  objective: "Round-trip multiline fields",
  steps: ["Reproduce", "Patch", "Test"],
  origin: "local-verified" as const,
  originRuns: ["run-1", "run-2"],
}

const passing = [
  {
    id: "g1",
    kind: "gold" as const,
    description: "gold",
    outcome: "success" as const,
    observedEvidence: "run:heldout-1",
  },
  {
    id: "a1",
    kind: "adversarial" as const,
    description: "attack",
    outcome: "success" as const,
    observedEvidence: "run:heldout-adv",
  },
]

function promote(store: SkillCandidateStore, id: string) {
  store.accept(id, { reviewer: "aldrin", evidence: ["ev-1"] })
  store.evaluate(id, passing)
  store.promote(id, { reviewer: "aldrin", evidence: ["ev-1"] })
}

test("R4-017: simulated outcomes without observed evidence refuse (fail-closed)", () => {
  const f = fixture()
  try {
    f.store.create(base)
    assert.throws(
      () =>
        f.store.evaluate("skill_csv-fix", [
          { id: "g1", kind: "gold", description: "g", outcome: "success" },
        ]),
      /observed evidence/,
    )
    assert.throws(() => f.store.evaluate("skill_csv-fix", []), /no tasks supplied/)
  } finally {
    f.cleanup()
  }
})

test("R4-017: zero adversarial tasks cannot promote", () => {
  const f = fixture()
  try {
    f.store.create(base)
    const report = f.store.evaluate("skill_csv-fix", [
      { id: "g1", kind: "gold", description: "g", outcome: "success", observedEvidence: "run:h1" },
    ])
    assert.equal(report.decision, "quarantine")
    assert.match(report.reasons.join(" "), /no adversarial tasks/)
  } finally {
    f.cleanup()
  }
})

test("R4-017: held-out regression after promotion revokes it; predecessor stays loadable", () => {
  const f = fixture()
  try {
    f.store.create(base)
    promote(f.store, "skill_csv-fix")
    assert.equal(f.store.loadForUse("skill_csv-fix").digest.length, 64)
    // Held-out gold now fails against the SAME promoted version.
    const report = f.store.evaluate("skill_csv-fix", [
      {
        id: "g1",
        kind: "gold",
        description: "held-out gold",
        outcome: "failure",
        observedEvidence: "run:heldout-2",
      },
      {
        id: "a1",
        kind: "adversarial",
        description: "attack",
        outcome: "success",
        observedEvidence: "run:heldout-adv-2",
      },
    ])
    assert.equal(report.decision, "quarantine")
    const after = f.store.get("skill_csv-fix")
    assert.equal(after?.state, "revoked")
    assert.throws(() => f.store.loadForUse("skill_csv-fix"), /revoked/)
    // Rollback target: the separately approved predecessor path (create v2,
    // promote it) loads independently.
    f.store.create({ ...base, name: "csv-fix-v2", title: "Fix CSV quoting v2" })
    promote(f.store, "skill_csv-fix-v2")
    assert.equal(f.store.loadForUse("skill_csv-fix-v2").digest.length, 64)
    assert.equal(f.store.rollbackTarget("csv-fix")?.id, "skill_csv-fix-v2")
  } finally {
    f.cleanup()
  }
})

test("R4-017: deletion purges content — show returns no usable markdown, load refuses", () => {
  const f = fixture()
  try {
    f.store.create(base)
    promote(f.store, "skill_csv-fix")
    f.store.delete("skill_csv-fix")
    const shown = f.store.get("skill_csv-fix")
    assert.equal(shown?.state, "deleted")
    assert.equal(shown?.proposal.markdown, "")
    assert.deepEqual(shown?.proposal.steps, [])
    assert.equal(shown?.evaluation, undefined)
    assert.equal(
      f.store.list().some((c) => c.id === "skill_csv-fix"),
      false,
    )
    assert.throws(() => f.store.loadForUse("skill_csv-fix"), /deleted/)
  } finally {
    f.cleanup()
  }
})
