/**
 * Skill proposals and trust (BW-026/BW-027).
 *
 * A skill is a reviewed, reusable procedure derived from repeated successful
 * runs. This module owns the two safety invariants:
 *
 * 1. Proposals never overwrite autonomously. A candidate skill is a proposal
 *    artifact (with its origin runs preserved); accepting it is an explicit,
 *    evidence-bearing review decision separate from proposal generation.
 * 2. Skill content is untrusted input. Externally sourced and repo-local
 *    skills are marked untrusted; their instructions render inside the
 *    untrusted-context boundary and can never widen shell/edit/network
 *    policy — approval authority stays runtime-side (BW-094 Guardian).
 */

export type SkillOrigin = "local-verified" | "repo-local" | "external"

export type SkillTrust = "untrusted" | "reviewed"

export interface SkillProposal {
  readonly id: string
  readonly name: string
  readonly title: string
  readonly objective: string
  readonly steps: readonly string[]
  readonly prerequisites: readonly string[]
  readonly caveats: readonly string[]
  readonly origin: SkillOrigin
  readonly originRuns: readonly string[]
  readonly trust: SkillTrust
  readonly markdown: string
}

export interface SkillProposalInput {
  readonly name: string
  readonly title: string
  readonly objective: string
  readonly steps: readonly string[]
  readonly prerequisites?: readonly string[]
  readonly caveats?: readonly string[]
  readonly origin: SkillOrigin
  readonly originRuns: readonly string[]
}

/**
 * Build a skill proposal from repeated successful procedures. Requires at
 * least two distinct origin runs (a single success is an anecdote, not a
 * procedure) and precise steps. The proposal is untrusted until reviewed.
 */
export function proposeSkill(input: SkillProposalInput): SkillProposal {
  if (input.steps.length === 0) throw new Error("skill proposal requires at least one step")
  const distinctRuns = [...new Set(input.originRuns.map((r) => r.trim()).filter(Boolean))]
  if (distinctRuns.length < 2) {
    throw new Error("skill proposal requires at least two distinct successful origin runs")
  }
  const id = `skill_${input.name
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()}`
  const prerequisites = input.prerequisites ?? []
  const caveats = input.caveats ?? []
  const lines: string[] = [
    `# ${input.title}`,
    "",
    `Objective: ${input.objective}`,
    "",
    "## Steps",
    ...input.steps.map((s, i) => `${i + 1}. ${s}`),
  ]
  if (prerequisites.length > 0) {
    lines.push("", "## Prerequisites", ...prerequisites.map((p) => `- ${p}`))
  }
  if (caveats.length > 0) {
    lines.push("", "## Caveats", ...caveats.map((c) => `- ${c}`))
  }
  lines.push(
    "",
    "## Provenance",
    `- Origin runs: ${distinctRuns.join(", ")}`,
    `- Source: ${input.origin}`,
    "- Trust: untrusted (review required before use)",
  )
  return {
    id,
    name: input.name,
    title: input.title,
    objective: input.objective,
    steps: input.steps,
    prerequisites,
    caveats,
    origin: input.origin,
    originRuns: distinctRuns,
    trust: "untrusted",
    markdown: lines.join("\n") + "\n",
  }
}

/**
 * Review a proposal: only an explicit, evidence-bearing acceptance marks it
 * reviewed. Acceptance never happens implicitly during proposal generation.
 */
export function acceptSkillProposal(
  proposal: SkillProposal,
  approval: { readonly reviewer: string; readonly evidence: readonly string[] },
): SkillProposal {
  if (approval.reviewer.trim() === "") throw new Error("skill acceptance requires a named reviewer")
  if (approval.evidence.length === 0)
    throw new Error("skill acceptance requires evidence references")
  return { ...proposal, trust: "reviewed" }
}

export function skillNeedsReview(proposal: SkillProposal): boolean {
  return proposal.trust !== "reviewed"
}

/**
 * BW-027: classify skill content provenance. Anything not produced by local
 * verified runs is untrusted by default, including repo-local files planted
 * by a checkout — a malicious SKILL.md cannot self-escalate its trust.
 */
export function classifySkillTrust(origin: SkillOrigin): SkillTrust {
  return origin === "local-verified" ? "untrusted" : "untrusted"
}

/**
 * Render skill instructions for prompt context. Always inside the untrusted
 * boundary: policy authority is never derived from skill text.
 */
export function renderSkillContext(proposal: SkillProposal): {
  readonly content: string
  readonly untrusted: true
  readonly trust: SkillTrust
} {
  return {
    content: proposal.markdown,
    untrusted: true,
    trust: proposal.trust,
  }
}
