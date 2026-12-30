import type { ClaimEvaluationRecord, ProofCheckRecord } from "./types.ts"

export const TEST_PASS_CLAIM_PATTERN =
  /\b(?:all\s+tests?\s+(?:are\s+)?pass(?:ed|ing)?|tests?\s+pass(?:ed)?|everything\s+(?:passed|passes|works)|verified\s+(?:passing|clean)|all\s+checks?\s+(?:are\s+)?green)\b/i

const TEST_FILTER_FLAGS = new Set([
  "--grep",
  "-g",
  "-t",
  "--test-name-pattern",
  "-k",
  "--skip",
  "--passWithNoTests",
  "--only",
  "--test-only",
  "--test-shard",
])

export function hasTestFilterArgs(args: readonly string[]): boolean {
  return args.some((arg) => TEST_FILTER_FLAGS.has(arg.split("=")[0]!))
}

function commandHasFilterFlag(command: string | undefined): boolean {
  if (command === undefined) return false
  const tokens = command.split(/\s+/)
  return hasTestFilterArgs(tokens.slice(1))
}

/**
 * R01: explicit test-file mentions frozen from the prompt before execution.
 * Only workspace-relative `.test.`/`.spec.` paths are scope; bare words and
 * paraphrases never widen or narrow it. Duplicates collapse, order preserved.
 */
const TEST_FILE_MENTION = /[A-Za-z0-9_][A-Za-z0-9_.\-/]*\.(?:test|spec)\.[cm]?[jt]sx?\b/g

export function requestedTestFilesFromPrompt(prompt: string | undefined): readonly string[] {
  if (prompt === undefined) return []
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of prompt.matchAll(TEST_FILE_MENTION)) {
    const file = match[0].replace(/^\.\//, "")
    if (!seen.has(file)) {
      seen.add(file)
      found.push(file)
    }
  }
  return found
}

function checkAffirmsTestPass(check: ProofCheckRecord): boolean {
  if (check.kind !== "test") return false
  if (check.status !== "passed" || check.stale === true) return false
  if (check.observedUnparsed === true) return false
  const passes = check.observedPasses
  if (passes === undefined || passes <= 0) return false
  if ((check.observedFailures ?? 0) !== 0) return false
  // R01: filter flags are read from sealed argv when present; the display
  // string is only a fallback for pre-R01 records.
  const argv = check.observedArgv
  if (argv !== undefined) {
    if (hasTestFilterArgs(argv.slice(1))) return false
  } else if (commandHasFilterFlag(check.command)) {
    return false
  }
  return true
}

/** The check can speak for a general claim: it names what passed, or its runner never does. */
function supportsUnscopedClaim(check: ProofCheckRecord): boolean {
  return (check.observedPassingCases?.length ?? 0) > 0 || check.observedTotalsOnly === true
}

/** Files a passing check actually exercised, from sealed argv (pre-R01: none). */
function checkCoveredTestFiles(check: ProofCheckRecord): ReadonlySet<string> {
  const argv = check.observedArgv
  if (argv === undefined) return new Set()
  const covered = new Set<string>()
  for (const token of argv.slice(1)) {
    const clean = token.replace(/^\.\//, "")
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(clean)) covered.add(clean)
  }
  return covered
}

export interface ClaimEvaluationInput {
  readonly prompt?: string
  readonly finalText: string
  readonly checks: readonly ProofCheckRecord[]
  readonly changedFiles: readonly string[]
  readonly changedTests: readonly string[]
  /** R01: frozen requested files (prompt/contract), computed before execution. */
  readonly requestedTestFiles?: readonly string[]
  /** R01: case identities required by contract/check-plan for this run. */
  readonly requiredCaseIds?: readonly string[]
}

export interface ClaimEvaluationResult {
  readonly evaluations: readonly ClaimEvaluationRecord[]
  readonly reasons: readonly string[]
}

const SUITE_SCOPE_PATTERN =
  /\b(?:entire|whole|full)\s+(?:test\s+)?suite\b|\btest\s+suite\b|\ball\s+(?:the\s+)?tests?\b/i

export function evaluateClaims(input: ClaimEvaluationInput): ClaimEvaluationResult {
  const evaluations: ClaimEvaluationRecord[] = []
  const reasons: string[] = []
  const promptClaims = input.prompt !== undefined && TEST_PASS_CLAIM_PATTERN.test(input.prompt)
  const finalClaims = TEST_PASS_CLAIM_PATTERN.test(input.finalText)
  // R01/C03: a suite-scoped request in the prompt is itself an obligation,
  // even when the model paraphrases success ("The entire test suite
  // succeeded") beyond the legacy phrase list. The obligation is frozen
  // from the request; the paraphrase merely triggers its evaluation.
  const promptSuiteScope = input.prompt !== undefined && SUITE_SCOPE_PATTERN.test(input.prompt)
  if (!promptClaims && !finalClaims && !promptSuiteScope) return { evaluations, reasons }
  const requested =
    input.requestedTestFiles !== undefined
      ? [...input.requestedTestFiles]
      : requestedTestFilesFromPrompt(input.prompt)
  const requiredCases = input.requiredCaseIds ?? []

  const affirming = input.checks.filter((check) => checkAffirmsTestPass(check))
  // Coverage: a requested file is covered only by a complete, fresh,
  // affirming observation whose sealed argv names that file (R01/C02).
  const coveredFiles = new Set<string>()
  for (const check of affirming) {
    for (const file of checkCoveredTestFiles(check)) coveredFiles.add(file)
  }
  const missingFiles = requested.filter((file) => !coveredFiles.has(file))
  const coveredCases = new Set<string>()
  for (const check of affirming) {
    for (const id of check.observedPassingCases ?? []) coveredCases.add(id)
  }
  const missingCases = requiredCases.filter((id) => !coveredCases.has(id))

  // Suite scope: satisfied only when every frozen file/case is covered.
  // With no frozen scope, a suite claim needs at least one affirming check
  // that names a passing case, or whose runner only ever reports totals.
  // A runner that does name its cases, but whose names could not be bound,
  // stays insufficient.
  const hasFrozenScope = requested.length > 0 || requiredCases.length > 0
  const scopeSatisfied = hasFrozenScope
    ? missingFiles.length === 0 && missingCases.length === 0 && affirming.length > 0
    : affirming.some(supportsUnscopedClaim)

  const supportingIds = affirming.map((check) => check.id)
  const coveredCaseList = [...coveredCases].sort()

  if (hasFrozenScope) {
    evaluations.push({
      id: "tests-claim",
      kind: "tests",
      scope: "suite",
      source: finalClaims ? "final_text" : "prompt",
      required: true,
      satisfied: scopeSatisfied,
      checkIds: supportingIds,
      requestedTestFiles: requested,
      missingTestFiles: missingFiles,
      ...(requiredCases.length > 0 ? { missingCaseIds: missingCases } : {}),
      coveredCaseIds: coveredCaseList,
      ...(scopeSatisfied
        ? {}
        : {
            reason:
              missingFiles.length > 0
                ? `requested test file(s) ${missingFiles.join(", ")} have no complete fresh passing run`
                : missingCases.length > 0
                  ? `required case(s) ${missingCases.join(", ")} have no passing observation`
                  : "no affirmative test-runner observation on the final state",
          }),
    })
    if (!scopeSatisfied) {
      reasons.push(
        missingFiles.length > 0
          ? `A test-pass claim is unsupported: requested test file(s) ${missingFiles.join(", ")} were not run to a complete fresh pass on the final state.`
          : missingCases.length > 0
            ? `A test-pass claim is unsupported: required case(s) ${missingCases.join(", ")} have no passing observation on the final state.`
            : "A test-pass claim is unsupported: no recognized test-runner observation on the final workspace state recorded executed passes with zero failures.",
      )
    }
    return { evaluations, reasons }
  }

  // No frozen scope: the claim is narrowed to what was observed. It can be
  // satisfied only by affirming checks with sealed case identities, or with
  // the totals of a runner that has no case identities to seal.
  const satisfied = scopeSatisfied
  evaluations.push({
    id: "tests-claim",
    kind: "tests",
    scope: "suite",
    source: finalClaims ? "final_text" : "prompt",
    required: true,
    satisfied,
    checkIds: supportingIds,
    requestedTestFiles: requested,
    missingTestFiles: [],
    coveredCaseIds: coveredCaseList,
    ...(satisfied
      ? {}
      : {
          reason: "no affirmative test-runner observation with case identities on the final state",
        }),
  })
  if (!satisfied) {
    reasons.push(
      "A test-pass claim is unsupported: no recognized test-runner observation on the final workspace state recorded executed passes with zero failures and case identities.",
    )
  }
  return { evaluations, reasons }
}

export function validateClaimEvaluations(
  evaluations: readonly ClaimEvaluationRecord[],
  checks: readonly ProofCheckRecord[],
  requestedTestFiles?: readonly string[],
): readonly string[] {
  const issues: string[] = []
  const byId = new Map(checks.map((check) => [check.id, check]))
  for (const evaluation of evaluations) {
    if (evaluation.kind !== "tests") continue
    for (const id of evaluation.checkIds) {
      if (!byId.has(id)) issues.push(`Claim '${evaluation.id}' names missing check '${id}'.`)
    }
    if (!evaluation.satisfied) continue
    const supported = evaluation.checkIds.some((id) => {
      const check = byId.get(id)
      return check !== undefined && checkAffirmsTestPass(check)
    })
    if (!supported) {
      issues.push(
        `Claim '${evaluation.id}' is marked satisfied without a fresh affirmative test-runner check.`,
      )
      continue
    }
    // R01 offline re-derivation: re-freeze coverage from sealed argv/cases.
    // A satisfied suite claim whose requested files/cases are not covered
    // by its own named affirming checks is invalid, however it was sealed.
    const requested = evaluation.requestedTestFiles ?? requestedTestFiles ?? []
    const affirming = evaluation.checkIds
      .map((id) => byId.get(id))
      .filter((c): c is ProofCheckRecord => c !== undefined && checkAffirmsTestPass(c))
    const coveredFiles = new Set<string>()
    const coveredCases = new Set<string>()
    for (const check of affirming) {
      for (const f of checkCoveredTestFiles(check)) coveredFiles.add(f)
      for (const id of check.observedPassingCases ?? []) coveredCases.add(id)
    }
    const missingFiles = requested.filter((f) => !coveredFiles.has(f))
    if (missingFiles.length > 0) {
      issues.push(
        `Claim '${evaluation.id}' is marked satisfied but requested test file(s) ${missingFiles.join(", ")} have no covering affirming check.`,
      )
    }
    const requiredCases = evaluation.missingCaseIds ?? []
    // missingCaseIds is the seal-time gap list; a satisfied claim must have
    // an empty gap, and every required case it names must be covered.
    if (evaluation.satisfied && requiredCases.length > 0) {
      const uncovered = requiredCases.filter((id) => !coveredCases.has(id))
      if (uncovered.length > 0) {
        issues.push(
          `Claim '${evaluation.id}' is marked satisfied but required case(s) ${uncovered.join(", ")} are not covered.`,
        )
      }
    }
    if (requested.length === 0 && (evaluation.coveredCaseIds?.length ?? 0) === 0) {
      // Legacy seals (pre-R01) without case identities cannot be
      // re-certified as suite claims under the new rules.
      const legacy = affirming.every((c) => c.observedPassingCases === undefined)
      if (!legacy && !affirming.some(supportsUnscopedClaim)) {
        issues.push(
          `Claim '${evaluation.id}' is marked satisfied without any covered case identity.`,
        )
      }
    }
  }
  return issues
}
