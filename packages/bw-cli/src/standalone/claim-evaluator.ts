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

function checkAffirmsTestPass(check: ProofCheckRecord): boolean {
  if (check.kind !== "test") return false
  if (check.status !== "passed" || check.stale === true) return false
  if (check.observedUnparsed === true) return false
  const passes = check.observedPasses
  if (passes === undefined || passes <= 0) return false
  if ((check.observedFailures ?? 0) !== 0) return false
  if (commandHasFilterFlag(check.command)) return false
  return true
}

export interface ClaimEvaluationInput {
  readonly prompt?: string
  readonly finalText: string
  readonly checks: readonly ProofCheckRecord[]
  readonly changedFiles: readonly string[]
  readonly changedTests: readonly string[]
}

export interface ClaimEvaluationResult {
  readonly evaluations: readonly ClaimEvaluationRecord[]
  readonly reasons: readonly string[]
}

export function evaluateClaims(input: ClaimEvaluationInput): ClaimEvaluationResult {
  const evaluations: ClaimEvaluationRecord[] = []
  const reasons: string[] = []
  const promptClaims = input.prompt !== undefined && TEST_PASS_CLAIM_PATTERN.test(input.prompt)
  const finalClaims = TEST_PASS_CLAIM_PATTERN.test(input.finalText)
  if (!promptClaims && !finalClaims) return { evaluations, reasons }
  const supporting = input.checks.filter((check) => checkAffirmsTestPass(check))
  const satisfied = supporting.length > 0
  evaluations.push({
    id: "tests-claim",
    kind: "tests",
    scope: "suite",
    source: finalClaims ? "final_text" : "prompt",
    required: true,
    satisfied,
    checkIds: supporting.map((check) => check.id),
    ...(satisfied ? {} : { reason: "no affirmative test-runner observation on the final state" }),
  })
  if (!satisfied) {
    reasons.push(
      "A test-pass claim is unsupported: no recognized test-runner observation on the final workspace state recorded executed passes with zero failures.",
    )
  }
  return { evaluations, reasons }
}

export function validateClaimEvaluations(
  evaluations: readonly ClaimEvaluationRecord[],
  checks: readonly ProofCheckRecord[],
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
      issues.push(`Claim '${evaluation.id}' is marked satisfied without a fresh affirmative test-runner check.`)
    }
  }
  return issues
}
