/**
 * BW-095 check planning, generation and reproduction binding.
 *
 * A verification plan is only as strong as the identity of the test that
 * proves it. This module turns a contract's criteria into explicit
 * `CheckSpec`s (which command, which test files, which frozen bytes, which
 * provenance) and keeps generated tests honest:
 *
 * 1. `buildCheckPlan` maps every requirement to a check, or records WHY it
 *    cannot be planned. A required criterion with no check is a missing
 *    mapping — the plan is not executable and verification must not guess.
 * 2. `registerGeneratedCheck` binds a test the executor authored through the
 *    normal reviewed edit path (provenance `generated`). The bytes are hashed
 *    at registration; a later edit that weakens the assertion changes the
 *    hash and is refused by `verifyCheckPlan` before any dispatch.
 * 3. `verifyCheckPlan` re-reads the pinned bytes in a tree and reports drift,
 *    so a weakened or substituted test can never be compared as if it were
 *    the authored one.
 *
 * The comparison itself stays in `verification-plan.ts`: same bytes in both
 * trees, classified by cause. This module never runs a command.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { TaskContract } from "../contract.ts"

export type CheckProvenance = "existing" | "generated" | "independent" | "manual"

export interface CheckSpec {
  /** Criterion this check proves. Stable across contract revisions. */
  readonly criterionId: string
  /** Stable identity of the check: the exact declared command text. */
  readonly checkId: string
  readonly provenance: CheckProvenance
  /** Exact command tokens (no shell), identical in both trees. */
  readonly command: readonly string[]
  /** Every test file the command exercises, in declaration order. */
  readonly testPaths: readonly string[]
  /** Case identities the criterion claims must pass, when declared. */
  readonly caseIds: readonly string[]
  /** sha256 over `<path>:<digest>` for every pinned test file at plan time. */
  readonly testHash: string
  readonly expected: string
}

export interface MissingCheck {
  readonly criterionId: string
  /** Why no check could be planned. Named, never silently dropped. */
  readonly reason: string
}

export interface CheckPlan {
  readonly version: 1
  readonly contractId: string
  readonly contractRevision: number
  readonly checks: readonly CheckSpec[]
  /** Required criteria without a planned check. Non-empty = not executable. */
  readonly missing: readonly MissingCheck[]
}

export interface BuildCheckPlanInput {
  readonly contract: TaskContract
  /** Tree the plan is built against (the base tree whose bytes are frozen). */
  readonly treeDir: string
  /**
   * Frozen digests from a `WorkspaceBaseline` / verification snapshot. When a
   * test file is declared here its digest must match the tree, otherwise the
   * plan records the mismatch instead of pinning stale bytes.
   */
  readonly frozen?: Readonly<Record<string, string>>
  /** Expected case identities per criterion, when the author declared them. */
  readonly expectedCases?: Readonly<Record<string, readonly string[]>>
  /** Test-file predicate; defaults to `.test`/`.spec` file names. */
  readonly isTestFile?: (token: string) => boolean
}

const DEFAULT_TEST_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/

function defaultIsTestFile(token: string): boolean {
  return DEFAULT_TEST_PATTERN.test(token) || token.endsWith(".test.cjs")
}

/** sha256 of one file's bytes, or undefined when it is absent. */
function digestFile(full: string): string | undefined {
  if (!existsSync(full)) return undefined
  return createHash("sha256").update(readFileSync(full)).digest("hex")
}

/** Combined digest over pinned files in declaration order (missing named). */
export function testFilesDigest(
  treeDir: string,
  testPaths: readonly string[],
): { readonly digest: string; readonly missing: readonly string[] } {
  const missing: string[] = []
  const parts: string[] = []
  for (const rel of testPaths) {
    const digest = digestFile(path.join(treeDir, rel))
    if (digest === undefined) {
      missing.push(rel)
      parts.push(`${rel}:<missing>`)
    } else {
      parts.push(`${rel}:${digest}`)
    }
  }
  return {
    digest: createHash("sha256")
      .update(Buffer.from(parts.join("\n")))
      .digest("hex"),
    missing,
  }
}

function tokensOf(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((t) => t !== "")
}

/**
 * Plan every criterion from the contract against one tree.
 *
 * A criterion is plannable when it declares a command that names at least one
 * test file which exists in the tree and (when frozen digests are supplied)
 * still matches its frozen bytes. Anything else becomes a named `missing`
 * entry; the caller decides whether that stops the work (it does for a
 * required criterion).
 */
export function buildCheckPlan(input: BuildCheckPlanInput): CheckPlan {
  const isTestFile = input.isTestFile ?? defaultIsTestFile
  const checks: CheckSpec[] = []
  const missing: MissingCheck[] = []
  for (const criterion of input.contract.criteria) {
    if (criterion.status === "dropped") continue
    if (criterion.command === undefined || criterion.command.trim() === "") {
      if (criterion.required) {
        missing.push({
          criterionId: criterion.id,
          reason: "criterion declares no verification command",
        })
      }
      continue
    }
    const tokens = tokensOf(criterion.command)
    const testPaths = tokens.filter((t) => isTestFile(t))
    if (testPaths.length === 0) {
      if (criterion.required) {
        missing.push({
          criterionId: criterion.id,
          reason: `command names no test file: ${tokens.join(" ")}`,
        })
      }
      continue
    }
    let blocked = false
    for (const rel of testPaths) {
      const actual = digestFile(path.join(input.treeDir, rel))
      if (actual === undefined) {
        missing.push({ criterionId: criterion.id, reason: `test file '${rel}' is absent` })
        blocked = true
        continue
      }
      const frozen = input.frozen?.[rel]
      if (frozen !== undefined && frozen !== actual) {
        missing.push({
          criterionId: criterion.id,
          reason: `frozen digest for '${rel}' does not match the planned tree`,
        })
        blocked = true
      }
    }
    if (blocked) continue
    const pinned = testFilesDigest(input.treeDir, testPaths)
    checks.push({
      criterionId: criterion.id,
      checkId: tokens.join(" "),
      provenance: "existing",
      command: tokens,
      testPaths,
      caseIds: input.expectedCases?.[criterion.id] ?? [],
      testHash: pinned.digest,
      expected: "same test bytes fail for the intended reason on base and pass on candidate",
    })
  }
  return {
    version: 1,
    contractId: input.contract.id,
    contractRevision: input.contract.revision,
    checks,
    missing,
  }
}

export interface GeneratedCheckInput {
  readonly criterionId: string
  /** Workspace-relative test path the author created through a reviewed edit. */
  readonly path: string
  /** Exact bytes authored. The plan pins these; later edits are drift. */
  readonly content: string
  readonly command: readonly string[]
  readonly caseIds?: readonly string[]
}

/**
 * Bind a generated test to a criterion.
 *
 * The test itself is authored through the normal reviewed edit path — this
 * function only records the exact bytes so a later weakening is detectable.
 * Registering over an existing check is refused: generation never replaces a
 * declared check, it fills a gap.
 */
export function registerGeneratedCheck(plan: CheckPlan, input: GeneratedCheckInput): CheckPlan {
  if (input.command.length === 0) throw new Error("generated check requires a command")
  if (!input.command.some((t) => t === input.path)) {
    throw new Error(`generated check command must name '${input.path}'`)
  }
  if (input.content.trim() === "") throw new Error("generated check requires test content")
  if (plan.checks.some((c) => c.criterionId === input.criterionId)) {
    throw new Error(`criterion '${input.criterionId}' already has a planned check`)
  }
  // Generation fills a declared gap: the criterion's own `missing` entry is
  // resolved by the authored test. Silent overwrite of an existing check is
  // the failure mode this refusal exists to prevent.
  const testHash = createHash("sha256")
    .update(
      Buffer.from(`${input.path}:${createHash("sha256").update(input.content).digest("hex")}`),
    )
    .digest("hex")
  return {
    ...plan,
    checks: [
      ...plan.checks,
      {
        criterionId: input.criterionId,
        checkId: input.command.join(" "),
        provenance: "generated",
        command: [...input.command],
        testPaths: [input.path],
        caseIds: input.caseIds ?? [],
        testHash,
        expected:
          "generated regression: the intended assertion fails on base and passes on candidate",
      },
    ],
    missing: plan.missing.filter((m) => m.criterionId !== input.criterionId),
  }
}

/**
 * Revalidate a plan against a tree before dispatch: every pinned test file
 * must be present and byte-identical to what the plan recorded. A changed
 * oracle (weakened assertion, swapped case, edited runner config named as the
 * test) is reported as drift, never silently compared.
 */
export function verifyCheckPlan(
  plan: CheckPlan,
  treeDir: string,
): { readonly ok: boolean; readonly findings: readonly string[] } {
  const findings: string[] = []
  for (const check of plan.checks) {
    const actual = testFilesDigest(treeDir, check.testPaths)
    if (actual.missing.length > 0) {
      findings.push(
        `check '${check.criterionId}' pins test file(s) absent from the tree: ${actual.missing.join(", ")}`,
      )
      continue
    }
    if (actual.digest !== check.testHash) {
      findings.push(
        `check '${check.criterionId}' test bytes changed after planning (${check.testPaths.join(", ")}); a weakened oracle invalidates the comparison`,
      )
    }
  }
  if (plan.missing.length > 0) {
    for (const m of plan.missing) findings.push(`no check for '${m.criterionId}': ${m.reason}`)
  }
  return { ok: findings.length === 0, findings }
}

/** Comparison inputs for the verifier, in the shape it already consumes. */
export function planToComparisons(
  plan: CheckPlan,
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
  return plan.checks.map((check) => ({
    criterionId: check.criterionId,
    testPath: check.testPaths[check.testPaths.length - 1]!,
    testPaths: check.testPaths,
    command: check.command,
    baseDir,
    candidateDir,
  }))
}
