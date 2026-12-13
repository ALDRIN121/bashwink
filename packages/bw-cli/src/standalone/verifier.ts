/**
 * Independent checker (BW-062).
 *
 * The verifier is a separate reader. It opens the author's evidence and the protected baseline,
 * hashes what it read, and writes one artifact of its own. It has no API that mutates author-owned
 * files: every write goes through `assertWritableReport`, which refuses any path under the evidence
 * directory or the protected baseline.
 *
 * That is a runtime guarantee, not a convention in a prompt: `runIndependentCheck` re-reads both
 * author artifacts after writing its report and fails if either digest changed.
 */

import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { verifyEvidenceFile } from "./security.ts"
import { compareVerificationTrees, type ComparisonClassification } from "./verification-plan.ts"
import type { TaskContract } from "../contract.ts"
import type { Paths } from "../paths.ts"

export class ProtectedArtifactError extends Error {
  readonly code = "protected_artifact"
  constructor(target: string) {
    super(
      `refusing to write ${target}: it belongs to the author's evidence or the protected baseline`,
    )
    this.name = "ProtectedArtifactError"
  }
}

export interface VerifierReport {
  readonly version: 1
  /** Set by the checker itself; a report without it is not a verifier report. */
  readonly independent: true
  readonly generatedAt: string
  readonly scope: string
  readonly authorEvidence: {
    readonly file: string
    readonly digest: string
    readonly entries: number
    readonly ok: boolean
    readonly reason?: string
  }
  readonly baseline: { readonly file: string; readonly digest: string } | null
  readonly findings: readonly string[]
  /**
   * Audit BW-062: `pass` requires ALL of a verifiable chain, non-empty evidence
   * and a supplied protected baseline. Missing inputs or unenforceable judging
   * conditions yield `unverified`, never `pass`; a broken chain yields `fail`.
   */
  readonly verdict: "pass" | "fail" | "unverified"
  /**
   * Binding to the work this report judges (recheck c0551da BW-065): a
   * ReviewPack may only attach a report whose binding matches the run's
   * workspace, contract revision, and evidence digest. Unbound reports
   * (written before binding existed) never attach by recency.
   */
  readonly binding?: {
    readonly workspace: string
    readonly contractId: string
    readonly contractRevision: number
    readonly evidenceDigest: string
  }
  /**
   * BW-095 comparisons executed by the independent checker (when requested).
   * Present only when the caller supplied comparison inputs; a `pass` verdict
   * additionally requires every comparison to be classified without regression
   * or ambiguity.
   */
  readonly comparisons?: readonly {
    readonly criterionId: string
    readonly classification: string
    readonly testPath: string
  }[]
}

export interface IndependentCheckInput {
  readonly evidenceFile: string
  readonly baselineFile?: string
  readonly verifierDir: string
  readonly scope: string
  readonly now?: string
  /**
   * Optional BW-095 comparisons the checker executes itself (separate budget).
   * When supplied, `pass` requires every classification to be conclusive
   * (`fixed`/`preexisting`) with no `regression`.
   */
  readonly comparisons?: readonly {
    readonly criterionId: string
    readonly classification: string
    readonly testPath: string
  }[]
  /** Recheck2: required criterion ids that MUST each have a comparison. */
  readonly requiredCriterionIds?: readonly string[]
  /** Recheck c0551da: preflight failures that force `unverified` regardless. */
  readonly preflightFindings?: readonly string[]
  /** Recheck c0551da: workspace/contract this report judges (stamped at write). */
  readonly binding?: {
    readonly workspace: string
    readonly contractId: string
    readonly contractRevision: number
  }
}

function digestOf(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function canonicalForCompare(target: string): string {
  const absolute = path.resolve(target)
  if (existsSync(absolute)) {
    try {
      return realpathSync(absolute)
    } catch {
      return absolute
    }
  }
  // A path that does not exist yet: resolve its deepest existing parent so symlinked parents
  // cannot smuggle a write back into a protected tree.
  let parent = path.dirname(absolute)
  while (!existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent)
  try {
    return path.join(realpathSync(parent), path.relative(parent, absolute))
  } catch {
    return absolute
  }
}

function isWithin(target: string, root: string): boolean {
  const relative = path.relative(canonicalForCompare(root), canonicalForCompare(target))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/** Throws when `target` is the evidence file, inside the evidence directory, or the baseline. */
export function assertWritableReport(
  target: string,
  protectedPaths: { readonly evidencePath: string; readonly baselinePath?: string },
): void {
  const evidenceRoot = path.dirname(canonicalForCompare(protectedPaths.evidencePath))
  if (isWithin(target, evidenceRoot)) throw new ProtectedArtifactError(target)
  if (protectedPaths.baselinePath !== undefined && isWithin(target, protectedPaths.baselinePath)) {
    throw new ProtectedArtifactError(target)
  }
}

/** Open an author artifact without any handle that can write to it. */
export function readAuthorArtifact(file: string): {
  readonly digest: string
  readonly bytes: number
} {
  const stats = statSync(file)
  if (!stats.isFile()) throw new Error(`${file} is not a file`)
  return { digest: digestOf(file), bytes: stats.size }
}

/**
 * Run one independent check and write a report tagged by the checker.
 *
 * The report is only written after both author digests are captured, and both are re-read after the
 * write to prove the checker did not disturb them.
 */
export function runIndependentCheck(input: IndependentCheckInput): {
  readonly report: VerifierReport
  readonly reportPath: string
} {
  const now = input.now ?? new Date().toISOString()
  const evidence = verifyEvidenceFile(input.evidenceFile)
  const evidenceReason = evidence.ok ? undefined : evidence.reason
  const evidenceDigest = readAuthorArtifact(input.evidenceFile).digest
  const baseline =
    input.baselineFile !== undefined && existsSync(input.baselineFile)
      ? { file: input.baselineFile, digest: readAuthorArtifact(input.baselineFile).digest }
      : null

  const findings: string[] = []
  if (evidenceReason !== undefined)
    findings.push(`evidence chain is not verifiable: ${evidenceReason}`)
  if (baseline === null) findings.push("no protected baseline artifact was supplied")
  if (evidence.entries === 0) findings.push("evidence contains no entries")
  if (input.preflightFindings !== undefined) findings.push(...input.preflightFindings)

  // Audit BW-062: the verdict is derived from structured conditions, never from
  // finding prefixes. A valid log alone cannot establish that requirements passed.
  let verdict: VerifierReport["verdict"] =
    evidenceReason !== undefined
      ? "fail"
      : baseline === null ||
          evidence.entries === 0 ||
          (input.preflightFindings !== undefined && input.preflightFindings.length > 0)
        ? "unverified"
        : "pass"
  if (verdict === "pass" && input.comparisons !== undefined) {
    // Recheck2 BW-062/063: acceptance requires COMPLETE accounting.
    // - every required criterion must have a comparison (missing = unverified)
    // - `preexisting` is a diagnosis (the failure predates the candidate), NOT
    //   acceptance of an unmet requirement — still-failing required criteria
    //   keep the verdict unverified with the diagnosis preserved.
    // - regression fails; inconclusive/absent/flaky unverify.
    const requiredIds = input.requiredCriterionIds ?? []
    const comparedIds = new Set(input.comparisons.map((c) => c.criterionId))
    const unaccounted = requiredIds.filter((id) => !comparedIds.has(id))
    const bad = input.comparisons.filter(
      (c) => c.classification !== "fixed" && c.classification !== "preexisting",
    )
    const stillFailing = input.comparisons.filter((c) => c.classification === "preexisting")
    if (unaccounted.length > 0) {
      verdict = "unverified"
      for (const id of unaccounted) {
        findings.push(`required criterion '${id}' has no executed comparison (unaccounted)`)
      }
    }
    if (stillFailing.length > 0 && verdict === "pass") {
      verdict = "unverified"
      for (const c of stillFailing) {
        findings.push(
          `criterion '${c.criterionId}' (${c.testPath}) still fails identically on base and candidate (preexisting diagnosis, not acceptance)`,
        )
      }
    }
    if (bad.length > 0) {
      verdict = bad.some((c) => c.classification === "regression") ? "fail" : "unverified"
      for (const c of bad) {
        findings.push(
          `comparison for criterion '${c.criterionId}' (${c.testPath}) classified ${c.classification}`,
        )
      }
    }
    if (input.comparisons.length === 0 && requiredIds.length > 0) {
      verdict = "unverified"
      findings.push("no comparisons were executed for the required criteria")
    }
  }

  const report: VerifierReport = {
    version: 1,
    independent: true,
    generatedAt: now,
    scope: input.scope,
    authorEvidence: {
      file: input.evidenceFile,
      digest: evidenceDigest,
      entries: evidence.entries,
      ok: evidence.ok,
      ...(evidenceReason === undefined ? {} : { reason: evidenceReason }),
    },
    baseline,
    findings,
    verdict,
    ...(input.binding !== undefined ? { binding: { ...input.binding, evidenceDigest } } : {}),
    ...(input.comparisons !== undefined ? { comparisons: input.comparisons } : {}),
  }

  const reportPath = path.join(input.verifierDir, `report-${now.replace(/[:.]/g, "-")}.json`)
  mkdirSync(input.verifierDir, { recursive: true })
  assertWritableReport(reportPath, {
    evidencePath: input.evidenceFile,
    ...(input.baselineFile === undefined ? {} : { baselinePath: input.baselineFile }),
  })
  const temp = `${reportPath}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, reportPath)

  // Proving independence: the author's bytes are exactly what they were before the write.
  if (readAuthorArtifact(input.evidenceFile).digest !== evidenceDigest) {
    throw new Error("verifier disturbed the author's evidence; the report is not trustworthy")
  }
  if (baseline !== null && readAuthorArtifact(baseline.file).digest !== baseline.digest) {
    throw new Error("verifier disturbed the protected baseline; the report is not trustworthy")
  }

  return { report, reportPath }
}

/**
 * BW-095 planning half: map each bound criterion command to a reproducible
 * comparison input. The test file is the last argv token that looks like a
 * test file; criteria without a command, or whose command does not name a
 * test file, produce no comparison (they cannot be red/green verified).
 */
export function planCriterionComparisons(
  contract: TaskContract,
  baseDir: string,
  candidateDir: string,
): readonly {
  readonly criterionId: string
  readonly testPath: string
  readonly testPaths: readonly string[]
  readonly command: readonly string[]
  readonly baseDir: string
  readonly candidateDir: string
}[] {
  const plans: {
    criterionId: string
    testPath: string
    testPaths: readonly string[]
    command: readonly string[]
    baseDir: string
    candidateDir: string
  }[] = []
  for (const criterion of contract.criteria) {
    if (criterion.status === "dropped" || criterion.command === undefined) continue
    const tokens = criterion.command.trim().split(/\s+/).filter(Boolean)
    // Recheck c0551da: pin EVERY test file named in the command, in order.
    const testTokens = tokens.filter(
      (t) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(t) || t.endsWith(".test.cjs"),
    )
    if (testTokens.length === 0) continue
    plans.push({
      criterionId: criterion.id,
      testPath: testTokens[testTokens.length - 1]!,
      testPaths: testTokens,
      command: tokens,
      baseDir,
      candidateDir,
    })
  }
  return plans
}

export interface IndependentVerificationInput {
  readonly evidenceFile: string
  readonly baselineFile?: string
  readonly verifierDir: string
  readonly scope: string
  readonly contract: TaskContract
  readonly baseDir: string
  readonly candidateDir: string
  /** Separate checker budget: max comparisons executed (default 16). */
  readonly maxComparisons?: number
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly now?: string
  readonly paths?: Paths
  /**
   * Recheck2: explicit execution authority naming both trees and the actor.
   * The CLI builds this only for an APPROVED contract invoked by the operator.
   * Without it (and without pre-existing workspace trust), no comparison
   * dispatches and nothing is persisted.
   */
  readonly authority?: { readonly actor: string }
}

/**
 * BW-062/BW-063 integration: the independent checker executes BW-095
 * comparisons itself (separate context, restricted backend execution, its own
 * report in a separate directory) and only then judges. Missing baseline,
 * empty evidence, or any inconclusive/absent comparison keeps the verdict
 * `unverified`; a `regression` classification fails it.
 */
export async function runIndependentVerification(
  input: IndependentVerificationInput,
): Promise<{ readonly report: VerifierReport; readonly reportPath: string }> {
  const requiredCriterionIds = input.contract.criteria
    .filter((c) => c.required !== false && c.status !== "dropped")
    .map((c) => c.id)
  const unverifiedReport = (findings: readonly string[]) =>
    runIndependentCheck({
      evidenceFile: input.evidenceFile,
      ...(input.baselineFile !== undefined ? { baselineFile: input.baselineFile } : {}),
      verifierDir: input.verifierDir,
      scope: input.scope,
      ...(input.now !== undefined ? { now: input.now } : {}),
      comparisons: [],
      requiredCriterionIds,
      preflightFindings: findings,
      binding: {
        workspace: path.resolve(input.candidateDir),
        contractId: input.contract.id,
        contractRevision: input.contract.revision,
      },
    })
  // Recheck c0551da: a draft (unapproved) contract can never authorize
  // verification execution. Refuse BEFORE any dispatch or permission change.
  if (input.contract.approval !== "approved") {
    return unverifiedReport([
      `contract ${input.contract.id} r${input.contract.revision} is ${input.contract.approval}, not approved`,
    ])
  }
  // Preflight BEFORE dispatch (recheck c0551da): baseline must exist, parse,
  // and freeze the pinned test files with digests matching the BASE tree;
  // evidence must verify and be non-empty. Any failure = zero spawns.
  const preflight: string[] = []
  const plansAll = planCriterionComparisons(input.contract, input.baseDir, input.candidateDir)
  if (input.baselineFile === undefined || !existsSync(input.baselineFile)) {
    preflight.push("no protected baseline artifact was supplied")
  } else {
    try {
      const parsed = JSON.parse(readFileSync(input.baselineFile, "utf8")) as {
        files?: Record<string, string>
      }
      if (parsed.files === undefined || Object.keys(parsed.files).length === 0) {
        preflight.push(
          "baseline artifact does not freeze any files (expected a {files:{path:sha256}} snapshot)",
        )
      } else {
        for (const plan of plansAll) {
          for (const rel of plan.testPaths) {
            const frozen = parsed.files[rel]
            if (frozen === undefined) {
              preflight.push(`baseline does not freeze pinned test file '${rel}'`)
              continue
            }
            const baseFile = path.join(input.baseDir, rel)
            if (!existsSync(baseFile)) {
              preflight.push(`pinned test file '${rel}' is absent in the base tree`)
              continue
            }
            const actual = createHash("sha256").update(readFileSync(baseFile)).digest("hex")
            if (actual !== frozen) {
              preflight.push(`baseline digest for '${rel}' does not match the base tree`)
            }
          }
        }
      }
    } catch {
      preflight.push("baseline artifact is not valid JSON")
    }
  }
  const evidenceCheck = verifyEvidenceFile(input.evidenceFile)
  if (!evidenceCheck.ok) preflight.push(`evidence chain is not verifiable: ${evidenceCheck.reason}`)
  else if (evidenceCheck.entries === 0) preflight.push("evidence contains no entries")
  if (preflight.length > 0) return unverifiedReport(preflight)

  const maxComparisons = input.maxComparisons ?? 16
  const allPlans = plansAll
  const plans = allPlans.slice(0, maxComparisons)
  const comparisonResults: {
    criterionId: string
    classification: ComparisonClassification
    testPath: string
  }[] = []
  for (const plan of plans) {
    const cmp = await compareVerificationTrees({
      testPath: plan.testPath,
      testPaths: plan.testPaths,
      command: plan.command,
      baseDir: plan.baseDir,
      candidateDir: plan.candidateDir,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.paths !== undefined ? { paths: input.paths } : {}),
      ...(input.authority !== undefined
        ? {
            authority: {
              actor: input.authority.actor,
              baseDir: plan.baseDir,
              candidateDir: plan.candidateDir,
            },
          }
        : {}),
    })
    comparisonResults.push({
      criterionId: plan.criterionId,
      classification: cmp.classification,
      testPath: plan.testPath,
    })
  }
  const budgetExhausted = allPlans.length > plans.length
  return runIndependentCheck({
    evidenceFile: input.evidenceFile,
    ...(input.baselineFile !== undefined ? { baselineFile: input.baselineFile } : {}),
    verifierDir: input.verifierDir,
    scope: input.scope,
    ...(input.now !== undefined ? { now: input.now } : {}),
    comparisons: comparisonResults,
    requiredCriterionIds: budgetExhausted
      ? [...requiredCriterionIds, ...allPlans.slice(plans.length).map((p) => p.criterionId)]
      : requiredCriterionIds,
    binding: {
      workspace: path.resolve(input.candidateDir),
      contractId: input.contract.id,
      contractRevision: input.contract.revision,
    },
  })
}
