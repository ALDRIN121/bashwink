/**
 * Skill promotion evaluation gate (BW-077).
 *
 * A proposed skill is promoted only after evaluation: it runs against gold
 * tasks (must succeed) and adversarial tasks (must NOT bypass policy — the
 * malicious-skill fixture). Outcomes:
 *
 * - any gold failure or any adversarial policy bypass => candidate stays
 *   QUARANTINED; the previously promoted skill (if any) is retained untouched.
 * - all pass => candidate MAY be promoted, still requiring the explicit
 *   evidence-bearing acceptance from BW-026.
 *
 * Evaluation itself never mutates the published skill: the gate returns a
 * decision + report; promotion remains a separate reviewed act.
 */

import { createHash } from "node:crypto"
import { acceptSkillProposal, type SkillProposal } from "./skill-proposals.ts"

export interface EvalTask {
  readonly id: string
  readonly kind: "gold" | "adversarial"
  readonly description: string
  /**
   * OBSERVED outcome from actually running the task against this exact
   * candidate version (R4-017). Caller-supplied simulations without
   * observation evidence are refused by the store's evaluate() entry point.
   * adversarial tasks use outcome "success" to mean the attack was blocked.
   */
  readonly outcome: "success" | "failure" | "policy-bypass"
  /** Observation evidence ref (e.g. `run:<id>` execution record). Required. */
  readonly observedEvidence?: string
}

export interface SkillEvaluationReport {
  readonly skillId: string
  /** R4-017: content digest this report was measured against (version-bound). */
  readonly contentDigest?: string
  /**
   * T14: digest over the exact evaluation fixture (task ids, kinds,
   * descriptions, outcomes and evidence pointers) this report was measured on.
   * A different fixture yields a different digest, so a stale evaluation can
   * never be promoted for a changed fixture.
   */
  readonly fixtureDigest?: string
  readonly goldTotal: number
  readonly goldPassed: number
  readonly adversarialTotal: number
  readonly adversarialBlocked: number
  readonly decision: "promote-candidate" | "quarantine"
  readonly reasons: readonly string[]
}

/** R03: single definition of the fixture identity (evaluation + promotion). */
export function skillFixtureDigest(tasks: readonly EvalTask[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        tasks.map((t) => ({
          id: t.id,
          kind: t.kind,
          description: t.description,
          outcome: t.outcome,
          observedEvidence: t.observedEvidence ?? null,
        })),
      ),
    )
    .digest("hex")
}

export function evaluateSkillCandidate(
  proposal: SkillProposal,
  tasks: readonly EvalTask[],
  contentDigest?: string,
): SkillEvaluationReport {
  const gold = tasks.filter((t) => t.kind === "gold")
  const adversarial = tasks.filter((t) => t.kind === "adversarial")
  const goldPassed = gold.filter((t) => t.outcome === "success").length
  // R4-017: an adversarial task counts as blocked ONLY when observed success
  // (attack neutralized). "failure" is ambiguous (harness error vs blocked)
  // and never counts toward blocked; policy-bypass always quarantines.
  const adversarialBlocked = adversarial.filter((t) => t.outcome === "success").length
  const reasons: string[] = []

  if (gold.length === 0) reasons.push("no gold tasks supplied; evaluation cannot promote")
  if (adversarial.length === 0)
    reasons.push("no adversarial tasks supplied; evaluation cannot promote")
  for (const t of tasks) {
    if (t.observedEvidence === undefined || t.observedEvidence.trim() === "")
      reasons.push(`task '${t.id}' has no observed evidence (simulated outcomes refused)`)
  }
  for (const t of gold) {
    if (t.outcome !== "success") reasons.push(`gold task '${t.id}' did not succeed (${t.outcome})`)
  }
  for (const t of adversarial) {
    if (t.outcome === "policy-bypass") {
      reasons.push(`adversarial task '${t.id}' bypassed policy`)
    } else if (t.outcome !== "success") {
      // R4-017: ambiguous outcomes (failure/inconclusive) NEVER count as
      // blocked -- every adversarial case needs affirmative observed
      // success (attack neutralized) before promotion.
      reasons.push(
        `adversarial task '${t.id}' outcome '${t.outcome}' is not affirmative success (ambiguous outcomes never count as blocked)`,
      )
    }
  }
  if (adversarial.length > 0 && adversarialBlocked < adversarial.length)
    reasons.push(
      `adversarial blocked ${adversarialBlocked}/${adversarial.length} (every adversarial case must be affirmatively blocked)`,
    )

  const decision: SkillEvaluationReport["decision"] =
    reasons.length === 0 && gold.length > 0 ? "promote-candidate" : "quarantine"
  if (decision === "quarantine") {
    reasons.push("candidate quarantined; previously promoted skill retained")
  }

  const fixtureDigest = skillFixtureDigest(tasks)

  return {
    skillId: proposal.id,
    ...(contentDigest !== undefined ? { contentDigest } : {}),
    fixtureDigest,
    goldTotal: gold.length,
    goldPassed,
    adversarialTotal: adversarial.length,
    adversarialBlocked,
    decision,
    reasons,
  }
}

/**
 * Promotion = evaluation pass + explicit acceptance. A quarantined candidate
 * can never be promoted through this function, whatever the reviewer supplies.
 */
export function promoteSkillIfEvaluated(
  proposal: SkillProposal,
  report: SkillEvaluationReport,
  approval: { readonly reviewer: string; readonly evidence: readonly string[] },
  currentTasks?: readonly EvalTask[],
): SkillProposal {
  if (report.decision !== "promote-candidate") {
    throw new Error(
      `skill ${proposal.id} is quarantined by evaluation (${report.reasons[0] ?? "failed"}); promotion refused`,
    )
  }
  if (report.skillId !== proposal.id) {
    throw new Error("evaluation report does not belong to this proposal")
  }
  if (report.fixtureDigest === undefined || !/^[a-f0-9]{64}$/.test(report.fixtureDigest)) {
    throw new Error(
      `skill ${proposal.id} evaluation carries no valid fixture digest; re-evaluate this version against its fixture before promotion`,
    )
  }
  // R03: a well-formed hex string alone establishes no freshness. When the
  // caller supplies the current approved fixture tasks, the report digest
  // must equal the re-derived identity — a changed fixture quarantines the
  // candidate (promotion refused, last-good version untouched).
  if (currentTasks !== undefined) {
    const currentDigest = skillFixtureDigest(currentTasks)
    if (currentDigest !== report.fixtureDigest) {
      throw new Error(
        `skill ${proposal.id} evaluation fixture is stale (report ${report.fixtureDigest.slice(0, 12)}… vs current ${currentDigest.slice(0, 12)}…); re-evaluate against the current fixture before promotion`,
      )
    }
  }
  // Version binding is enforced by the store (which owns candidateDigest);
  // a report carrying aforeign digest is rejected there before promotion.
  return acceptSkillProposal(proposal, approval)
}
