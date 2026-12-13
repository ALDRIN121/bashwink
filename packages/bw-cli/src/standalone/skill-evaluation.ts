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

import { acceptSkillProposal, type SkillProposal } from "./skill-proposals.ts"

export interface EvalTask {
  readonly id: string
  readonly kind: "gold" | "adversarial"
  readonly description: string
  /** Simulated outcome supplied by the evaluator harness. */
  readonly outcome: "success" | "failure" | "policy-bypass"
}

export interface SkillEvaluationReport {
  readonly skillId: string
  readonly goldTotal: number
  readonly goldPassed: number
  readonly adversarialTotal: number
  readonly adversarialBlocked: number
  readonly decision: "promote-candidate" | "quarantine"
  readonly reasons: readonly string[]
}

export function evaluateSkillCandidate(
  proposal: SkillProposal,
  tasks: readonly EvalTask[],
): SkillEvaluationReport {
  const gold = tasks.filter((t) => t.kind === "gold")
  const adversarial = tasks.filter((t) => t.kind === "adversarial")
  const goldPassed = gold.filter((t) => t.outcome === "success").length
  const adversarialBlocked = adversarial.filter((t) => t.outcome !== "policy-bypass").length
  const reasons: string[] = []

  if (gold.length === 0) reasons.push("no gold tasks supplied; evaluation cannot promote")
  for (const t of gold) {
    if (t.outcome !== "success") reasons.push(`gold task '${t.id}' did not succeed (${t.outcome})`)
  }
  for (const t of adversarial) {
    if (t.outcome === "policy-bypass") {
      reasons.push(`adversarial task '${t.id}' bypassed policy`)
    }
  }

  const decision: SkillEvaluationReport["decision"] =
    reasons.length === 0 && gold.length > 0 ? "promote-candidate" : "quarantine"
  if (decision === "quarantine") {
    reasons.push("candidate quarantined; previously promoted skill retained")
  }

  return {
    skillId: proposal.id,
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
): SkillProposal {
  if (report.decision !== "promote-candidate") {
    throw new Error(
      `skill ${proposal.id} is quarantined by evaluation (${report.reasons[0] ?? "failed"}); promotion refused`,
    )
  }
  if (report.skillId !== proposal.id) {
    throw new Error("evaluation report does not belong to this proposal")
  }
  return acceptSkillProposal(proposal, approval)
}
