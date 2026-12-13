/**
 * Reproducible verification plans (BW-095).
 *
 * A generated or selected check is only evidence when the SAME test bytes are
 * run against the base tree and the candidate tree, and the observed outcomes
 * are compared by CAUSE, not merely by exit code. Recheck 2026-12-14 proved
 * the exit-pattern-only classifier wrong: a missing module on base followed by
 * a passing candidate is a SETUP difference, not a fix; a base setup error and
 * a different candidate assertion failure are not the "same" preexisting
 * failure. This module therefore:
 *
 * 1. proves byte-identity of the test file in both trees BEFORE dispatch,
 * 2. runs the declared command in each tree through the authorized execution
 *    backend (`prepareRunCommand` + `runWithBackend` + local command backend)
 *    with a scrubbed environment, timeout, and cancellation signal,
 * 3. extracts stable case identity (failing TAP case names / assertion sites)
 *    and a coarse failure cause per run, and
 * 4. classifies only when causes are comparable:
 *
 * - `fixed`          base failed with an identified assertion cause on named
 *                    cases; candidate passes affirmatively (passes > 0).
 * - `preexisting`    base and candidate fail with the SAME identified cause on
 *                    the SAME case set.
 * - `regression`     base passed affirmatively, candidate fails identifiably.
 * - `flaky`          repeated candidate runs disagree.
 * - `absent`         test file missing, runner missing, or zero executed tests.
 * - `inconclusive`   anything else ambiguous: byte drift, setup errors
 *                    (module-not-found, runner crash), differing causes,
 *                    timeouts, cancellation, uncertain cleanup, or unparsed
 *                    output for a recognized runner.
 *
 * No classification upgrades a claim on ambiguous evidence. Ambiguous results
 * stay unverified by construction.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { localCommandBackend, runWithBackend, type BackendResult } from "./execution-backend.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "./security.ts"
import {
  isTestRunnerInvocation,
  observedResultsAffirmPass,
  parseObservedTestResults,
  type ObservedTestResults,
} from "./test-results.ts"
import { prepareRunCommand, type CommandRunResult } from "./tools.ts"
import type { StandaloneConfig } from "./types.ts"
import { paths as resolvePaths, type Paths } from "../paths.ts"

export type ComparisonClassification =
  "fixed" | "preexisting" | "regression" | "flaky" | "absent" | "inconclusive"

export type FailureCause = "assertion" | "setup" | "runner" | "unknown" | "none"

export interface TreeRunObservation {
  readonly tree: "base" | "candidate"
  readonly label: string
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly executionUncertain: boolean
  readonly testBytesDigest?: string
  readonly observed?: ObservedTestResults | null
  readonly observedUnparsed?: boolean
  /** Coarse failure cause derived from output; `setup` = module/runner could not start. */
  readonly cause: FailureCause
  /** Stable failing case identities (TAP `not ok` names), sorted. */
  readonly failingCases: readonly string[]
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
  readonly signal?: AbortSignal
  readonly config?: StandaloneConfig
  readonly paths?: Paths
}

function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Scrubbed child env: drop runner-context leaks and keep only what execution needs. */
export function scrubbedVerificationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env }
  delete clean["NODE_TEST_CONTEXT"]
  delete clean["NODE_V8_COVERAGE"]
  for (const key of Object.keys(clean)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key)) delete clean[key]
  }
  return clean
}

const SETUP_PATTERNS: readonly RegExp[] = [
  /Cannot find module/,
  /ERR_MODULE_NOT_FOUND/,
  /ModuleNotFoundError/,
  /ENOENT.*\b(?:node|npm|npx)\b/,
  /command not found/,
  /is not recognized as an internal or external command/,
  /Cannot find package/,
  /ERR cannot find/i,
]

/** Extract stable failing case identities from TAP output. */
export function failingCaseIdentities(output: string): readonly string[] {
  const names = new Set<string>()
  for (const match of output.matchAll(/^not ok\s+\d+\s+-\s*(.+?)\s*$/gm)) {
    const name = match[1]!.replace(/\s+#.*$/, "").trim()
    if (name !== "") names.add(name)
  }
  return [...names].sort()
}

export function classifyFailureCause(
  exitCode: number | null,
  output: string,
  observed: ObservedTestResults | null,
  passing: boolean,
): FailureCause {
  if (passing) return "none"
  if (SETUP_PATTERNS.some((p) => p.test(output))) return "setup"
  if (observed !== null && observed.failures > 0) return "assertion"
  if (failingCaseIdentities(output).length > 0) return "assertion"
  if (exitCode !== null && exitCode !== 0) return "unknown"
  return "unknown"
}

function defaultConfig(env: NodeJS.ProcessEnv): StandaloneConfig {
  return {
    version: 1,
    endpointType: "local",
    baseURL: "http://127.0.0.1:8080/v1",
    model: "verification-plan",
    credential: { kind: "env", variable: "BW_VERIFICATION_UNUSED" },
    updatedAt: new Date().toISOString(),
  }
}

async function runOnce(
  tree: "base" | "candidate",
  dir: string,
  input: VerificationPlanInput,
  label: string,
  testBytesDigest?: string,
): Promise<TreeRunObservation> {
  const timeoutMs = input.timeoutMs ?? 60_000
  const [exe, ...args] = input.command
  const env = scrubbedVerificationEnv(input.env ?? process.env)
  const dirs = input.paths ?? resolvePaths(env)
  const config = input.config ?? defaultConfig(env)
  // The comparator is an authorized QA execution, not model-initiated work:
  // grant trust for exactly this tree so preparation (which refuses untrusted
  // workspaces) can proceed under the backend seam.
  grantWorkspaceTrust(dirs.config, dir, "verification-plan")
  const boundary = createBoundaryContext(dir, dirs, config)
  const preparedPrep = prepareRunCommand(boundary, { command: exe, args }, env)
  if (!preparedPrep.ok) {
    return {
      tree,
      label,
      exitCode: null,
      timedOut: false,
      cancelled: false,
      executionUncertain: true,
      ...(testBytesDigest !== undefined ? { testBytesDigest } : {}),
      observed: null,
      cause: "setup",
      failingCases: [],
      outputDigest: digestOf(Buffer.from(preparedPrep.reason)),
    }
  }
  const backend = localCommandBackend(config, { baseEnv: env })
  const result: BackendResult<CommandRunResult> = await runWithBackend(
    backend,
    preparedPrep.prepared,
    {
      authorize: async () => true,
      timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    },
  )
  const value = result.value
  const output = value?.output ?? ""
  const timedOut = result.outcome === "timed_out" || value?.timedOut === true
  const cancelled = result.outcome === "cancelled" || value?.cancelled === true
  const executionUncertain =
    result.outcome === "denied" ||
    result.outcome === "failed" ||
    result.outcome === "cleanup_failed" ||
    value === undefined
  const exitCode = value?.exitCode ?? null
  const isRunner = isTestRunnerInvocation(exe!, args)
  const observed = isRunner ? parseObservedTestResults(output) : null
  const passing = observationPassesRaw(exitCode, observed, isRunner)
  return {
    tree,
    label,
    exitCode,
    timedOut,
    cancelled,
    executionUncertain,
    ...(testBytesDigest !== undefined ? { testBytesDigest } : {}),
    observed,
    ...(isRunner && observed === null && !executionUncertain ? { observedUnparsed: true } : {}),
    cause: classifyFailureCause(exitCode, output, observed, passing && !executionUncertain),
    failingCases: failingCaseIdentities(output),
    outputDigest: digestOf(Buffer.from(output)),
  }
}

function observationPassesRaw(
  exitCode: number | null,
  observed: ObservedTestResults | null,
  isRunner: boolean,
): boolean {
  if (exitCode !== 0) return false
  if (isRunner) {
    // Recognized runner: require affirmative parsed evidence. Unparsed (dot
    // reporter, truncation) is non-affirmative — mirrors BW-092 proof rules.
    return observedResultsAffirmPass(observed)
  }
  return true
}

function observationPasses(obs: TreeRunObservation): boolean {
  if (obs.timedOut || obs.cancelled || obs.executionUncertain) return false
  if (obs.exitCode !== 0) return false
  if (obs.observed !== null && obs.observed !== undefined) {
    return observedResultsAffirmPass(obs.observed)
  }
  if (obs.observedUnparsed === true) return false
  return true
}

function observationAbsent(obs: TreeRunObservation): boolean {
  if (obs.executionUncertain) return false
  if (obs.observed !== null && obs.observed !== undefined) {
    return obs.observed.passes === 0 && obs.observed.failures === 0
  }
  return false
}

function sameCaseSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * Run the same test bytes in both trees and classify the comparison by cause.
 * Throws only on programmer error (empty command). File-identity and setup
 * problems are classified, never thrown and never upgraded.
 */
export async function compareVerificationTrees(
  input: VerificationPlanInput,
): Promise<VerificationComparison> {
  if (input.command.length === 0) throw new Error("Verification command must not be empty")
  const reasons: string[] = []
  const baseTest = path.join(input.baseDir, input.testPath)
  const candidateTest = path.join(input.candidateDir, input.testPath)

  // Pre-dispatch identity: identical test bytes in both trees, checked BEFORE
  // any execution so drift can never be misread as a red/green transition.
  const baseBytes = existsSync(baseTest) ? readFileSync(baseTest) : undefined
  const candidateBytes = existsSync(candidateTest) ? readFileSync(candidateTest) : undefined
  const baseDigest = baseBytes ? digestOf(baseBytes) : undefined
  const candidateDigest = candidateBytes ? digestOf(candidateBytes) : undefined
  const testBytesDigest = candidateDigest ?? baseDigest ?? ""

  if (baseBytes === undefined || candidateBytes === undefined) {
    const missing = (tree: "base" | "candidate", digest?: string): TreeRunObservation => ({
      tree,
      label: tree,
      exitCode: null,
      timedOut: false,
      cancelled: false,
      executionUncertain: false,
      ...(digest !== undefined ? { testBytesDigest: digest } : {}),
      observed: null,
      cause: "setup",
      failingCases: [],
      outputDigest: digestOf(Buffer.from("absent")),
    })
    return {
      version: 1,
      classification: "absent",
      testPath: input.testPath,
      testBytesDigest,
      command: input.command.join(" "),
      base: missing("base", baseDigest),
      candidate: missing("candidate", candidateDigest),
      reasons: [
        baseBytes === undefined
          ? `test file ${input.testPath} is absent in the base tree`
          : `test file ${input.testPath} is absent in the candidate tree`,
      ],
    }
  }

  if (baseDigest !== candidateDigest) {
    const drift = (tree: "base" | "candidate", digest: string): TreeRunObservation => ({
      tree,
      label: tree,
      exitCode: null,
      timedOut: false,
      cancelled: false,
      executionUncertain: false,
      testBytesDigest: digest,
      observed: null,
      cause: "unknown",
      failingCases: [],
      outputDigest: digestOf(Buffer.from("drift")),
    })
    return {
      version: 1,
      classification: "inconclusive",
      testPath: input.testPath,
      testBytesDigest,
      command: input.command.join(" "),
      base: drift("base", baseDigest!),
      candidate: drift("candidate", candidateDigest!),
      reasons: [
        "test bytes differ between base and candidate trees; comparison cannot attribute the outcome",
      ],
    }
  }

  const base = await runOnce("base", input.baseDir, input, "base", baseDigest)
  const candidate = await runOnce(
    "candidate",
    input.candidateDir,
    input,
    "candidate",
    candidateDigest,
  )
  const repeats = Math.max(1, input.candidateRepeats ?? 1)
  const candidateRuns: TreeRunObservation[] = [candidate]
  for (let i = 1; i < repeats; i += 1) {
    candidateRuns.push(
      await runOnce("candidate", input.candidateDir, input, `candidate#${i + 1}`, candidateDigest),
    )
  }

  let classification: ComparisonClassification
  const allRuns = [base, ...candidateRuns]

  if (allRuns.some((o) => o.executionUncertain)) {
    classification = "inconclusive"
    reasons.push("a run could not be prepared, spawned, or its outcome is uncertain")
  } else if (allRuns.some((o) => o.timedOut || o.cancelled)) {
    classification = "inconclusive"
    reasons.push("a run timed out or was cancelled")
  } else if (observationAbsent(base) || candidateRuns.some(observationAbsent)) {
    classification = "absent"
    reasons.push("a run reported zero executed tests (skipped/TODO/filtered only)")
  } else if (base.cause === "setup" || candidateRuns.some((o) => o.cause === "setup")) {
    // Setup differences are never red/green evidence: a tree that could not even
    // start the test says nothing about the intended assertion.
    classification = "inconclusive"
    reasons.push(
      "a run failed during setup (module/runner unavailable); setup differences cannot attribute the outcome",
    )
  } else {
    const passSet = new Set(candidateRuns.map((o) => observationPasses(o)))
    if (passSet.size > 1) {
      classification = "flaky"
      reasons.push("repeated candidate runs disagree")
    } else if (observationPasses(base) && !observationPasses(candidate)) {
      classification = "regression"
      reasons.push("base passed and candidate fails")
    } else if (!observationPasses(base) && observationPasses(candidate)) {
      if (base.cause === "assertion") {
        classification = "fixed"
        reasons.push(
          `base failed with an identified assertion cause on case(s) ${JSON.stringify(base.failingCases)}; candidate passes affirmatively`,
        )
      } else {
        classification = "inconclusive"
        reasons.push(
          `base failed without an identified assertion cause (${base.cause}); a red/green transition cannot be attributed`,
        )
      }
    } else if (!observationPasses(base) && !observationPasses(candidate)) {
      if (
        base.cause === "assertion" &&
        candidate.cause === "assertion" &&
        sameCaseSet(base.failingCases, candidate.failingCases) &&
        base.failingCases.length > 0
      ) {
        classification = "preexisting"
        reasons.push(
          `base and candidate fail with the same assertion cause on the same case(s) ${JSON.stringify(base.failingCases)}`,
        )
      } else {
        classification = "inconclusive"
        reasons.push(
          "base and candidate fail, but the causes or failing case sets differ; preexisting failure cannot be established",
        )
      }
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
