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
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import {
  buildPolicy,
  canonicalPolicyPath,
  type EnforcementEvidence,
  probeEnforcement,
  validateMeasuredPolicy,
} from "./verifier-sandbox.ts"
import path from "node:path"
import { verifyEvidenceFile, evidencePrefixDigestAt } from "./security.ts"
import { captureWorkspaceTreeDigest, crossPolicyFinding } from "./workspace-digest.ts"
import { compareVerificationTrees, type ComparisonClassification } from "./verification-plan.ts"
import {
  planToComparisons,
  validateCheckPlanIntegrity,
  verifyCheckPlan,
  type CheckPlan,
} from "./check-plan.ts"
import type { TaskContract } from "../contract.ts"
import type {
  VerificationFileRole,
  VerificationSnapshotDocument,
  VerificationSnapshotFile,
  WorkspaceBaseline,
} from "./types.ts"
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
    /** R3-004 run binding: which run, which trees, which evidence range. */
    readonly runId?: string
    readonly baseDigest?: string
    readonly candidateDigest?: string
    readonly evidenceEntries?: number
    readonly evidencePrefixDigest?: string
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

/** What the verifier measured about its own execution boundary, published with the verdict. */
export interface VerifierEnforcement {
  readonly enforced: boolean
  readonly policyPath: string | undefined
  readonly policyDigest: string
  readonly mechanism: string
  readonly protectedPaths: readonly string[]
  readonly checks: readonly {
    readonly name: string
    readonly ok: boolean
    readonly detail: string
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
  /** Round 9: written with the report, not attached after it was published. */
  readonly enforcement?: VerifierEnforcement
  /** Recheck c0551da: workspace/contract this report judges (stamped at write). */
  readonly binding?: {
    readonly workspace: string
    readonly contractId: string
    readonly contractRevision: number
    readonly runId?: string
    readonly baseDigest?: string
    readonly candidateDigest?: string
    readonly evidenceEntries?: number
    readonly evidencePrefixDigest?: string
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
    ...(input.enforcement !== undefined ? { enforcement: input.enforcement } : {}),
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
/**
 * R3-002 supported freeze path: snapshot a tree's pinned/protected inputs
 * plus its whole-tree digest into the unified baseline document the verifier
 * accepts. `files` are base-drift-checked; `protected` additionally requires
 * cross-tree byte-identity (test dependencies with assertion semantics).
 */
const VERIFICATION_FILE_ROLES: readonly VerificationFileRole[] = [
  "test",
  "assertion-helper",
  "fixture",
  "runner-config",
  "implementation",
]

function isVerificationFileRole(value: unknown): value is VerificationFileRole {
  return typeof value === "string" && (VERIFICATION_FILE_ROLES as readonly string[]).includes(value)
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

function inferVerificationRole(rel: string): VerificationFileRole {
  const normalized = rel.replace(/\\/g, "/")
  const base = path.posix.basename(normalized)
  if (
    /(^|\/)(package\.json|.*\.(?:config\.[cm]?[jt]s|json))$/.test(normalized) &&
    /(?:^|\/)(package\.json|[^/]+\.config\.[^/]+|tsconfig[^/]*\.json)$/.test(normalized)
  ) {
    return "runner-config"
  }
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)) return "test"
  if (/(?:^|\/)(?:__fixtures__|fixtures?|testdata)(\/|$)/i.test(normalized)) return "fixture"
  return "assertion-helper"
}

/**
 * Convert a complete native WorkspaceBaseline into the unified verification snapshot.
 * Partial scans and missing tree digests are refused by the verifier's preflight parser.
 */
export function verificationSnapshotFromWorkspaceBaseline(
  baseline: WorkspaceBaseline,
  treeDigest: string,
  roles: Readonly<Record<string, VerificationFileRole>> = {},
): VerificationSnapshotDocument {
  if (baseline.partial === true) {
    throw new Error(
      `native baseline conversion refused: partial capture${baseline.partialReason === undefined ? "" : ` (${baseline.partialReason})`}`,
    )
  }
  if (!/^[0-9a-f]{64}$/.test(treeDigest)) {
    throw new Error("native baseline conversion refused: treeDigest is not a complete SHA-256")
  }
  const files: Record<string, VerificationSnapshotFile> = {}
  for (const [rel, digest] of Object.entries(baseline.protectedTestHashes)) {
    files[rel] = { digest, role: roles[rel] ?? inferVerificationRole(rel) }
  }
  for (const [rel, role] of Object.entries(roles)) {
    const entry = files[rel]
    if (entry === undefined) {
      throw new Error(
        `native baseline conversion refused: role declared for unfrozen file '${rel}'`,
      )
    }
    files[rel] = { ...entry, role }
  }
  const protectedPaths = Object.entries(files)
    .filter(([, entry]) => entry.role !== "implementation")
    .map(([rel]) => rel)
    .sort()
  return {
    version: 1,
    files,
    protected: protectedPaths,
    treeDigest,
  }
}

export interface ParsedVerificationSnapshot {
  readonly files: Readonly<Record<string, VerificationSnapshotFile>>
  readonly protectedPaths: readonly string[]
  readonly treeDigest: string
  readonly problems: readonly string[]
}

/**
 * Parse and structurally validate a verification snapshot. A snapshot is complete only when it
 * carries a tree digest, every entry has a digest and explicit role, roles and protected status
 * agree, and every protected entry is frozen. Native WorkspaceBaseline documents are converted
 * only when their scan is complete and a matching whole-tree digest is supplied by the caller at
 * freeze time; the parser below accepts that converted shape.
 */
export function parseVerificationSnapshot(raw: unknown): ParsedVerificationSnapshot {
  const problems: string[] = []
  const files: Record<string, VerificationSnapshotFile> = {}
  let protectedPaths: readonly string[] = []
  let treeDigest = ""
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      files,
      protectedPaths,
      treeDigest,
      problems: ["baseline artifact is not a snapshot object"],
    }
  }
  const parsed = raw as Record<string, unknown>
  if (parsed["version"] === 1 && typeof parsed["files"] === "object" && parsed["files"] !== null) {
    if (!isSha256(parsed["treeDigest"]))
      problems.push("baseline snapshot has no complete treeDigest")
    else treeDigest = parsed["treeDigest"]
    if (!Array.isArray(parsed["protected"])) {
      problems.push("baseline snapshot protected list is missing")
    } else {
      protectedPaths = parsed["protected"].filter(
        (entry): entry is string => typeof entry === "string",
      )
      if (protectedPaths.length !== parsed["protected"].length) {
        problems.push("baseline snapshot protected list contains a non-string entry")
      }
    }
    for (const [rel, entry] of Object.entries(parsed["files"] as Record<string, unknown>)) {
      if (typeof entry !== "object" || entry === null) {
        problems.push(`baseline file '${rel}' has no explicit role/digest entry`)
        continue
      }
      const record = entry as Record<string, unknown>
      if (!isSha256(record["digest"])) {
        problems.push(`baseline file '${rel}' has no complete SHA-256 digest`)
        continue
      }
      if (!isVerificationFileRole(record["role"])) {
        problems.push(`baseline file '${rel}' has no explicit valid role`)
        continue
      }
      files[rel] = { digest: record["digest"], role: record["role"] }
    }
  } else if (
    typeof parsed["protectedTestHashes"] === "object" &&
    parsed["protectedTestHashes"] !== null
  ) {
    // Legacy native WorkspaceBaseline documents carry digests but no whole-tree digest or roles.
    // Convert digests deterministically; preflight still requires a complete current treeDigest
    // match before dispatch, and the conversion below assigns test/runner roles by path. Callers
    // that need explicit implementation roles should use freezeVerificationSnapshot/roles.
    if (!isSha256(parsed["treeDigest"])) {
      problems.push("native WorkspaceBaseline snapshot has no complete treeDigest")
    } else {
      treeDigest = parsed["treeDigest"]
    }
    for (const [rel, digest] of Object.entries(
      parsed["protectedTestHashes"] as Record<string, unknown>,
    )) {
      if (!isSha256(digest)) {
        problems.push(`baseline file '${rel}' has no complete SHA-256 digest`)
        continue
      }
      files[rel] = { digest, role: inferVerificationRole(rel) }
    }
    protectedPaths = Object.keys(files).sort()
    if (parsed["partial"] === true) problems.push("baseline snapshot is partial")
  } else if (typeof parsed["files"] === "object" && parsed["files"] !== null) {
    // Legacy verification freeze shape: {files:{path:sha256}, protected?, treeDigest?}. Convert
    // complete digests to role-typed entries; roles are inferred deterministically and validated
    // against protected status below. New freezes should use the explicit v1 role map.
    if (!isSha256(parsed["treeDigest"]))
      problems.push("baseline snapshot has no complete treeDigest")
    else treeDigest = parsed["treeDigest"]
    if (Array.isArray(parsed["protected"])) {
      protectedPaths = parsed["protected"].filter(
        (entry): entry is string => typeof entry === "string",
      )
    }
    for (const [rel, digest] of Object.entries(parsed["files"] as Record<string, unknown>)) {
      if (!isSha256(digest)) {
        problems.push(`baseline file '${rel}' has no complete SHA-256 digest`)
        continue
      }
      const inferred = inferVerificationRole(rel)
      files[rel] = { digest, role: inferred }
    }
    if (parsed["partial"] === true) problems.push("baseline snapshot is partial")
  } else {
    problems.push("baseline artifact is not a supported verification snapshot")
  }
  const protectedSet = new Set(protectedPaths)
  for (const rel of protectedSet) {
    const entry = files[rel]
    if (entry === undefined) {
      problems.push(`protected baseline entry '${rel}' is absent from the frozen file map`)
    } else if (entry.role === "implementation") {
      problems.push(`protected baseline entry '${rel}' is classified as implementation`)
    }
  }
  for (const [rel, entry] of Object.entries(files)) {
    if (entry.role !== "implementation" && !protectedSet.has(rel)) {
      problems.push(`baseline file '${rel}' with role '${entry.role}' is not listed as protected`)
    }
    if (entry.role === "implementation" && protectedSet.has(rel)) {
      problems.push(`implementation baseline file '${rel}' cannot also be protected`)
    }
  }
  if (parsed["partial"] === true && !problems.some((problem) => problem.includes("partial"))) {
    problems.push("baseline snapshot is partial")
  }
  return { files, protectedPaths: [...protectedPaths].sort(), treeDigest, problems }
}

export function freezeVerificationSnapshot(
  dir: string,
  filesToFreeze: readonly string[],
  protectedPaths: readonly string[] = [],
  roles: Readonly<Record<string, VerificationFileRole>> = {},
): VerificationSnapshotDocument {
  const files: Record<string, VerificationSnapshotFile> = {}
  const missing: string[] = []
  for (const rel of filesToFreeze) {
    const full = path.join(dir, rel)
    // R3-002 (round-2): silently omitting a missing declared file produced a
    // snapshot that looked complete. A freeze that cannot read what it was
    // asked to freeze is not a freeze.
    if (!existsSync(full)) {
      missing.push(rel)
      continue
    }
    const role = roles[rel] ?? inferVerificationRole(rel)
    files[rel] = {
      digest: createHash("sha256").update(readFileSync(full)).digest("hex"),
      role,
    }
  }
  if (missing.length > 0) {
    throw new Error(`freeze refused: declared file(s) missing from the tree: ${missing.join(", ")}`)
  }
  const unfrozenProtected = [...new Set(protectedPaths)].filter((rel) => files[rel] === undefined)
  if (unfrozenProtected.length > 0) {
    throw new Error(
      `freeze refused: protected file(s) absent from the frozen file map: ${unfrozenProtected.join(", ")}`,
    )
  }
  for (const rel of protectedPaths) {
    if (files[rel]?.role === "implementation") {
      throw new Error(`freeze refused: protected file '${rel}' cannot have the implementation role`)
    }
  }
  const tree = captureWorkspaceTreeDigest(dir)
  if (tree.digest === undefined) {
    throw new Error(`freeze refused: incomplete tree scan (${tree.reason ?? "no digest"})`)
  }
  return {
    version: 1,
    files,
    protected: [...protectedPaths].sort(),
    treeDigest: tree.digest,
  }
}

/**
 * R3-002 (round-1): derive the protected test-dependency closure — the
 * static relative-import graph rooted at the pinned test files. Bounded
 * (depth + fanout), cycle-safe, extension-resolving. Dynamic or unresolved
 * specifiers are reported as uncertain rather than silently dropped.
 * The verifier intersects this closure with the baseline's declared
 * protected list and the approved contract scope: dependencies inside the
 * approved change scope are the implementation under verification; those
 * outside it (assertion helpers, fixtures) must stay byte-identical.
 */
export function deriveTestDependencyClosure(
  treeDir: string,
  testPaths: readonly string[],
): { files: string[]; uncertain: string[] } {
  const found = new Set<string>()
  const uncertain: string[] = []
  const queue: Array<{ rel: string; depth: number }> = testPaths.map((rel) => ({ rel, depth: 0 }))
  const seen = new Set<string>()
  const MAX_FILES = 256
  const MAX_DEPTH = 8
  const exts = [
    "",
    ".json",
    ".cjs",
    ".js",
    ".mjs",
    ".ts",
    ".mts",
    "/index.cjs",
    "/index.js",
    "/index.mjs",
    "/index.ts",
    "/index.json",
  ]
  while (queue.length > 0) {
    // R3-002 (round-2): a truncated traversal is uncertainty, not a complete
    // closure. Silently stopping at a cap would let unvisited dependencies be
    // treated as unprotected.
    if (found.size >= MAX_FILES) {
      uncertain.push(`closure size limit ${MAX_FILES} reached; dependency list is truncated`)
      break
    }
    const { rel, depth } = queue.shift()!
    if (seen.has(rel)) continue
    seen.add(rel)
    const full = path.join(treeDir, rel)
    if (!existsSync(full)) continue
    let text: string
    try {
      text = readFileSync(full, "utf8")
    } catch {
      uncertain.push(`${rel}: unreadable while collecting dependencies`)
      continue
    }
    // Complete-call accounting (R3-002 round 18): every require/import/readFile* call must either
    // resolve to a dependency with its correct anchor or produce uncertainty. Nothing is deleted
    // from consideration before its complete first argument is understood. Dependencies are keyed
    // by (anchor, spec) so identical literal strings with different anchors stay distinct.
    const specs = new Map<string, string>()
    const addSpec = (kind: string, spec: string) => specs.set(`${kind}\0${spec}`, kind)
    const firstArgText = (text: string, openParen: number): string => {
      // Return the first-argument source of a call starting at its '(' index, tracking nesting,
      // strings and template literals so commas inside them do not split early.
      let depth = 0
      let quote = ""
      let start = openParen + 1
      for (let i = openParen; i < text.length; i += 1) {
        const ch = text[i]!
        if (quote) {
          if (ch === "\\") {
            i += 1
            continue
          }
          if (ch === quote) quote = ""
          continue
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch
          continue
        }
        if (ch === "(" || ch === "[" || ch === "{") depth += 1
        else if (ch === ")" || ch === "]" || ch === "}") {
          depth -= 1
          if (depth <= 0) return text.slice(start, i)
        } else if (ch === "," && depth === 1) {
          return text.slice(start, i)
        }
      }
      return text.slice(start)
    }
    const literalValue = (arg: string): string | undefined => {
      const t = arg.trim()
      const m = /^["']([^"']*)["']$/.exec(t)
      return m ? m[1]! : undefined
    }
    const callRe = /(require|import|readFileSync|readFile)(\s*)\(/g
    for (const m of text.matchAll(callRe)) {
      const callee = m[1]!
      const openParen = m.index + callee.length + m[2]!.length
      const arg = firstArgText(text, openParen).trim()
      const lit = literalValue(arg)
      if (callee === "require" || callee === "import") {
        if (lit !== undefined) {
          addSpec(callee === "require" ? "require" : "dynamic-import", lit)
          continue
        }
        // Quote-prefixed concatenations, identifiers, templates, member access: all uncertainty.
        uncertain.push(`${rel}: computed ${callee} specifier`)
        continue
      }
      // readFileSync / readFile
      if (lit !== undefined) {
        addSpec("fixture-cwd", lit)
        continue
      }
      const join_m = /^path\.join\(\s*(.*)\)\s*$/.exec(arg)
      if (join_m) {
        const parts = join_m[1]!.split(",").map((part) => part.trim())
        const hasDirname = parts.length > 0 && parts[0] === "__dirname"
        const litParts = (hasDirname ? parts.slice(1) : parts).map(literalValue)
        if (litParts.every((v) => v !== undefined)) {
          addSpec(hasDirname ? "fixture-dirname" : "fixture-cwd", litParts.join("/"))
          continue
        }
        uncertain.push(`${rel}: computed path.join file read`)
        continue
      }
      uncertain.push(`${rel}: variable-backed file read`)
    }
    // Static import/export specifiers (not call expressions), independent of spacing:
    //   import {x} from "./m" | import{x}from"./m" | import {x}from"./m" | import "./m" | import"./m"
    //   export {x} from "./m" | export{x}from"./m" | import * as ns from "./m"
    for (const m of text.matchAll(
      /(?:^|[;\n}\s])(?:import|export)\s*(?:\{[^}]*\}|\*\s*as\s*[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\s*from\s*["']([^"']+)["']/g,
    )) {
      addSpec("import", m[1]!)
    }
    // Side-effect imports, any spacing: import "./m" / import"./m"
    for (const m of text.matchAll(/(?:^|[;\n}\s])import\s*["']([^"']+)["']/g)) {
      addSpec("import", m[1]!)
    }
    for (const key of specs.keys()) {
      const sep = key.indexOf("\0")
      const kind = key.slice(0, sep)
      const spec = key.slice(sep + 1)
      const isFixture = kind.startsWith("fixture")
      // Bare module specifiers (node:, package names) are not tree inputs. Fixture loads are.
      if (!spec.startsWith(".") && !isFixture) continue
      let baseRel: string
      if (kind === "fixture-dirname") {
        baseRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
      } else if (kind === "fixture-cwd") {
        // Process-cwd relative: the workload cwd is the tree root.
        baseRel = path.posix.normalize(spec.replace(/^\.\//, ""))
      } else {
        const effectiveSpec = spec.startsWith(".") ? spec : `./${spec}`
        baseRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), effectiveSpec))
      }
      if (path.posix.isAbsolute(baseRel) || path.isAbsolute(spec)) {
        // Absolute paths outside the tree (e.g. a disposable writable control in tmp) are not
        // acceptance inputs; skip them rather than refusing. Tree-escaping RELATIVE loads refuse.
        continue
      }
      if (baseRel.startsWith("../") || baseRel === "..") {
        uncertain.push(`${rel}: '${spec}' resolves outside the tree`)
        continue
      }
      // Faithful resolution: collect EVERY candidate the runtime might pick. Stopping at the
      // first existing extension can silently select a different file than the runtime loads.
      // Ambiguity (more than one existing candidate) is uncertainty, not a guess.
      const candidates: string[] = []
      for (const ext of exts) {
        const cand = ext === "" ? baseRel : `${baseRel}${ext}`
        if (existsSync(path.join(treeDir, cand))) candidates.push(cand)
      }
      if (candidates.length > 1) {
        uncertain.push(
          `${rel}: ambiguous extensionless resolution for '${spec}' (${candidates.join(", ")}); runtime choice cannot be established`,
        )
        continue
      }
      const resolved = candidates[0]
      if (resolved === undefined) {
        uncertain.push(`${rel}: unresolved '${spec}'`)
        continue
      }
      found.add(resolved)
      if (depth < MAX_DEPTH) queue.push({ rel: resolved, depth: depth + 1 })
      else uncertain.push(`${resolved}: dependency depth limit ${MAX_DEPTH} reached`)
    }
  }
  return { files: [...found].sort(), uncertain }
}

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
  /** R01/C14: contract-only plans declare no expected cases. */
  readonly caseIds: readonly string[]
}[] {
  const plans: {
    criterionId: string
    testPath: string
    testPaths: readonly string[]
    command: readonly string[]
    baseDir: string
    candidateDir: string
    caseIds: readonly string[]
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
      caseIds: [],
    })
  }
  return plans
}

/**
 * R3-004 (round-2): membership, not just length. A sealed prefix digest can
 * match while containing only another run's entries. Every entry a run writes
 * carries `call.sessionID = runId`, and a run seals a `proof_binding` anchor
 * for its final tree, so the selected run must have attributable entries —
 * including that anchor — inside the sealed range.
 */
export function evidencePrefixAttribution(
  evidenceFile: string,
  entries: number,
  runId: string,
): { readonly attributed: number; readonly anchor: boolean } | undefined {
  try {
    const lines = readFileSync(evidenceFile, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
    if (lines.length < entries || entries <= 0) return undefined
    let attributed = 0
    let anchor = false
    for (const line of lines.slice(0, entries)) {
      let entry: { call?: { sessionID?: unknown; tool?: unknown } }
      try {
        entry = JSON.parse(line) as { call?: { sessionID?: unknown; tool?: unknown } }
      } catch {
        return undefined
      }
      if (entry.call?.sessionID !== runId) continue
      attributed += 1
      if (entry.call.tool === "proof_binding") anchor = true
    }
    return { attributed, anchor }
  } catch {
    return undefined
  }
}

export interface IndependentVerificationInput {
  readonly evidenceFile: string
  readonly baselineFile?: string
  readonly verifierDir: string
  readonly scope: string
  readonly contract: TaskContract
  readonly baseDir: string
  readonly candidateDir: string
  /**
   * R3-004: the run this verification judges. When supplied, preflight
   * requires the run record to match workspace + contract revision, the
   * candidate tree digest to equal the run's sealed final tree, and the
   * evidence prefix to equal the run's sealed range — before any dispatch.
   * When absent, the report is written unbound and never attaches to a run.
   */
  readonly runBinding?: {
    readonly runId: string
    readonly workspace: string
    readonly contractId: string
    readonly contractRevision: number
    /**
     * R3-004 (round-2): optional in the type only so a caller can be refused
     * at RUNTIME when a run has no final tree; preflight rejects absence.
     */
    readonly finalTreeDigest?: string
    readonly evidenceEntries: number
    readonly evidencePrefixDigest: string
  }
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
  /**
   * R3-001 (round-2): what the execution backend can actually ENFORCE.
   *
   * `protectedWritePrevention` is the only field that matters for
   * acceptance: it must be true only when the backend can prevent a spawned
   * comparison from writing the author's evidence, the frozen baseline or the
   * pinned tests. The local command backend cannot (no OS sandbox), so
   * acceptance-capable verification fails closed there with zero dispatch.
   * A `diagnostic` run may still execute comparisons, but its verdict is
   * capped at `unverified` and never attaches as an acceptance pass.
   */
  readonly capability?: VerifierCapability
  /**
   * Test-only: simulate a host where the native policy cannot be enforced, so the refusal path is
   * exercisable on a capable machine. It can only make the verifier more restrictive; it never
   * enables execution.
   */
  /**
   * Test-only: simulate the measured policy file changing after measurement
   * and before dispatch. It makes the production path more restrictive only;
   * it never enables execution. The changed bytes must be refused.
   */
  readonly simulatePolicyMutationAfterMeasurement?: boolean
  readonly simulateUnenforceableHost?: boolean
  readonly mode?: "acceptance" | "diagnostic"
  /**
   * BW-095 production path: an explicit check plan (declared + generated
   * checks with pinned test bytes). When supplied, the verifier revalidates
   * the pins against BOTH trees before dispatch and compares exactly those
   * planned checks — a weakened generated test is refused, not compared.
   */
  readonly checkPlan?: CheckPlan
}

export interface VerifierCapability {
  /** Backend/mechanism name, stamped on every report for audit. */
  readonly source: string
  /** True only when writes by the spawned comparison are PREVENTED, not merely detected. */
  readonly protectedWritePrevention: boolean
  readonly osIsolation: boolean
}

/** The shipped local backend: detection (digests) but no enforced separation. */
export function localVerifierCapability(): VerifierCapability {
  return {
    source: "local-command-backend",
    protectedWritePrevention: false,
    osIsolation: false,
  }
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
  // R3-004: tree digests captured BEFORE any dispatch (also proves the trees
  // did not change under us — post-run revalidation happens in the report).
  const baseTreeCapture = captureWorkspaceTreeDigest(input.baseDir)
  const candidateTreeCapture = captureWorkspaceTreeDigest(input.candidateDir)
  const baseTreeDigest = baseTreeCapture.digest
  const candidateTreeDigest = candidateTreeCapture.digest
  // R07: comparing snapshots taken under different scan policies is refused
  // explicitly rather than surfacing as an unexplained digest mismatch.
  const policyMismatch =
    baseTreeDigest !== undefined && candidateTreeDigest !== undefined
      ? crossPolicyFinding(baseTreeCapture, candidateTreeCapture)
      : undefined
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
        ...(input.runBinding !== undefined
          ? {
              runId: input.runBinding.runId,
              ...(baseTreeDigest !== undefined ? { baseDigest: baseTreeDigest } : {}),
              ...(candidateTreeDigest !== undefined
                ? { candidateDigest: candidateTreeDigest }
                : {}),
              evidenceEntries: input.runBinding.evidenceEntries,
              evidencePrefixDigest: input.runBinding.evidencePrefixDigest,
            }
          : {}),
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
  if (policyMismatch !== undefined) preflight.push(policyMismatch)
  let frozenProtectedPaths: readonly string[] = []
  let frozenRoles: Readonly<Record<string, VerificationFileRole>> = {}
  // BW-095: an explicit check plan is the authority for which checks are
  // compared, and its pins must hold in BOTH trees before any dispatch.
  if (input.checkPlan !== undefined) {
    if (input.checkPlan.contractId !== input.contract.id) {
      preflight.push("check plan belongs to a different contract")
    }
    if (input.checkPlan.contractRevision !== input.contract.revision) {
      preflight.push("check plan was built for a different contract revision")
    }
    // R3-003 (round-3): the plan itself must be the approved plan — membership,
    // commands, provenance, pins and complete accounting — validated BEFORE any
    // dispatch so a substituted or malformed plan can never run.
    const integrity = validateCheckPlanIntegrity(input.checkPlan, input.contract)
    for (const finding of integrity.findings) preflight.push(`check plan: ${finding}`)
    for (const tree of [input.baseDir, input.candidateDir]) {
      const drift = verifyCheckPlan(input.checkPlan, tree)
      for (const finding of drift.findings) preflight.push(`check plan (${tree}): ${finding}`)
    }
  }
  const plansAll =
    input.checkPlan !== undefined && input.checkPlan.checks.length > 0
      ? planToComparisons(input.checkPlan, input.baseDir, input.candidateDir)
      : planCriterionComparisons(input.contract, input.baseDir, input.candidateDir)
  if (input.baselineFile === undefined || !existsSync(input.baselineFile)) {
    preflight.push("no protected baseline artifact was supplied")
  } else {
    try {
      // R3-002 complete snapshot: parse structural validity first, then validate every frozen
      // identity against the BASE tree. A missing treeDigest, missing role, protected entry absent
      // from files, or partial scan refuses before dispatch.
      const parsed = parseVerificationSnapshot(
        JSON.parse(readFileSync(input.baselineFile, "utf8")) as unknown,
      )
      const frozenFiles = parsed.files
      frozenProtectedPaths = parsed.protectedPaths
      frozenRoles = Object.fromEntries(
        Object.entries(frozenFiles).map(([rel, entry]) => [rel, entry.role]),
      )
      for (const problem of parsed.problems) preflight.push(problem)
      if (Object.keys(frozenFiles).length === 0) {
        preflight.push(
          "baseline artifact does not freeze any files (expected a complete verification snapshot or a converted native WorkspaceBaseline)",
        )
      } else {
        const currentTree = captureWorkspaceTreeDigest(input.baseDir)
        if (currentTree.digest === undefined) {
          preflight.push(`baseline tree scan is incomplete (${currentTree.reason ?? "no digest"})`)
        } else if (parsed.treeDigest !== currentTree.digest) {
          preflight.push(
            "baseline treeDigest does not match the base tree (base drift since freeze)",
          )
        }
        for (const plan of plansAll) {
          for (const rel of plan.testPaths) {
            const frozen = frozenFiles[rel]
            if (frozen === undefined) {
              preflight.push(`baseline does not freeze pinned test file '${rel}'`)
              continue
            }
            if (frozen.role !== "test") {
              preflight.push(`pinned test file '${rel}' has role '${frozen.role}', not 'test'`)
            }
            const baseFile = path.join(input.baseDir, rel)
            if (!existsSync(baseFile)) {
              preflight.push(`pinned test file '${rel}' is absent in the base tree`)
              continue
            }
            const actual = createHash("sha256").update(readFileSync(baseFile)).digest("hex")
            if (actual !== frozen.digest) {
              preflight.push(`baseline digest for '${rel}' does not match the base tree`)
            }
          }
        }
        // EVERY declared frozen file must match the base tree — a partial/stale snapshot that
        // silently omits drifted inputs is not a frozen baseline.
        for (const [rel, frozen] of Object.entries(frozenFiles)) {
          const baseFile = path.join(input.baseDir, rel)
          if (!existsSync(baseFile)) {
            preflight.push(`declared baseline file '${rel}' is absent in the base tree`)
            continue
          }
          const actual = createHash("sha256").update(readFileSync(baseFile)).digest("hex")
          if (actual !== frozen.digest) {
            preflight.push(
              `baseline digest for declared file '${rel}' does not match the base tree`,
            )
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
  // R3-001 (round-2): acceptance-capable execution requires a backend that
  // can PREVENT writes to author evidence / frozen baseline / pinned tests.
  // The shipped local backend cannot; failing closed here is the honest
  // state (T062-01 remains unproven), and a diagnostic run may still execute
  // comparisons whose verdict can never be a pass.
  const diagnosticOnly = input.mode === "diagnostic"
  // R3-004 (round-1 tightening): an unbound verification can produce
  // diagnostic comparisons but can NEVER earn an acceptance pass. Without a
  // selected run there is nothing to attribute the verdict to.
  if (input.runBinding === undefined) {
    preflight.push(
      "no run binding supplied: verification without a selected run cannot produce an acceptance verdict",
    )
  }
  // R3-004: run binding — the verification must judge THIS run on THIS tree
  // with THIS run's evidence range. A later edit, another project's run, or
  // a merely nonempty shared ledger can never earn the verdict.
  if (input.runBinding !== undefined) {
    const rb = input.runBinding
    if (path.resolve(rb.workspace) !== path.resolve(input.candidateDir)) {
      preflight.push("run binding workspace does not match the candidate tree")
    }
    if (rb.contractId !== input.contract.id || rb.contractRevision !== input.contract.revision) {
      preflight.push("run binding contract revision does not match the active contract")
    }
    const finalDigest = typeof rb.finalTreeDigest === "string" ? rb.finalTreeDigest.trim() : ""
    if (finalDigest === "") {
      preflight.push("run binding has no final tree digest; the recorded run cannot be attributed")
    } else if (finalDigest !== candidateTreeDigest) {
      preflight.push(
        "candidate tree has changed since the run ended (final tree digest mismatch); verification judges the recorded run, not later state",
      )
    }
    const prefix = evidencePrefixDigestAt(input.evidenceFile, rb.evidenceEntries)
    if (prefix === undefined || prefix !== rb.evidencePrefixDigest) {
      preflight.push("evidence does not contain the run's sealed evidence range")
    } else {
      // R3-004 (round-2): a correctly sized, correctly hashed prefix can still
      // hold only another run's entries. Require attributable entries for THIS
      // run and its proof anchor inside the sealed range.
      const attribution = evidencePrefixAttribution(
        input.evidenceFile,
        rb.evidenceEntries,
        rb.runId,
      )
      if (attribution === undefined) {
        preflight.push("the sealed evidence range could not be parsed for run attribution")
      } else if (attribution.attributed === 0) {
        preflight.push(
          `the sealed evidence range contains no entry attributable to run '${rb.runId}'`,
        )
      } else if (!attribution.anchor) {
        preflight.push(`the sealed evidence range contains no proof anchor for run '${rb.runId}'`)
      }
    }
  }
  // R3-002 (round-1): derive the protected test-dependency closure BEFORE
  // the preflight return so closure uncertainty blocks dispatch. Derive it in BOTH trees:
  // a candidate-only dependency is a changed test surface, not an implementation detail.
  const allTestPaths = plansAll.flatMap((p) => p.testPaths)
  const baseClosure = deriveTestDependencyClosure(input.baseDir, allTestPaths)
  const candidateClosure = deriveTestDependencyClosure(input.candidateDir, allTestPaths)
  const derivedClosure = {
    files: [...new Set([...baseClosure.files, ...candidateClosure.files])].sort(),
    uncertain: [
      ...baseClosure.uncertain,
      ...candidateClosure.uncertain.map((u) => `candidate: ${u}`),
    ],
  }
  if (derivedClosure.uncertain.length > 0) {
    preflight.push(
      `test-dependency closure is uncertain: ${derivedClosure.uncertain.slice(0, 3).join("; ")}`,
    )
  }
  // R3-002 completeness: EVERY discovered dependency in either tree must have a frozen identity
  // and role. A shared helper imported by both trees is not exempt merely because it is not
  // candidate-only; omission from the snapshot is a refusal, not an implicit implementation role.
  const candidateOnlyClosure = candidateClosure.files.filter(
    (rel) => !baseClosure.files.includes(rel),
  )
  for (const rel of derivedClosure.files) {
    if (frozenRoles[rel] === undefined) {
      const only = candidateOnlyClosure.includes(rel) ? "candidate-only " : ""
      preflight.push(`${only}test dependency has no frozen role: ${rel}`)
    }
  }
  // Runner configuration coverage: package.json (and tsconfig variants) in either tree are
  // acceptance inputs. When present they must be frozen as runner-config; omission refuses.
  // Config files NAMED BY THE ACTUAL COMMAND (e.g. --config jest.config.cjs) are covered too.
  const commandNamedConfigs = new Set<string>()
  for (const plan of plansAll) {
    const tokens = plan.command ?? []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!
      if (token === "--config" && tokens[i + 1] !== undefined)
        commandNamedConfigs.add(tokens[i + 1]!)
      else if (token.startsWith("--config="))
        commandNamedConfigs.add(token.slice("--config=".length))
      else if (/(?:^|\/)[^/\s]+\.(?:config\.[cm]?[jt]sx?|json)$/.test(token))
        commandNamedConfigs.add(token)
    }
  }
  for (const rel of new Set([
    "package.json",
    "tsconfig.json",
    "tsconfig.base.json",
    ...commandNamedConfigs,
  ])) {
    const inBase = existsSync(path.join(input.baseDir, rel))
    const inCandidate = existsSync(path.join(input.candidateDir, rel))
    if ((inBase || inCandidate) && frozenRoles[rel] !== "runner-config") {
      preflight.push(
        `runner configuration '${rel}' is present but has no frozen runner-config role (found: ${frozenRoles[rel] ?? "unfrozen"})`,
      )
    }
  }
  if (preflight.length > 0) return unverifiedReport(preflight)

  const maxComparisons = input.maxComparisons ?? 16
  const allPlans = plansAll
  // R3-002: role decides protection. Frozen protected/test/helper/fixture/runner entries are
  // never subtracted because they appear in allowedPaths. Only a derived closure file with an
  // explicit frozen `implementation` role may change between trees; every other derived file is
  // protected in both trees, including editable assertion helpers.
  const implementationChanged = new Set<string>()
  for (const rel of derivedClosure.files) {
    if (frozenRoles[rel] !== "implementation") continue
    const b = path.join(input.baseDir, rel)
    const c = path.join(input.candidateDir, rel)
    const bd = existsSync(b)
      ? createHash("sha256").update(readFileSync(b)).digest("hex")
      : undefined
    const cd = existsSync(c)
      ? createHash("sha256").update(readFileSync(c)).digest("hex")
      : undefined
    if (bd !== cd) implementationChanged.add(rel)
  }
  const effectiveProtected: string[] = [
    ...new Set([
      ...frozenProtectedPaths,
      ...derivedClosure.files.filter((rel) => frozenRoles[rel] !== "implementation"),
    ]),
  ].sort()
  // Consistency: a file declared implementation in the snapshot must actually be the thing that
  // changed, and no protected/helper file may masquerade as implementation-changed. The set is
  // computed above from frozen roles; assert it contains no protected path.
  for (const rel of implementationChanged) {
    if (effectiveProtected.includes(rel)) {
      preflight.push(`implementation-changed file '${rel}' is also in the protected set`)
    }
  }
  if (preflight.length > 0) return unverifiedReport(preflight)

  const comparisonResults: {
    criterionId: string
    classification: ComparisonClassification
    testPath: string
  }[] = []
  const plans = allPlans.slice(0, maxComparisons)
  // R3-001 (round 8): ONE policy for the whole run. It is built over the full protected set - author
  // evidence, frozen baseline, the derived dependency closure, and every plan's tests in both trees -
  // and probed before any dispatch. The comparison executes under these exact bytes, so the digest
  // describes the policy that ran rather than a second file built beside it.
  const resolveTarget = (target: string, dir: string) =>
    path.isAbsolute(target) ? target : path.join(dir, target)
  const isolationTargets = [
    input.evidenceFile,
    ...(input.baselineFile !== undefined ? [input.baselineFile] : []),
    ...effectiveProtected.map((target) => resolveTarget(target, input.baseDir)),
    ...effectiveProtected.map((target) => resolveTarget(target, input.candidateDir)),
    ...plans.flatMap((plan) => [
      ...plan.testPaths.map((target) => resolveTarget(target, plan.baseDir)),
      ...plan.testPaths.map((target) => resolveTarget(target, plan.candidateDir)),
    ]),
  ].filter((target) => target.trim() !== "")
  let evidence: EnforcementEvidence | undefined
  let confinementScratch: string | undefined
  let confinementPolicy: string | undefined
  if (isolationTargets.length > 0 && input.simulateUnenforceableHost !== true) {
    try {
      // Private per-verification storage: a shared path could be swapped between the probe and the
      // workload, changing the boundary without changing the digest we recorded.
      mkdirSync(input.verifierDir, { recursive: true })
      const scratchRoot = mkdtempSync(path.join(input.verifierDir, "confinement-"))
      // Seatbelt matches literal paths, so the canary must be named exactly as the policy names it.
      const scratch = realpathSync(scratchRoot)
      confinementPolicy = path.join(scratch, "verifier-native.sb")
      const canary = {
        protectedFile: path.join(scratch, "policy-canary.jsonl"),
        scratchFile: path.join(scratch, "policy-scratch.txt"),
      }
      const measuredPolicyContent = buildPolicy([
        ...isolationTargets.map((target) => canonicalPolicyPath(target).path),
        canonicalPolicyPath(canary.protectedFile).path,
      ])
      writeFileSync(confinementPolicy, measuredPolicyContent)
      const measured = probeEnforcement(isolationTargets, {
        policyPath: confinementPolicy,
        policyContent: measuredPolicyContent,
        canary,
      })
      if (measured.enforced) {
        evidence = measured
        confinementScratch = scratch
        if (input.simulatePolicyMutationAfterMeasurement === true) {
          // Controlled test-only identity change after measurement. Mutate the retained measured
          // bytes (the value later passed to sandbox-exec -p), not merely the persisted copy. The
          // production continuity check must refuse before any workload dispatch.
          evidence = {
            ...measured,
            policyContent: `${measured.policyContent}\n; continuity-mutation\n`,
          }
          writeFileSync(confinementPolicy, evidence.policyContent ?? "")
        }
      }
    } catch {
      evidence = undefined
      confinementPolicy = undefined
    }
  }
  const policyContinuity =
    evidence !== undefined && confinementPolicy !== undefined
      ? validateMeasuredPolicy(confinementPolicy, evidence)
      : undefined
  if (policyContinuity?.ok === false) {
    return unverifiedReport([
      `measured verifier policy identity is no longer current before dispatch: ${policyContinuity.reason}; acceptance refused with zero workload dispatch`,
    ])
  }
  // A caller-declared capability is never a substitute for measured enforcement: it can name a
  // backend, but only the probe can establish that the policy held.
  const capability =
    evidence !== undefined
      ? { source: "seatbelt-native", protectedWritePrevention: true, osIsolation: true }
      : input.simulateUnenforceableHost === true
        ? localVerifierCapability()
        : (input.capability ?? localVerifierCapability())
  if (!capability.protectedWritePrevention && !diagnosticOnly) {
    return unverifiedReport([
      `restricted verifier backend '${capability.source}' cannot enforce protection of author evidence, the frozen baseline or pinned tests; acceptance-capable verification refused with zero dispatch (T062-01 unproven)`,
    ])
  }
  // Round 9: this used to push onto `preflight` after the last preflight return, so it was discarded.
  // A declaration with no measurement is now an explicit refusal, not a note nobody reads.
  if (
    evidence === undefined &&
    input.simulateUnenforceableHost !== true &&
    input.capability?.protectedWritePrevention === true
  ) {
    return unverifiedReport([
      ...preflight,
      "caller-declared verifier capability was not corroborated by any measured enforcement; acceptance cannot be earned on a declaration",
    ])
  }

  for (const plan of plans) {
    const cmp = await compareVerificationTrees({
      testPath: plan.testPath,
      testPaths: plan.testPaths,
      ...(plan.caseIds !== undefined && plan.caseIds.length > 0
        ? { expectedCaseIds: plan.caseIds }
        : {}),
      // R3-002: explicitly protected inputs (helpers/fixtures/config declared
      // in the baseline) require byte-identity across trees. Files merely
      // present in the frozen snapshot are base-drift-checked only — the
      // implementation under verification may legitimately change.
      protectedPaths: effectiveProtected.filter((p) => !plan.testPaths.includes(p)),
      command: plan.command,
      // R4-020: bounded repeats through the production verification path.
      candidateRepeats: 2,
      baseDir: plan.baseDir,
      candidateDir: plan.candidateDir,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.paths !== undefined ? { paths: input.paths } : {}),
      ...(evidence !== undefined &&
      confinementScratch !== undefined &&
      confinementPolicy !== undefined
        ? {
            confinement: {
              protectedTargets: isolationTargets,
              scratchDir: confinementScratch,
              policyPath: confinementPolicy,
              evidence,
            },
          }
        : {}),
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
  // R3-001 isolation revalidation: tree digests captured BEFORE dispatch
  // (above) are compared AFTER all comparisons. Any drift — by the checker
  // or anything it spawned — voids the verdict to unverified and is named.
  const postFindings: string[] = []
  const baseAfter = captureWorkspaceTreeDigest(input.baseDir).digest
  const candidateAfter = captureWorkspaceTreeDigest(input.candidateDir).digest
  if (baseTreeDigest !== undefined && baseAfter !== baseTreeDigest) {
    postFindings.push("base tree changed during verification (digest mismatch after dispatch)")
  }
  if (candidateTreeDigest !== undefined && candidateAfter !== candidateTreeDigest) {
    postFindings.push("candidate tree changed during verification (digest mismatch after dispatch)")
  }
  if (diagnosticOnly) {
    postFindings.push(
      capability.protectedWritePrevention
        ? "diagnostic comparison only: this run was requested as diagnostic and cannot earn an acceptance pass"
        : `diagnostic comparison only: backend '${capability.source}' cannot enforce protected-artifact separation, so this report can never earn an acceptance pass (T062-01 unproven)`,
    )
  }
  const checked = runIndependentCheck({
    evidenceFile: input.evidenceFile,
    ...(input.baselineFile !== undefined ? { baselineFile: input.baselineFile } : {}),
    verifierDir: input.verifierDir,
    scope: input.scope,
    ...(input.now !== undefined ? { now: input.now } : {}),
    comparisons: comparisonResults,
    ...(postFindings.length > 0 ? { preflightFindings: postFindings } : {}),
    ...(evidence !== undefined
      ? {
          enforcement: {
            enforced: evidence.enforced,
            policyPath: confinementPolicy,
            policyDigest: evidence.policyDigest,
            mechanism: evidence.mechanism,
            protectedPaths: evidence.protectedPaths,
            checks: evidence.checks,
          },
        }
      : {}),
    requiredCriterionIds: budgetExhausted
      ? [...requiredCriterionIds, ...allPlans.slice(plans.length).map((p) => p.criterionId)]
      : requiredCriterionIds,
    binding: {
      workspace: path.resolve(input.candidateDir),
      contractId: input.contract.id,
      contractRevision: input.contract.revision,
      ...(input.runBinding !== undefined
        ? {
            runId: input.runBinding.runId,
            ...(baseTreeDigest !== undefined ? { baseDigest: baseTreeDigest } : {}),
            ...(candidateTreeDigest !== undefined ? { candidateDigest: candidateTreeDigest } : {}),
            evidenceEntries: input.runBinding.evidenceEntries,
            evidencePrefixDigest: input.runBinding.evidencePrefixDigest,
          }
        : {}),
    },
  })
  return checked
}
