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
}

export interface IndependentCheckInput {
  readonly evidenceFile: string
  readonly baselineFile?: string
  readonly verifierDir: string
  readonly scope: string
  readonly now?: string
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

  // Audit BW-062: the verdict is derived from structured conditions, never from
  // finding prefixes. A valid log alone cannot establish that requirements passed.
  const verdict: VerifierReport["verdict"] =
    evidenceReason !== undefined
      ? "fail"
      : baseline === null || evidence.entries === 0
        ? "unverified"
        : "pass"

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
