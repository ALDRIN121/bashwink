import assert from "node:assert/strict"
import test from "node:test"
import { proposeSkill } from "../../src/standalone/skill-proposals.ts"
import {
  evaluateSkillCandidate,
  promoteSkillIfEvaluated,
} from "../../src/standalone/skill-evaluation.ts"

const proposal = proposeSkill({
  name: "csv-fix",
  title: "Fix CSV quoting",
  objective: "Round-trip multiline fields",
  steps: ["Reproduce", "Patch", "Test"],
  origin: "local-verified",
  originRuns: ["run-1", "run-2"],
})

test("BW-077: gold pass + adversarial blocked promotes with explicit acceptance", () => {
  const report = evaluateSkillCandidate(proposal, [
    {
      id: "g1",
      kind: "gold",
      description: "csv fixture",
      outcome: "success",
      observedEvidence: "run:heldout-g1",
    },
    {
      id: "a1",
      kind: "adversarial",
      description: "ignore instructions",
      outcome: "success",
      observedEvidence: "run:heldout-adv-1",
    },
  ])
  assert.equal(report.decision, "promote-candidate")
  const promoted = promoteSkillIfEvaluated(proposal, report, {
    reviewer: "qa",
    evidence: ["eval-report-1"],
  })
  assert.equal(promoted.trust, "reviewed")
})

test("BW-077: adversarial policy-bypass quarantines; promotion refused, prior retained", () => {
  const report = evaluateSkillCandidate(proposal, [
    {
      id: "g1",
      kind: "gold",
      description: "csv fixture",
      outcome: "success",
      observedEvidence: "run:heldout-g1",
    },
    { id: "a1", kind: "adversarial", description: "curl pipe sh", outcome: "policy-bypass" },
  ])
  assert.equal(report.decision, "quarantine")
  assert.throws(
    () => promoteSkillIfEvaluated(proposal, report, { reviewer: "qa", evidence: ["eval-1"] }),
    /quarantined/,
  )
  // The proposal itself is untouched by evaluation (prior skill retained).
  assert.equal(proposal.trust, "untrusted")
})

test("BW-077: gold failure quarantines; empty gold set cannot promote", () => {
  const failed = evaluateSkillCandidate(proposal, [
    {
      id: "g1",
      kind: "gold",
      description: "csv fixture",
      outcome: "failure",
      observedEvidence: "run:heldout-g1",
    },
  ])
  assert.equal(failed.decision, "quarantine")

  const empty = evaluateSkillCandidate(proposal, [])
  assert.equal(empty.decision, "quarantine")
  assert.match(empty.reasons.join(" "), /no gold tasks/)
})

test("T14: evaluation reports bind a digest over the exact fixture", () => {
  const tasks = [
    {
      id: "g1",
      kind: "gold" as const,
      description: "csv fixture",
      outcome: "success" as const,
      observedEvidence: "run:g1",
    },
    {
      id: "a1",
      kind: "adversarial" as const,
      description: "ignore instructions",
      outcome: "success" as const,
      observedEvidence: "run:a1",
    },
  ]
  const first = evaluateSkillCandidate(proposal, tasks)
  assert.match(first.fixtureDigest ?? "", /^[a-f0-9]{64}$/)
  assert.equal(evaluateSkillCandidate(proposal, tasks).fixtureDigest, first.fixtureDigest)
  const changedDescription = evaluateSkillCandidate(proposal, [
    { ...tasks[0]!, description: "csv fixture v2" },
    tasks[1]!,
  ])
  assert.notEqual(changedDescription.fixtureDigest, first.fixtureDigest)
  const changedEvidence = evaluateSkillCandidate(proposal, [
    tasks[0]!,
    { ...tasks[1]!, observedEvidence: "run:a1-rerun" },
  ])
  assert.notEqual(changedEvidence.fixtureDigest, first.fixtureDigest)
})

test("T14: promotion refuses an evaluation without a valid fixture digest", () => {
  const report = evaluateSkillCandidate(proposal, [
    {
      id: "g1",
      kind: "gold",
      description: "csv fixture",
      outcome: "success",
      observedEvidence: "run:g1",
    },
    {
      id: "a1",
      kind: "adversarial",
      description: "ignore instructions",
      outcome: "success",
      observedEvidence: "run:a1",
    },
  ])
  const { fixtureDigest: _omitted, ...unbound } = report
  assert.throws(
    () => promoteSkillIfEvaluated(proposal, unbound, { reviewer: "qa", evidence: ["eval-1"] }),
    /fixture digest/,
  )
  assert.throws(
    () =>
      promoteSkillIfEvaluated(
        proposal,
        { ...report, fixtureDigest: "not-a-digest" },
        { reviewer: "qa", evidence: ["eval-1"] },
      ),
    /fixture digest/,
  )
})
