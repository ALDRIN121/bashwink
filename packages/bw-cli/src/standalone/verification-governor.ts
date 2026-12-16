/**
 * Risk-based verification governor (BW-064).
 *
 * Evidence requirements scale with change risk. Low-risk documentation edits
 * may self-verify through ordinary bound checks. Touching auth/session/crypto
 * or destructive surfaces escalates the requirement: the claim may verify only
 * with independent (BW-062/063) evidence AND an explicit user confirmation
 * recorded for the run. The governor is a pure decision function over the
 * changed-file set and the evidence actually presented; the proof builder
 * consumes its verdict and refuses upgrades below the required tier.
 */

export type EvidenceTier = "self" | "independent" | "independent-plus-confirmation"

export interface GovernorInput {
  readonly changedFiles: readonly string[]
  readonly hasBoundCheckEvidence: boolean
  readonly hasIndependentEvidence: boolean
  readonly hasUserConfirmation: boolean
}

export interface GovernorDecision {
  readonly tier: EvidenceTier
  readonly allowsVerified: boolean
  readonly reasons: readonly string[]
}

const HIGH_RISK_PATTERNS: readonly RegExp[] = [
  /(^|\/)auth\./i,
  /(^|\/)session\./i,
  /(^|\/)security\./i,
  /(^|\/)crypto/i,
  /(^|\/)credentials?/i,
  /(^|\/)permission/i,
  /(^|\/)policy\./i,
  /(^|\/)migrations?\//i,
  /\.(pem|key|p12)$/i,
  /(^|\/)delete/i,
  /(^|\/)purge/i,
]

const MEDIUM_RISK_PATTERNS: readonly RegExp[] = [
  /(^|\/)api\//i,
  /(^|\/)server\//i,
  /(^|\/)database/i,
  /(^|\/)store/i,
]

export function requiredEvidenceTier(changedFiles: readonly string[]): EvidenceTier {
  // Paths may arrive in native form (Windows backslashes): the risk
  // patterns are POSIX-shaped, so compare on a normalized copy.
  const normalized = changedFiles.map((f) => f.replace(/\\/g, "/"))
  if (normalized.some((f) => HIGH_RISK_PATTERNS.some((p) => p.test(f)))) {
    return "independent-plus-confirmation"
  }
  if (normalized.some((f) => MEDIUM_RISK_PATTERNS.some((p) => p.test(f)))) {
    return "independent"
  }
  return "self"
}

export function governVerification(input: GovernorInput): GovernorDecision {
  const tier = requiredEvidenceTier(input.changedFiles)
  const reasons: string[] = []
  let allowsVerified = true

  if (!input.hasBoundCheckEvidence) {
    allowsVerified = false
    reasons.push("no bound check evidence presented")
  }
  if (tier !== "self" && !input.hasIndependentEvidence) {
    allowsVerified = false
    reasons.push(`risk tier '${tier}' requires independent verification evidence (BW-062/063)`)
  }
  if (tier === "independent-plus-confirmation" && !input.hasUserConfirmation) {
    allowsVerified = false
    reasons.push(
      "high-risk change requires an explicit user confirmation for this run before verification",
    )
  }
  if (allowsVerified) {
    reasons.push(`evidence satisfies tier '${tier}'`)
  }
  return { tier, allowsVerified, reasons }
}

/** R08: risk levels a reviewer row may carry. */
export type RiskLevel = "low" | "medium" | "high"

export interface ReviewRiskRow {
  readonly reviewer: string
  readonly risk: RiskLevel
  readonly treeDigest: string
}

export interface AggregatedReview {
  /** Highest risk among CURRENT rows — a weaker row can never upgrade this. */
  readonly risk: RiskLevel
  readonly consideredRows: number
  readonly staleRows: readonly string[]
  readonly dissent: readonly string[]
}

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 }

/**
 * R08: feed review rows into a single risk decision bound to the current
 * tree. Rows recorded against a different tree are stale and rejected (they
 * cannot count as evidence for this tree); disagreement is preserved as
 * dissent instead of being averaged away, and a lower-risk row can never
 * upgrade a higher-risk finding.
 */
export function aggregateReviewRows(
  rows: readonly ReviewRiskRow[],
  currentTreeDigest: string,
): AggregatedReview {
  const current = rows.filter((row) => row.treeDigest === currentTreeDigest)
  const staleRows = rows
    .filter((row) => row.treeDigest !== currentTreeDigest)
    .map((row) => row.reviewer)
  let risk: RiskLevel = "low"
  for (const row of current) {
    if (RISK_ORDER[row.risk] > RISK_ORDER[risk]) risk = row.risk
  }
  const dissent: string[] = []
  for (const row of current) {
    if (RISK_ORDER[row.risk] < RISK_ORDER[risk]) {
      dissent.push(`${row.reviewer} assessed ${row.risk} below the effective ${risk} risk`)
    }
  }
  return { risk, consideredRows: current.length, staleRows, dissent }
}
