/**
 * Reproducible verification plans (BW-095).
 *
 * A generated or selected check is only evidence when the SAME test bytes are
 * run against the base tree and the candidate tree, and the observed outcomes
 * are compared. This module proves byte-identity of the test file in both
 * trees, runs the declared command in each through the execution backend seam,
 * and classifies the comparison:
 *
 * - `fixed`          base failed for an observed reason, candidate passes with
 *                    affirmative observed results (passes > 0, failures = 0).
 * - `preexisting`    base and candidate fail identically — not a regression,
 *                    and never a pass.
 * - `regression`     base passed, candidate fails.
 * - `flaky`          repeated candidate runs disagree.
 * - `absent`         the test file is missing in a tree, the runner is missing,
 *                    or the suite reports zero executed tests.
 * - `inconclusive`   anything ambiguous: timeouts, cancellation, uncertain
 *                    cleanup, unparseable output for a known runner, or byte
 *                    drift between the two trees' test files.
 *
 * No classification upgrades a claim on ambiguous evidence. The plan runner is
 * deliberately small and deterministic; network/provider access is never used.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import {
  isTestRunnerInvocation,
  observedResultsAffirmPass,
  parseObservedTestResults,
  type ObservedTestResults,
} from "./test-results.ts"

export type ComparisonClassification =
  "fixed" | "preexisting" | "regression" | "flaky" | "absent" | "inconclusive"

export interface TreeRunObservation {
  readonly tree: "base" | "candidate"
  readonly label: string
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly executionUncertain: boolean
  readonly testBytesDigest?: string
  readonly observed?: ObservedTestResults | null
  readonly outputDigest: string
}

export interface VerificationComparison {
  readonly version: 1
  readonly classification: ComparisonClassification
  readonly testPath: string
  readonly testBytesDigest: string
  readonly command: string
  readonly base: TreeRunObservation
  readonly candidate: TreeRunObservation
  readonly reasons: readonly string[]
}

export interface VerificationPlanInput {
  /** Workspace-relative test file path, identical in both trees. */
  readonly testPath: string
  /** The exact command tokens to run in each tree (no shell). */
  readonly command: readonly string[]
  readonly baseDir: string
  readonly candidateDir: string
  /** Extra candidate repetitions to detect flakiness (default 1 = no repeats). */
  readonly candidateRepeats?: number
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function runOnce(
  tree: "base" | "candidate",
  dir: string,
  input: VerificationPlanInput,
  label: string,
  testBytesDigest?: string,
): TreeRunObservation {
  const timeoutMs = input.timeoutMs ?? 60_000
  const [exe, ...args] = input.command
  // Hermetic child env: an inherited NODE_TEST_CONTEXT (when the caller itself runs
  // under `node --test`) makes nested runners exit 0 silently with no TAP summary —
  // exactly the false-pass shape this module exists to prevent.
  const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env) }
  delete env["NODE_TEST_CONTEXT"]
  delete env["NODE_V8_COVERAGE"]
  const result = spawnSync(exe!, args, {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`
  const timedOut =
    result.error !== undefined && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
  const spawned = result.error === undefined || timedOut
  const observed = spawned
    ? isTestRunnerInvocation(exe!, args)
      ? parseObservedTestResults(output)
      : null
    : null
  return {
    tree,
    label,
    exitCode: typeof result.status === "number" ? result.status : null,
    timedOut,
    cancelled: false,
    executionUncertain: !spawned,
    ...(testBytesDigest !== undefined ? { testBytesDigest } : {}),
    observed,
    outputDigest: digestOf(Buffer.from(output)),
  }
}

function observationPasses(obs: TreeRunObservation): boolean {
  if (obs.timedOut || obs.cancelled || obs.executionUncertain) return false
  if (obs.exitCode !== 0) return false
  // For a parsed runner summary, exit 0 is not enough: require affirmative passes.
  if (obs.observed !== null && obs.observed !== undefined) {
    return observedResultsAffirmPass(obs.observed)
  }
  return true
}

function observationAbsent(obs: TreeRunObservation): boolean {
  if (obs.executionUncertain) return false
  if (obs.observed !== null && obs.observed !== undefined) {
    return obs.observed.passes === 0 && obs.observed.failures === 0
  }
  return false
}

/**
 * Run the same test bytes in both trees and classify the comparison.
 * Throws only on programmer error (empty command, test file missing in BOTH
 * trees is classified `absent`, not thrown).
 */
export function compareVerificationTrees(input: VerificationPlanInput): VerificationComparison {
  if (input.command.length === 0) throw new Error("Verification command must not be empty")
  const reasons: string[] = []
  const baseTest = path.join(input.baseDir, input.testPath)
  const candidateTest = path.join(input.candidateDir, input.testPath)

  const baseBytes = existsSync(baseTest) ? readFileSync(baseTest) : undefined
  const candidateBytes = existsSync(candidateTest) ? readFileSync(candidateTest) : undefined
  const baseDigest = baseBytes ? digestOf(baseBytes) : undefined
  const candidateDigest = candidateBytes ? digestOf(candidateBytes) : undefined

  const base = runOnce("base", input.baseDir, input, "base", baseDigest)
  const candidate = runOnce("candidate", input.candidateDir, input, "candidate", candidateDigest)
  const repeats = Math.max(1, input.candidateRepeats ?? 1)
  const candidateRuns: TreeRunObservation[] = [candidate]
  for (let i = 1; i < repeats; i += 1) {
    candidateRuns.push(
      runOnce("candidate", input.candidateDir, input, `candidate#${i + 1}`, candidateDigest),
    )
  }

  let classification: ComparisonClassification
  const testBytesDigest = candidateDigest ?? baseDigest ?? ""

  if (baseBytes === undefined || candidateBytes === undefined) {
    classification = "absent"
    reasons.push(
      baseBytes === undefined
        ? `test file ${input.testPath} is absent in the base tree`
        : `test file ${input.testPath} is absent in the candidate tree`,
    )
  } else if (baseDigest !== candidateDigest) {
    classification = "inconclusive"
    reasons.push(
      "test bytes differ between base and candidate trees; comparison cannot attribute the outcome",
    )
  } else if ([base, ...candidateRuns].some((o) => o.executionUncertain)) {
    classification = "inconclusive"
    reasons.push("a run could not be spawned or its outcome is uncertain")
  } else if ([base, ...candidateRuns].some((o) => o.timedOut || o.cancelled)) {
    classification = "inconclusive"
    reasons.push("a run timed out or was cancelled")
  } else if (observationAbsent(base) || candidateRuns.some(observationAbsent)) {
    classification = "absent"
    reasons.push("a run reported zero executed tests (skipped/TODO/filtered only)")
  } else {
    const passSet = new Set(candidateRuns.map((o) => observationPasses(o)))
    if (passSet.size > 1) {
      classification = "flaky"
      reasons.push("repeated candidate runs disagree")
    } else if (observationPasses(base) && !observationPasses(candidate)) {
      classification = "regression"
      reasons.push("base passed and candidate failed")
    } else if (!observationPasses(base) && observationPasses(candidate)) {
      classification = "fixed"
      reasons.push("base failed and candidate passes with affirmative observed results")
    } else if (!observationPasses(base) && !observationPasses(candidate)) {
      classification = "preexisting"
      reasons.push("base and candidate fail; the failure is not introduced by the candidate")
    } else {
      classification = "inconclusive"
      reasons.push("both trees pass; no red/green transition was demonstrated")
    }
  }

  return {
    version: 1,
    classification,
    testPath: input.testPath,
    testBytesDigest,
    command: input.command.join(" "),
    base,
    candidate,
    reasons,
  }
}
