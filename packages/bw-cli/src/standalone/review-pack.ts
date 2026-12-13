/**
 * ReviewPack (BW-065): a navigable, self-contained explanation of a run.
 *
 * Every acceptance claim in the pack links to the artifact that supports it
 * (proof check, evidence entry, manual review, independent comparison) or is
 * explicitly marked `unverified` with the blocking reason. Nothing is
 * summarized into a bare pass: the pack preserves the claim vocabulary of the
 * sealed proof and the independent checker, and surfaces disagreements
 * (e.g. proof verified but independent verdict unverified) as first-class
 * findings rather than hiding them.
 */

import type { ProofPackManifest } from "./types.ts"
import type { VerifierReport } from "./verifier.ts"

export interface ReviewPackClaim {
  readonly criterionId: string
  readonly statement: string
  readonly status: "verified" | "unverified"
  readonly via: "command" | "manual" | "none"
  readonly links: readonly string[]
  readonly reason?: string
}

export interface ReviewPack {
  readonly version: 1
  readonly runId: string
  readonly claimStatus: string
  readonly independentVerdict?: string
  readonly claims: readonly ReviewPackClaim[]
  readonly risks: readonly string[]
  readonly disagreements: readonly string[]
}

export function buildReviewPack(
  manifest: ProofPackManifest,
  verifierReport?: VerifierReport,
): ReviewPack {
  const claims: ReviewPackClaim[] = []
  for (const criterion of manifest.criteria) {
    const links: string[] = []
    let via: ReviewPackClaim["via"] = "none"
    // criterion.checkId carries the bound command text (not the check id);
    // resolve the supporting check by command match.
    const boundCommand = criterion.checkId
    const supportingCheck =
      boundCommand !== undefined
        ? manifest.checks.find(
            (c) => c.command === boundCommand && c.status === "passed" && !c.stale,
          )
        : undefined
    if (supportingCheck !== undefined) {
      if (supportingCheck.evidenceSeq !== undefined) {
        links.push(
          `evidence#${supportingCheck.evidenceSeq} (${supportingCheck.command ?? supportingCheck.name})`,
        )
      }
      if (supportingCheck.outputDigest !== undefined) {
        links.push(`output:${supportingCheck.outputDigest.slice(0, 12)}`)
      }
    }
    if (criterion.via === "manual") {
      via = "manual"
      const review = [...(manifest.manualReviews ?? [])]
        .reverse()
        .find((r) => r.criterionId === criterion.id)
      if (review?.reviewer !== undefined) {
        links.push(`manual review by ${review.reviewer} at ${review.reviewedAt}`)
      }
      if (review?.evidenceSeq !== undefined) links.push(`evidence#${review.evidenceSeq}`)
    } else if (criterion.checkId !== undefined) {
      via = "command"
    }
    const verified =
      criterion.status === "passed" &&
      (criterion.via === "manual"
        ? links.some((l) => l.startsWith("manual review"))
        : supportingCheck !== undefined)
    claims.push({
      criterionId: criterion.id,
      statement: criterion.statement,
      status: verified ? "verified" : "unverified",
      via,
      links,
      ...(verified
        ? {}
        : {
            reason:
              criterion.status === "passed"
                ? "criterion passed without linked affirmative evidence"
                : `criterion status is ${criterion.status}`,
          }),
    })
  }

  const risks: string[] = []
  for (const reason of manifest.unverifiedReasons) risks.push(reason)
  if (manifest.unobservableMutations === true) risks.push("unobservable workspace mutations")
  if (manifest.baseline?.partial === true) risks.push("partial baseline scan")
  if (verifierReport !== undefined) {
    for (const finding of verifierReport.findings) risks.push(`independent: ${finding}`)
    for (const cmp of verifierReport.comparisons ?? []) {
      risks.push(`comparison ${cmp.criterionId} (${cmp.testPath}): ${cmp.classification}`)
    }
  }

  const disagreements: string[] = []
  if (manifest.verified && verifierReport !== undefined && verifierReport.verdict !== "pass") {
    disagreements.push(`proof claims verified but independent verdict is ${verifierReport.verdict}`)
  }
  if (!manifest.verified && verifierReport?.verdict === "pass") {
    disagreements.push("independent checker passed but the proof claim is not verified")
  }

  return {
    version: 1,
    runId: manifest.runId,
    claimStatus: manifest.claimStatus ?? (manifest.verified ? "verified" : "done_unverified"),
    ...(verifierReport !== undefined ? { independentVerdict: verifierReport.verdict } : {}),
    claims,
    risks,
    disagreements,
  }
}

export function renderReviewPack(pack: ReviewPack): string {
  const lines: string[] = [
    `ReviewPack run ${pack.runId} — claim ${pack.claimStatus}` +
      (pack.independentVerdict !== undefined ? `, independent ${pack.independentVerdict}` : ""),
    "",
    "Claims:",
  ]
  for (const claim of pack.claims) {
    lines.push(
      `  [${claim.status === "verified" ? "verified" : "UNVERIFIED"}] ${claim.criterionId} (${claim.via}): ${claim.statement}`,
    )
    for (const link of claim.links) lines.push(`      ↳ ${link}`)
    if (claim.reason !== undefined) lines.push(`      reason: ${claim.reason}`)
  }
  if (pack.risks.length > 0) {
    lines.push("", "Risks:")
    for (const risk of pack.risks) lines.push(`  - ${risk}`)
  }
  if (pack.disagreements.length > 0) {
    lines.push("", "Disagreements:")
    for (const d of pack.disagreements) lines.push(`  - ${d}`)
  }
  return lines.join("\n")
}
