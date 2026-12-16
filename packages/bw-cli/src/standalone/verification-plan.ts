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
import { writeFileSync } from "node:fs"
import path from "node:path"
import { localCommandBackend, runWithBackend, type BackendResult } from "./execution-backend.ts"
import {
  buildPolicy,
  canonicalPolicyPath,
  probeEnforcement,
  restrictedVerifierBackend,
  validateMeasuredPolicy,
  verifyPolicyTargets,
  type EnforcementEvidence,
} from "./verifier-sandbox.ts"
import { createBoundaryContext, isWorkspaceTrusted } from "./security.ts"
import {
  isTestRunnerInvocation,
  observedResultsAffirmPass,
  parseObservedTestOutput,
  parseObservedTestResults,
  stripTestFormatting,
  type ObservedTestOutcome,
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
  /**
   * R4-020: backend capture was truncated (head/tail retained, middle
   * omitted). A plausible-looking summary inside the retained window is
   * NOT complete observation — classification must be inconclusive.
   */
  readonly truncated?: boolean
  /** Coarse failure cause derived from output; `setup` = module/runner could not start. */
  readonly cause: FailureCause
  /**
   * R4-020: assertion identity of the failure -- the failing output's
   * assertion fingerprint (first assertion line + case set). Two runs
   * failing the same NAMED case on DIFFERENT assertions have different
   * causes and can never classify as preexisting/fixed.
   */
  readonly assertionIdentity?: string
  /** Stable failing case identities (TAP `not ok` names), sorted. */
  readonly failingCases: readonly string[]
  /** Stable passing case identities (TAP `ok` names), sorted. */
  readonly passingCases: readonly string[]
  /**
   * R3-003: total executed cases from the runner summary (passes + failures
   * + skipped). Present only when the runner vocabulary was parsed.
   */
  readonly totalCases?: number
  /**
   * R4-020 (round 3): parsed skip count. `fixed` requires executed
   * (non-skipped) coverage AND skip counts to be stable -- replacing a
   * required pass with a skip must never read as a fix.
   */
  readonly skippedCases?: number
  readonly outputDigest: string
}

export interface VerificationComparison {
  readonly version: 1
  readonly classification: ComparisonClassification
  readonly testPath: string
  readonly testBytesDigest: string
  readonly command: string
  /** R01/C14: required case identities carried through this comparison. */
  readonly expectedCaseIds?: readonly string[]
  readonly base: TreeRunObservation
  readonly candidate: TreeRunObservation
  /**
   * R4-020: EVERY candidate repeat observation (not just the first +
   * labels) -- disagreeing repeats are inspectable evidence, and the
   * classification is derived from all of them.
   */
  readonly candidateObservations?: readonly TreeRunObservation[]
  /** R4-020: candidate repetitions actually applied (bounded 1..3). */
  readonly candidateRepeats?: number
  readonly candidateRunLabels?: readonly string[]
  readonly reasons: readonly string[]
  /** Present only when a measured Seatbelt policy governed dispatch. */
  readonly enforcement?: EnforcementEvidence & { readonly policyPath: string }
}

export interface VerificationPlanInput {
  /** Workspace-relative test file path, identical in both trees. */
  readonly testPath: string
  /**
   * R01/C14: case identities this comparison must actually exercise.
   * When non-empty, a green sibling can never satisfy the comparison:
   * every required case must be observed (and, for `fixed`, pass on the
   * candidate; for `preexisting`, fail identically). Missing required
   * cases classify `inconclusive`, never `fixed`/`preexisting`.
   */
  readonly expectedCaseIds?: readonly string[]
  /**
   * Recheck c0551da: ALL test files the command exercises. Every one is
   * pinned by digest and must be byte-identical across trees; changing any
   * earlier file in a multi-file command invalidates the comparison.
   * Defaults to [testPath].
   */
  readonly testPaths?: readonly string[]
  /**
   * R3-002: additional protected inputs (expected-value helpers, fixtures,
   * runner configuration) declared by the frozen baseline. Byte-identity is
   * required across trees for these too; drift makes the comparison
   * inconclusive instead of crediting a weakened assertion.
   */
  readonly protectedPaths?: readonly string[]
  /**
   * BW-062/T062-01: confine comparison writes to a verifier-only policy.
   *
   * When supplied, both tree runs execute under one Seatbelt policy that denies writes to
   * `protectedTargets` — the author's evidence, the frozen baseline, and the pinned tests. The
   * policy is proven by a runtime denial control before anything is dispatched; if that control
   * cannot demonstrate enforcement, nothing runs and the comparison is inconclusive.
   *
   * Absent, behaviour is unchanged: local execution with detection only.
   */
  readonly confinement?: {
    readonly protectedTargets: readonly string[]
    readonly scratchDir: string
    /** A policy the caller already built and probed over the full protected set. When supplied the
     *  comparison runs under these exact bytes instead of building a second policy beside them. */
    readonly policyPath?: string
    readonly evidence?: EnforcementEvidence
    /**
     * Test-only continuity seam: invoked after the supplied policy has been
     * accepted and immediately before the first workload dispatch. It can
     * only simulate an external policy change; production callers do not set
     * it. The dispatch itself still revalidates the measured identity.
     */
    readonly onBeforeDispatch?: () => void
  }
  /** The exact command tokens to run in each tree (no shell). */
  readonly command: readonly string[]
  readonly baseDir: string
  readonly candidateDir: string
  /**
   * Candidate repetitions (R4-020: bounded 1..=3, default 2 at production
   * callers). Repeated runs must agree on named case identities; any
   * disagreement is retained as flaky/inconclusive, never silently
   * averaged away.
   */
  readonly candidateRepeats?: number
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly config?: StandaloneConfig
  readonly paths?: Paths
  /**
   * Execution authority for BOTH trees (recheck2 BW-062): the caller must name
   * the authorizing actor. Verification NEVER grants workspace trust itself —
   * compareVerificationTrees refuses to dispatch unless both trees are already
   * trusted in the supplied profile, or this authority explicitly covers them
   * (operator-invoked CLI with an approved contract). Missing authority yields
   * `inconclusive` with zero execution and zero trust-file changes.
   */
  readonly authority?: {
    readonly actor: string
    readonly baseDir: string
    readonly candidateDir: string
  }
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

/**
 * R3-003: an unexpected runtime exception is NOT an intended assertion.
 * The recheck showed a generic TypeError being classified as `assertion`,
 * which would let an exception-to-pass transition (or two identical crashes
 * at different sites) masquerade as a fix. These are detected before the
 * assertion path and turn the cause `unknown`, so `fixed`/`preexisting`
 * can never be earned from them.
 */
const EXCEPTION_PATTERNS: readonly RegExp[] = [
  /^\s*(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError):/m,
  /^\s*error:\s*(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError):/m,
  /UnhandledPromiseRejection|uncaughtException/i,
]

/**
 * Stable case identities: `<file-subtest>#<tap-number>:<title>`.
 *
 * Duplicate titles are distinguished by TAP number within their file subtest,
 * so a skipped `#1 required example` can never be "recovered" by a passing
 * duplicate `#2 required example` (recheck c0551da). Indented case lines under
 * `# Subtest: <file>` headers are attributed to that file.
 */
export function caseIdentities(output: string, kind: "pass" | "fail"): readonly string[] {
  const parsed = parseObservedTestOutput(output)
  if (parsed === null) return []
  const wanted: ObservedTestOutcome = kind === "pass" ? "pass" : "fail"
  const names = new Set<string>()
  for (const item of parsed.cases) {
    if (item.outcome === wanted) names.add(item.id)
  }
  return [...names].sort()
}

/**
 * R4-020: fingerprint of WHAT assertion failed, not just which case.
 * Uses the first assertion-style line (AssertionError / expected /
 * actual / not ok detail) plus the failing case set, so same-case
 * different-assertion failures never share an identity.
 */
function specAssertionIdentityOf(lines: readonly string[]): string {
  const start = lines.findIndex((line) => /^\s*✖\s*failing tests:\s*$/.test(line))
  if (start < 0) return ""
  const blocks: string[] = []
  let name: string | undefined
  let diag: string[] = []
  const flush = (): void => {
    if (name === undefined) return
    blocks.push(`${name}=${diag.length > 0 ? diag.join(" ").slice(0, 240) : "(no diagnostic)"}`)
  }
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!
    if (/^\s*test at\s/.test(line)) {
      flush()
      name = undefined
      diag = []
      continue
    }
    const header = /^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?\s?ms\)\s*$/.exec(line)
    if (header !== null) {
      flush()
      name = header[1]!
      diag = []
      continue
    }
    if (name === undefined) continue
    if (
      /AssertionError|ERR_ASSERTION/.test(line) ||
      /^\s*(?:expected|actual|operator|code):/.test(line)
    ) {
      diag.push(line.trim())
    }
  }
  flush()
  blocks.sort()
  return blocks.join("|")
}

function assertionIdentityOf(output: string): string {
  const lines = stripTestFormatting(output).split("\n")
  if (!lines.some((line) => /^not ok\b/.test(line.trim()))) return specAssertionIdentityOf(lines)
  // R4-020 (round 4): identity binds the DIAGNOSTIC BLOCK OF EVERY
  // failing case (case name + its AssertionError/expected/actual/stack
  // lines), sorted by case -- a changed secondary failure can no longer
  // hide behind the first case's fingerprint.
  const blocks: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!/^not ok\b/.test(trimmed)) continue
    const name = caseNameOf(trimmed.replace(/^not ok\s+\d*\s*/, ""))
    const window = lines.slice(i, i + 14)
    const diag = window.filter((l) =>
      /AssertionError|ERR_ASSERTION|expected|actual|deepStrictEqual|strictEqual|Error:|at\s/i.test(
        l,
      ),
    )
    const fingerprint =
      diag.length > 0
        ? diag
            .map((l) => l.trim())
            .join(" ")
            .slice(0, 240)
        : "(no diagnostic)"
    blocks.push(`${name}=${fingerprint}`)
  }
  blocks.sort()
  return blocks.join("|")
}

function failingCaseIdentities(output: string): readonly string[] {
  return caseIdentities(output, "fail")
}

/** Extract stable PASSING case identities from TAP output (recheck2). */
export function passingCaseIdentities(output: string): readonly string[] {
  return caseIdentities(output, "pass")
}

function caseNameOf(raw: string): string {
  return raw.replace(/\s+#.*$/, "").trim()
}

export function classifyFailureCause(
  exitCode: number | null,
  output: string,
  observed: ObservedTestResults | null,
  passing: boolean,
): FailureCause {
  if (passing) return "none"
  if (SETUP_PATTERNS.some((p) => p.test(output))) return "setup"
  // R3-003: a thrown runtime exception is not an intended assertion failure.
  if (EXCEPTION_PATTERNS.some((p) => p.test(output))) return "unknown"
  if (observed !== null && observed.failures > 0) return "assertion"
  if (failingCaseIdentities(output).length > 0) return "assertion"
  if (exitCode !== null && exitCode !== 0) return "unknown"
  return "unknown"
}

function defaultConfig(): StandaloneConfig {
  return {
    version: 1,
    endpointType: "local",
    baseURL: "http://127.0.0.1:8080/v1",
    model: "verification-plan",
    credential: { kind: "env", variable: "BW_VERIFICATION_UNUSED" },
    updatedAt: new Date().toISOString(),
  }
}

interface AppliedConfinement {
  readonly policyPath: string
  readonly evidence: EnforcementEvidence
}

/** A tree that was never executed. Used when confinement refuses before dispatch. */
function absent(tree: "base" | "candidate", testBytesDigest?: string): TreeRunObservation {
  return {
    tree,
    label: tree,
    exitCode: null,
    timedOut: false,
    cancelled: false,
    executionUncertain: true,
    ...(testBytesDigest !== undefined ? { testBytesDigest } : {}),
    observed: null,
    cause: "setup",
    failingCases: [],
    passingCases: [],
    outputDigest: digestOf(Buffer.from("not dispatched: verifier confinement refused")),
  }
}

async function runOnce(
  tree: "base" | "candidate",
  dir: string,
  input: VerificationPlanInput,
  label: string,
  testBytesDigest?: string,
  confinement?: AppliedConfinement,
): Promise<TreeRunObservation> {
  const timeoutMs = input.timeoutMs ?? 60_000
  const [exe, ...args] = input.command
  const env = scrubbedVerificationEnv(input.env ?? process.env)
  const dirs = input.paths ?? resolvePaths(env)
  const config = input.config ?? defaultConfig()
  // Recheck2 BW-062: verification NEVER persists workspace trust. Dispatch
  // requires prior authority: both trees already trusted in this profile, or
  // an explicit authority object naming exactly these two dirs. Otherwise the
  // run is uncertain/setup with zero execution and zero trust-file changes.
  const authorityCovers =
    input.authority !== undefined &&
    input.authority.actor.trim() !== "" &&
    path.resolve(input.authority.baseDir) === path.resolve(input.baseDir) &&
    path.resolve(input.authority.candidateDir) === path.resolve(input.candidateDir)
  const trusted =
    isWorkspaceTrusted(dirs.config, dir) ||
    (authorityCovers &&
      (path.resolve(dir) === path.resolve(input.baseDir) ||
        path.resolve(dir) === path.resolve(input.candidateDir)))
  if (!trusted) {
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
      passingCases: [],
      outputDigest: digestOf(
        Buffer.from(
          `verification tree ${dir} lacks execution authority (not trusted, no covering authority)`,
        ),
      ),
    }
  }
  // In-memory trust synthesis for explicitly authorized trees: the trust FILE
  // is never written; preparation sees a trusted boundary for this run only.
  const boundary = authorityCovers
    ? { ...createBoundaryContext(dir, dirs, config), trusted: true }
    : createBoundaryContext(dir, dirs, config)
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
      passingCases: [],
      outputDigest: digestOf(Buffer.from(preparedPrep.reason)),
    }
  }
  // The reporting backend is the one that actually executes: capability comes from the confinement
  // in force here, never from a caller-supplied flag.
  const backend = confinement
    ? restrictedVerifierBackend(config, {
        policyPath: confinement.policyPath,
        evidence: confinement.evidence,
        baseEnv: env,
      })
    : localCommandBackend(config, { baseEnv: env })
  const result: BackendResult<CommandRunResult> = await runWithBackend(
    backend,
    preparedPrep.prepared,
    {
      authorize: async () =>
        // Restricted: only explicitly authorized (or already-trusted) trees may
        // dispatch, and only the exact declared command tokens (exe is
        // closed over from input.command at runOnce entry; args never mutate).
        trusted && exe !== undefined && exe !== "",
      timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    },
  )
  const value = result.value
  const output = value?.output ?? ""
  const outputTruncated = value?.truncated === true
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
  const cause = classifyFailureCause(exitCode, output, observed, passing && !executionUncertain)
  const failingCasesList = failingCaseIdentities(output)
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
    // R4-020: truncation is uncertainty, carried into the observation.
    ...(outputTruncated ? { truncated: true } : {}),
    cause,
    ...(cause === "assertion" ? { assertionIdentity: assertionIdentityOf(output) } : {}),
    failingCases: failingCasesList,
    passingCases: passingCaseIdentities(output),
    // R3-003: total executed cases. A displaced/absent case changes this
    // count even when TAP numbering shifts a duplicate into its place.
    ...(observed !== null
      ? {
          totalCases: observed.passes + observed.failures + observed.skipped,
          skippedCases: observed.skipped,
        }
      : {}),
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
  // Recheck c0551da: pin EVERY test file the command exercises, not just one.
  // R3-002: protected inputs (helpers/fixtures/config from the frozen
  // baseline) are pinned the same way.
  const pinnedPaths =
    input.testPaths !== undefined && input.testPaths.length > 0
      ? [...input.testPaths]
      : [input.testPath]
  const protectedPaths = [...(input.protectedPaths ?? [])].filter((p) => !pinnedPaths.includes(p))
  const readPinned = (treeDir: string): { digests: Map<string, string>; missing: string[] } => {
    const digests = new Map<string, string>()
    const missing: string[] = []
    for (const rel of [...pinnedPaths, ...protectedPaths]) {
      const full = path.join(treeDir, rel)
      if (!existsSync(full)) missing.push(rel)
      else digests.set(rel, digestOf(readFileSync(full)))
    }
    return { digests, missing }
  }
  const basePinned = readPinned(input.baseDir)
  const candidatePinned = readPinned(input.candidateDir)
  const combinedDigest = (digests: Map<string, string>): string =>
    digestOf(
      Buffer.from(
        [...pinnedPaths, ...protectedPaths]
          .map((p) => `${p}:${digests.get(p) ?? "<missing>"}`)
          .join("\n"),
      ),
    )
  const baseDigest = combinedDigest(basePinned.digests)
  const candidateDigest = combinedDigest(candidatePinned.digests)
  const testBytesDigest = candidateDigest
  const baseBytes = basePinned.missing.length === 0 ? Buffer.from("present") : undefined
  const candidateBytes = candidatePinned.missing.length === 0 ? Buffer.from("present") : undefined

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
      passingCases: [],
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
          ? `test file(s) absent in the base tree: ${basePinned.missing.join(", ")}`
          : `test file(s) absent in the candidate tree: ${candidatePinned.missing.join(", ")}`,
      ],
    }
  }

  if (baseDigest !== candidateDigest) {
    const drifted = [...pinnedPaths, ...protectedPaths].filter(
      (p) => basePinned.digests.get(p) !== candidatePinned.digests.get(p),
    )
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
      passingCases: [],
      outputDigest: digestOf(Buffer.from("drift")),
    })
    return {
      version: 1,
      classification: "inconclusive",
      testPath: input.testPath,
      testBytesDigest,
      command: input.command.join(" "),
      base: drift("base", baseDigest),
      candidate: drift("candidate", candidateDigest),
      reasons: [
        `test bytes differ between base and candidate trees for: ${drifted.join(", ")}; comparison cannot attribute the outcome`,
      ],
    }
  }

  // Prove enforcement once, under the exact policy both runs will use, before dispatching either.
  let confinement: AppliedConfinement | undefined
  if (input.confinement !== undefined) {
    const refuse = (reasons: readonly string[]) => ({
      version: 1 as const,
      classification: "inconclusive" as const,
      testPath: input.testPath,
      testBytesDigest,
      command: input.command.join(" "),
      base: absent("base", testBytesDigest),
      candidate: absent("candidate", testBytesDigest),
      reasons: [...reasons],
    })
    let policyPath: string
    let evidence: EnforcementEvidence
    if (input.confinement.policyPath !== undefined && input.confinement.evidence !== undefined) {
      // Round 8: one policy governs the comparison and the verdict. Building a second one here
      // would make the digest describe bytes nobody executed.
      // Round 11: supplied bytes are still mutable. Resolve the caller's targets, require the
      // measured set to name exactly that canonical set, then validate the file's digest and
      // denied-target set against the measurement before accepting it. The restricted backend
      // repeats this check immediately before every launch.
      const suppliedTargets = verifyPolicyTargets(input.confinement.protectedTargets)
      if (!suppliedTargets.ok) {
        return refuse([
          "verifier confinement refused: protected targets are not resolvable",
          ...suppliedTargets.problems,
        ])
      }
      const measuredTargets = new Set(
        input.confinement.evidence.protectedPaths.map((target) => canonicalPolicyPath(target).path),
      )
      const suppliedCanonical = new Set(suppliedTargets.canonical)
      const missingMeasured = [...suppliedCanonical].filter(
        (target) => !measuredTargets.has(target),
      )
      const extraMeasured = [...measuredTargets].filter((target) => !suppliedCanonical.has(target))
      if (missingMeasured.length > 0 || extraMeasured.length > 0) {
        return refuse([
          "verifier confinement refused: supplied protected targets do not match the measured canonical set",
          ...missingMeasured.map((target) => `measured policy does not protect: ${target}`),
          ...extraMeasured.map(
            (target) => `measured evidence names an unrequested target: ${target}`,
          ),
        ])
      }
      const continuity = validateMeasuredPolicy(
        input.confinement.policyPath,
        input.confinement.evidence,
      )
      if (!continuity.ok) {
        return refuse([`verifier confinement refused: ${continuity.reason}`])
      }
      policyPath = input.confinement.policyPath
      evidence = input.confinement.evidence
    } else if (
      input.confinement.policyPath !== undefined ||
      input.confinement.evidence !== undefined
    ) {
      return refuse([
        "verifier confinement refused: a supplied policy path and measured evidence must be provided together",
      ])
    } else {
      const targets = verifyPolicyTargets(input.confinement.protectedTargets)
      if (!targets.ok) {
        return refuse([
          "verifier confinement refused: protected targets are not resolvable",
          ...targets.problems,
        ])
      }
      // One policy file governs the comparison AND the probe. A disposable canary is added to it so
      // enforcement can be measured without aiming a write at the author's real artifacts.
      policyPath = path.join(input.confinement.scratchDir, "verifier-confinement.sb")
      const canary = {
        protectedFile: path.join(input.confinement.scratchDir, "policy-canary.jsonl"),
        scratchFile: path.join(input.confinement.scratchDir, "policy-scratch.txt"),
      }
      try {
        const measuredPolicyContent = buildPolicy([
          ...targets.canonical,
          canonicalPolicyPath(canary.protectedFile).path,
        ])
        writeFileSync(policyPath, measuredPolicyContent)
        evidence = probeEnforcement(targets.canonical, {
          policyPath,
          policyContent: measuredPolicyContent,
          canary,
        })
      } catch (error) {
        return refuse([
          `verifier confinement refused: policy could not be written (${String(error)})`,
        ])
      }
    }
    if (!evidence.enforced) {
      const failed = evidence.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`)
      return refuse([
        `verifier confinement refused: the runtime denial control could not demonstrate enforcement (${evidence.reason})`,
        ...failed,
      ])
    }
    confinement = { policyPath, evidence }
  }

  // Test-only seam for R3-001 continuity: any change made here occurs after acceptance of the
  // supplied identity and before the first launch. The backend must still refuse at execute().
  try {
    input.confinement?.onBeforeDispatch?.()
  } catch (error) {
    const baseRefusal = absent("base", testBytesDigest)
    const candidateRefusal = absent("candidate", testBytesDigest)
    return {
      version: 1,
      classification: "inconclusive",
      testPath: input.testPath,
      testBytesDigest,
      command: input.command.join(" "),
      base: baseRefusal,
      candidate: candidateRefusal,
      reasons: [
        `verifier confinement refused: before-dispatch continuity check failed (${String(error)})`,
      ],
    }
  }

  if (confinement !== undefined) {
    const continuity = validateMeasuredPolicy(confinement.policyPath, confinement.evidence)
    if (!continuity.ok) {
      return {
        version: 1,
        classification: "inconclusive",
        testPath: input.testPath,
        testBytesDigest,
        command: input.command.join(" "),
        base: absent("base", testBytesDigest),
        candidate: absent("candidate", testBytesDigest),
        reasons: [`verifier confinement refused: ${continuity.reason}`],
      }
    }
  }

  const base = await runOnce("base", input.baseDir, input, "base", baseDigest, confinement)
  const candidate = await runOnce(
    "candidate",
    input.candidateDir,
    input,
    "candidate",
    candidateDigest,
    confinement,
  )
  const repeats = Math.min(3, Math.max(1, input.candidateRepeats ?? 2))
  const candidateRuns: TreeRunObservation[] = [candidate]
  for (let i = 1; i < repeats; i += 1) {
    candidateRuns.push(
      await runOnce(
        "candidate",
        input.candidateDir,
        input,
        `candidate#${i + 1}`,
        candidateDigest,
        confinement,
      ),
    )
  }

  let classification: ComparisonClassification
  const allRuns = [base, ...candidateRuns]

  // R01/C14: when the plan names required cases, every one must be observed
  // executed in BOTH trees (pass or fail). A required case that never ran
  // (skipped, filtered, displaced) can earn neither `fixed` nor
  // `preexisting` — the comparison is inconclusive regardless of siblings.
  const requiredCaseIds = input.expectedCaseIds ?? []
  const requiredGap = ((): string | undefined => {
    if (requiredCaseIds.length === 0) return undefined
    const executed = (o: TreeRunObservation): ReadonlySet<string> =>
      new Set([...o.passingCases, ...o.failingCases])
    const baseExecuted = executed(base)
    const candExecuted = candidateRuns.map(executed)
    const missingBase = requiredCaseIds.filter((id) => !baseExecuted.has(id))
    const missingCand = requiredCaseIds.filter((id) => candExecuted.some((s) => !s.has(id)))
    if (missingBase.length === 0 && missingCand.length === 0) return undefined
    return `required case(s) ${[...new Set([...missingBase, ...missingCand])].join(", ")} were not executed in every run (skipped/absent cases prove nothing)`
  })()

  if (
    requiredGap !== undefined &&
    !(
      allRuns.some((o) => o.truncated === true) ||
      allRuns.some((o) => o.executionUncertain) ||
      allRuns.some((o) => o.timedOut || o.cancelled)
    )
  ) {
    classification = "inconclusive"
    reasons.push(requiredGap)
  } else if (allRuns.some((o) => o.truncated === true)) {
    classification = "inconclusive"
    reasons.push(
      "a run's output capture was truncated (middle omitted); a plausible summary in the retained window is incomplete observation",
    )
  } else if (allRuns.some((o) => o.executionUncertain)) {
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
      // Recheck2: fixed requires the SAME named cases that failed on base to
      // pass on candidate. A suite-level pass while the target case is skipped
      // (or absent) is not a fix — an unrelated green case proves nothing.
      // R3-003: the executed-case COUNT must also match. A conditionally
      // absent required case lets a duplicate inherit its TAP number; the
      // count change exposes the displacement. Every repeated candidate run
      // must show the same recovered identities.
      const baseFailing = base.failingCases
      // R4-020: stability means totals are not DEMONSTRABLY changed.
      // Symmetric absence (unparsed vocabulary on both sides) cannot
      // prove displacement; a known total on one side mismatching the
      // other (known or absent) is ambiguous and refuses `fixed`.
      const countStable = candidateRuns.every((o) => {
        if (base.totalCases === undefined && o.totalCases === undefined) return true
        if (o.totalCases !== base.totalCases) return false
        // R4-020: newly skipped required coverage is displacement even
        // when the total is preserved.
        if (base.skippedCases !== undefined && o.skippedCases !== undefined)
          return o.skippedCases === base.skippedCases
        return o.skippedCases === base.skippedCases
      })
      const allRepeatsRecover =
        baseFailing.length > 0 &&
        candidateRuns.every((o) => baseFailing.every((c) => o.passingCases.includes(c)))
      const allRecovered = allRepeatsRecover && countStable
      if (base.cause === "assertion" && base.assertionIdentity !== undefined && allRecovered) {
        classification = "fixed"
        reasons.push(
          `base failed with an identified assertion cause on case(s) ${JSON.stringify(baseFailing)}; the same case(s) pass on candidate`,
        )
      } else {
        classification = "inconclusive"
        reasons.push(
          base.cause !== "assertion"
            ? `base failed without an identified assertion cause (${base.cause}); a red/green transition cannot be attributed`
            : !countStable
              ? `executed case count changed between base (${base.totalCases}) and candidate; a required case may be absent or displaced (ambiguous)`
              : `candidate passes overall but the base failing case(s) ${JSON.stringify(baseFailing)} are not all passing on every candidate run (skipped/absent cases prove nothing)`,
        )
      }
    } else if (!observationPasses(base) && !observationPasses(candidate)) {
      const coverageStable = candidateRuns.every((o) => {
        if (base.totalCases === undefined && o.totalCases === undefined) return true
        return o.totalCases === base.totalCases && o.skippedCases === base.skippedCases
      })
      const allRepeatsPreexisting =
        base.cause === "assertion" &&
        base.assertionIdentity !== undefined &&
        base.failingCases.length > 0 &&
        coverageStable &&
        candidateRuns.every(
          (o) =>
            o.cause === "assertion" &&
            o.assertionIdentity === base.assertionIdentity &&
            sameCaseSet(base.failingCases, o.failingCases),
        )
      if (allRepeatsPreexisting) {
        classification = "preexisting"
        reasons.push(
          `base and candidate fail with the same assertion cause on the same case(s) ${JSON.stringify(base.failingCases)}`,
        )
      } else {
        classification = "inconclusive"
        reasons.push(
          "base and candidate fail, but the causes or failing case sets differ across runs (named cases compared per repeat); preexisting failure cannot be established",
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
    ...(input.expectedCaseIds !== undefined && input.expectedCaseIds.length > 0
      ? { expectedCaseIds: [...input.expectedCaseIds] }
      : {}),
    // The evidence the backend produced, not a claim the caller supplied. Absent when confinement
    // was not requested, so a reader can never infer enforcement from a missing field.
    ...(confinement !== undefined
      ? { enforcement: { ...confinement.evidence, policyPath: confinement.policyPath } }
      : {}),
    testPath: input.testPath,
    testBytesDigest,
    command: input.command.join(" "),
    base,
    candidate,
    // R4-020: repeat count actually applied (bounded 1..3) is evidence.
    candidateRepeats: repeats,
    candidateRunLabels: candidateRuns.map((o) => o.label),
    candidateObservations: candidateRuns,
    reasons,
  }
}
