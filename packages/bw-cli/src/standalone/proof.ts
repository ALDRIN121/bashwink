/**
 * ProofPack manifest builder, structural ClaimGuard, terminal ProofSummary renderer,
 * and evidence/proof export helpers (`BW-060`, `BW-061`, `BW-017`).
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import {
  verify as verifyEvidenceFile,
  canonical,
  redact,
  type EvidenceEntry,
} from "../../../bw-evidence/src/recorder.ts"
import { validateContract, type TaskContract } from "../contract.ts"
import { governVerification } from "./verification-governor.ts"
import {
  isStaticCheckInvocation,
  observedResultsAffirmPass,
  runsTestFileDirectly,
} from "./test-results.ts"
import {
  evaluateClaims,
  TEST_PASS_CLAIM_PATTERN,
  validateClaimEvaluations,
} from "./claim-evaluator.ts"
import type {
  ClaimStatus,
  CommandOutcomeRecord,
  CriterionOutcomeRecord,
  ManualReviewRecord,
  ProofCheckRecord,
  ProofPackManifest,
  RunSummaryRecord,
  TaskResult,
  TestIntegrityFinding,
  WorkspaceBaseline,
} from "./types.ts"

const FALSE_CLAIM_PATTERN = TEST_PASS_CLAIM_PATTERN

const TEST_FILTER_FLAGS = new Set([
  "--grep",
  "-g",
  "-t",
  "--test-name-pattern",
  "-k",
  "--skip",
  "--passWithNoTests",
  "--only",
])

export function fileSha256(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex")
  } catch {
    return undefined
  }
}

function commandTokenForDisplay(token: string): string {
  // Preserve argv boundaries for paths with spaces (common on Windows) when the
  // command is later re-tokenized for ProofPack verification.
  return /[\s"']/.test(token) ? `"${token.replace(/"/g, '\\"')}"` : token
}

function commandString(cmd: CommandOutcomeRecord): string {
  return [cmd.command, ...cmd.args].map(commandTokenForDisplay).join(" ").trim()
}

function normalizeExeName(exe: string): string {
  const trimmed = exe.trim()
  // Split on both separators: a ProofPack produced on Windows must verify anywhere.
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "")
}

export function tokenizeCommandLine(
  commandLine: string,
  platform: NodeJS.Platform = process.platform,
): {
  readonly tokens: string[]
  readonly hasShellMeta: boolean
} {
  const tokens: string[] = []
  let current = ""
  let inSingle = false
  let inDouble = false
  let hasToken = false
  let hasShellMeta = false
  const windowsPathSyntax =
    platform === "win32" || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(commandLine.trim().replace(/^["']/, ""))

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!
    if (ch === "\\" && !inSingle && i + 1 < commandLine.length) {
      const next = commandLine[i + 1]!
      // Windows paths use `\` as a separator; only `\"` inside quotes is an escape there.
      if (windowsPathSyntax && next !== '"') {
        current += ch
        hasToken = true
        continue
      }
      current += next
      hasToken = true
      i += 1
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      hasToken = true
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      hasToken = true
      continue
    }
    if (!inSingle && !inDouble) {
      if (ch === "&" || ch === "|" || ch === ";" || ch === "<" || ch === ">" || ch === "`") {
        hasShellMeta = true
      }
      if (ch === "$" && commandLine[i + 1] === "(") {
        hasShellMeta = true
      }
      if (/\s/.test(ch)) {
        if (hasToken) {
          tokens.push(current)
          current = ""
          hasToken = false
        }
        continue
      }
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return { tokens, hasShellMeta }
}

/**
 * A `test` is a runner that must show at least one executed pass. The same command shapes are
 * parsed at execution (`isTestRunnerInvocation`), so exit 0 alone never reaches this as a pass.
 */
function runsTests(cmd: CommandOutcomeRecord): boolean {
  const exe = normalizeExeName(cmd.command)
  const a0 = (cmd.args[0] ?? "").toLowerCase()
  const a1 = (cmd.args[1] ?? "").toLowerCase()
  if (
    exe === "pytest" ||
    exe === "vitest" ||
    exe === "jest" ||
    exe === "mocha" ||
    exe === "ava" ||
    exe === "tap"
  ) {
    return true
  }
  if (exe === "node" && cmd.args.includes("--test")) return true
  if (
    (exe === "python" || exe === "python3") &&
    a0 === "-m" &&
    (a1 === "pytest" || a1 === "unittest")
  ) {
    return true
  }
  if (exe === "go" && a0 === "test") return true
  if (exe === "cargo" && a0 === "test") return true
  return (
    (exe === "npm" || exe === "pnpm" || exe === "yarn" || exe === "bun") &&
    (a0 === "test" || (a0 === "run" && a1 === "test"))
  )
}

function checkKind(cmd: CommandOutcomeRecord): "test" | "static" | "command" {
  if (cmd.noDeclaredTests === true) return "command"
  if (cmd.observedResults !== undefined || runsTests(cmd)) return "test"
  return isStaticCheckInvocation(cmd.command, cmd.args) ? "static" : "command"
}

export function matchesCriterionCommand(
  declaredCommand: string,
  observedCmd: CommandOutcomeRecord,
  expectedWorkspace?: string,
): boolean {
  const { tokens, hasShellMeta } = tokenizeCommandLine(declaredCommand.trim())
  if (tokens.length === 0 || hasShellMeta) return false
  if (expectedWorkspace && path.resolve(observedCmd.cwd) !== path.resolve(expectedWorkspace)) {
    return false
  }
  const declExe = normalizeExeName(tokens[0]!)
  const obsExe = normalizeExeName(observedCmd.command)
  if (!declExe || obsExe !== declExe) return false

  const declArgs = tokens.slice(1)
  if (observedCmd.args.length < declArgs.length) return false
  for (let i = 0; i < declArgs.length; i += 1) {
    if (observedCmd.args[i] !== declArgs[i]) return false
  }
  // Extra args cannot silently filter/narrow tests via flags or positional target paths.
  const SAFE_EXTRA_FLAGS = new Set(["--colors", "--no-colors", "--no-warnings"])
  const extraArgs = observedCmd.args.slice(declArgs.length)
  for (const extra of extraArgs) {
    const flagName = extra.split("=")[0]!
    if (TEST_FILTER_FLAGS.has(flagName)) return false
    if (!SAFE_EXTRA_FLAGS.has(flagName) && !flagName.startsWith("--reporter")) {
      return false
    }
  }
  return true
}

function sameCommandInvocation(a: CommandOutcomeRecord, b: CommandOutcomeRecord): boolean {
  if (normalizeExeName(a.command) !== normalizeExeName(b.command)) return false
  if (a.args.length !== b.args.length) return false
  return (
    a.args.every((val, idx) => val === b.args[idx]) && path.resolve(a.cwd) === path.resolve(b.cwd)
  )
}

export interface BuildProofPackInput {
  readonly runId: string
  readonly workspace?: string
  readonly outcome: RunSummaryRecord["outcome"]
  readonly finalText: string
  readonly baseline?: WorkspaceBaseline
  readonly commands: readonly CommandOutcomeRecord[]
  readonly changedFiles: readonly string[]
  readonly changedTests: readonly string[]
  readonly testIntegrity: readonly TestIntegrityFinding[]
  readonly contract?: TaskContract
  readonly evidenceFile: string
  readonly lastMutationOrder?: number
  readonly unobservableMutations?: boolean
  readonly finalTreeDigest?: string
  /** Trusted human observations. Only records bound to this run, contract and final tree count. */
  readonly manualReviews?: readonly ManualReviewRecord[]
  /**
   * BW-064 risk governor inputs. When the changed-file set escalates the required
   * evidence tier, `verified` additionally requires independent evidence and,
   * at the top tier, an explicit user confirmation for this run.
   */
  readonly prompt?: string
  readonly independentEvidence?: boolean
  readonly userConfirmed?: boolean
  /** R01: requested test files frozen from the prompt/contract before execution. */
  readonly requestedTestFiles?: readonly string[]
  /** R01: required case identities from the approved check plan. */
  readonly requiredCaseIds?: readonly string[]
}

const TREE_DIGEST_PATTERN = /^[a-f0-9]{64}$/

/**
 * The last review that counts for a criterion in this run. A review counts only when it names
 * this run, this contract revision and (when the run produced one) the final tree digest.
 * A later review supersedes an earlier one for the same criterion.
 */
function effectiveManualReview(
  reviews: readonly ManualReviewRecord[] | undefined,
  criterionId: string,
  contract: TaskContract,
  runId: string,
  finalTreeDigest: string | undefined,
): ManualReviewRecord | undefined {
  if (!reviews) return undefined
  let effective: ManualReviewRecord | undefined
  for (const review of reviews) {
    if (review.criterionId !== criterionId) continue
    if (review.runId !== runId) continue
    if (review.contractId !== contract.id || review.contractRevision !== contract.revision) continue
    if (
      finalTreeDigest !== undefined &&
      TREE_DIGEST_PATTERN.test(finalTreeDigest) &&
      review.finalTreeDigest !== finalTreeDigest
    )
      continue
    effective = review
  }
  return effective
}

export function buildProofPack(input: BuildProofPackInput): ProofPackManifest {
  const evVerify = existsSync(input.evidenceFile)
    ? verifyEvidenceFile(input.evidenceFile)
    : { ok: false as const, entries: 0, reason: "evidence log not created" }
  const evidenceChainOk = evVerify.ok
  const evidenceEntries = evVerify.entries

  const rawChecks: ProofCheckRecord[] = []
  const lastMutationOrder = input.lastMutationOrder

  for (const [idx, cmd] of input.commands.entries()) {
    const cmdText = commandString(cmd)
    const kind = checkKind(cmd)
    if (cmd.decision === "denied") {
      rawChecks.push({
        id: `cmd-${idx + 1}`,
        name: cmdText,
        kind,
        status: "not_run",
        command: cmdText,
        cwd: cmd.cwd,
        ...(cmd.outputDigest ? { outputDigest: cmd.outputDigest } : {}),
        ...(cmd.evidenceSeq !== undefined ? { evidenceSeq: cmd.evidenceSeq } : {}),
        ...(cmd.evidenceHash ? { evidenceHash: cmd.evidenceHash } : {}),
      })
      continue
    }
    // Audit BW-092: for a recognized test-runner invocation, exit 0 alone is not a
    // pass. The runner's observed summary (parsed at execution, sealed here) must
    // affirmatively show executed passes and no failures; skipped-only, TODO-only
    // and filtered-to-zero suites fail the check instead of certifying. A summary that cannot
    // be read shows neither: that check is `not_parsed`, which certifies nothing either.
    const observed = cmd.observedResults
    const testRunnerNoAffirmativeResults =
      kind === "test" &&
      (cmd.observedUnparsed === true ||
        (observed !== undefined && !observedResultsAffirmPass(observed)))
    const passed =
      !cmd.timedOut &&
      cmd.signal === null &&
      cmd.exitCode === 0 &&
      !cmd.zeroTestsDetected &&
      !cmd.executionUncertain &&
      !testRunnerNoAffirmativeResults
    const notParsed =
      kind === "test" &&
      cmd.observedUnparsed === true &&
      !cmd.timedOut &&
      cmd.signal === null &&
      cmd.exitCode === 0 &&
      !cmd.zeroTestsDetected &&
      !cmd.executionUncertain
    const isStale =
      passed &&
      lastMutationOrder !== undefined &&
      cmd.actionOrder !== undefined &&
      cmd.actionOrder < lastMutationOrder
    const exploratory =
      !passed &&
      cmd.exitCode === 128 &&
      !cmd.timedOut &&
      cmd.signal === null &&
      input.baseline?.mode === "filesystem" &&
      input.workspace !== undefined &&
      path.resolve(cmd.cwd) === path.resolve(input.workspace) &&
      normalizeExeName(cmd.command) === "git" &&
      cmd.args[0] === "status" &&
      cmd.args.slice(1).every((arg) => arg === "--short" || arg === "-s")
    rawChecks.push({
      id: `cmd-${idx + 1}`,
      name: cmdText,
      kind,
      status: passed ? "passed" : notParsed ? "not_parsed" : "failed",
      ...(exploratory ? { exploratory: true } : {}),
      command: cmdText,
      cwd: cmd.cwd,
      exitCode: cmd.exitCode,
      ...(cmd.outputDigest ? { outputDigest: cmd.outputDigest } : {}),
      ...(cmd.evidenceSeq !== undefined ? { evidenceSeq: cmd.evidenceSeq } : {}),
      ...(cmd.evidenceHash ? { evidenceHash: cmd.evidenceHash } : {}),
      ...(isStale ? { stale: true } : {}),
      ...(cmd.treeDigest ? { treeDigest: cmd.treeDigest } : {}),
      ...(cmd.observedResults
        ? {
            observedPasses: cmd.observedResults.passes,
            observedFailures: cmd.observedResults.failures,
            observedSkipped: cmd.observedResults.skipped,
          }
        : {}),
      // R01: seal exact argv and executed cases; coverage is derived from
      // these, never by re-splitting the display command.
      observedArgv: [cmd.command, ...cmd.args],
      ...(cmd.observedCases !== undefined ? { observedCases: cmd.observedCases } : {}),
      ...(cmd.observedPassingCases !== undefined
        ? { observedPassingCases: cmd.observedPassingCases }
        : {}),
      ...(cmd.observedFailingCases !== undefined
        ? { observedFailingCases: cmd.observedFailingCases }
        : {}),
      ...(cmd.observedUnparsed === true ? { observedUnparsed: true } : {}),
      ...(cmd.observedTotalsOnly === true ? { observedTotalsOnly: true } : {}),
    })
  }

  // Mark earlier failures as superseded only if the exact same invocation subsequently passed on the final state.
  const checks: ProofCheckRecord[] = rawChecks.map((chk, idx) => {
    if (chk.status !== "failed" && chk.status !== "not_parsed") return chk
    const failedCmd = input.commands[idx]!
    const hasLaterFreshPass = rawChecks.some((laterChk, laterIdx) => {
      if (laterIdx <= idx || laterChk.status !== "passed" || laterChk.stale) return false
      return sameCommandInvocation(failedCmd, input.commands[laterIdx]!)
    })
    return hasLaterFreshPass ? { ...chk, superseded: true } : chk
  })

  // R01: a passed test-kind check whose sealed summary does not affirm
  // (skipped-only, filtered, incomplete) is not fresh passing evidence;
  // counting it let `node --version` + paraphrase certify (C03).
  const freshPassingChecks = checks.filter(
    (c) =>
      c.status === "passed" &&
      !c.stale &&
      !(
        c.kind === "test" &&
        (c.observedUnparsed === true ||
          (c.observedPasses !== undefined &&
            !observedResultsAffirmPass({
              passes: c.observedPasses,
              failures: c.observedFailures ?? 0,
              skipped: c.observedSkipped ?? 0,
            })))
      ),
  )
  const freshPassingTests = freshPassingChecks.filter((c) => c.kind === "test")
  const stalePassingChecks = checks.filter((c) => c.status === "passed" && c.stale)
  const unresolvedFailedChecks = checks.filter(
    (c) => c.status === "failed" && !c.superseded && !c.exploratory,
  )
  const unreadableTests = checks.filter((c) => c.status === "not_parsed" && !c.superseded)

  const criteria: CriterionOutcomeRecord[] = []
  /** What kinds of check passed as the exact command that an approved criterion names. */
  const passedForCriterion = new Set<ProofCheckRecord["kind"]>()
  if (input.contract) {
    for (const c of input.contract.criteria) {
      if (c.status === "dropped") {
        criteria.push({
          id: c.id,
          statement: c.statement,
          required: c.required,
          status: "dropped",
        })
        continue
      }
      const review = effectiveManualReview(
        input.manualReviews,
        c.id,
        input.contract,
        input.runId,
        input.finalTreeDigest,
      )
      const manualOutcome = (base: CriterionOutcomeRecord): CriterionOutcomeRecord => {
        if (!review) return base
        const { reason: _droppedReason, ...rest } = base
        return {
          ...rest,
          status: review.verdict === "pass" ? "passed" : "failed",
          via: "manual" as const,
          reviewedBy: review.reviewer,
          reviewedAt: review.reviewedAt,
          ...(review.note ? { reason: review.note } : {}),
        }
      }
      const declaredCmd = c.command?.trim()
      if (!declaredCmd) {
        criteria.push(
          manualOutcome({
            id: c.id,
            statement: c.statement,
            required: c.required,
            status: "not_run",
            ...(c.check ? { checkId: c.check } : {}),
            ...(review ? {} : { reason: "No verification command is bound to this criterion." }),
          }),
        )
        continue
      }
      const matchingApproved = input.commands
        .map((cmd, idx) => ({ cmd, chk: checks[idx]! }))
        .filter(
          ({ cmd }) =>
            cmd.decision === "approved" &&
            matchesCriterionCommand(declaredCmd, cmd, input.workspace),
        )
      const lastEntry = matchingApproved.at(-1)
      if (!lastEntry) {
        criteria.push(
          manualOutcome({
            id: c.id,
            statement: c.statement,
            required: c.required,
            status: "not_run",
            checkId: declaredCmd,
            ...(review ? {} : { reason: `Required command '${declaredCmd}' was not run.` }),
          }),
        )
      } else if (
        lastEntry.chk.status === "passed" &&
        !lastEntry.chk.stale &&
        typeof input.finalTreeDigest === "string" &&
        TREE_DIGEST_PATTERN.test(input.finalTreeDigest) &&
        lastEntry.chk.treeDigest === input.finalTreeDigest
      ) {
        passedForCriterion.add(lastEntry.chk.kind)
        criteria.push({
          id: c.id,
          statement: c.statement,
          required: c.required,
          status: "passed",
          checkId: declaredCmd,
          via: "command",
        })
      } else if (lastEntry.chk.status === "passed") {
        criteria.push(
          manualOutcome({
            id: c.id,
            statement: c.statement,
            required: c.required,
            status: "not_run",
            checkId: declaredCmd,
            ...(review
              ? {}
              : {
                  reason: `Command '${declaredCmd}' lacks matching evidence for the final workspace state.`,
                }),
          }),
        )
      } else {
        criteria.push(
          manualOutcome({
            id: c.id,
            statement: c.statement,
            required: c.required,
            status: "failed",
            checkId: declaredCmd,
            ...(review
              ? {}
              : {
                  reason:
                    lastEntry.chk.status === "not_parsed"
                      ? `Command '${declaredCmd}' exited 0, but its output has no readable test summary.`
                      : `Command '${declaredCmd}' exited ${lastEntry.cmd.exitCode ?? "unknown"}.`,
                }),
          }),
        )
      }
    }
  }

  const unverifiedReasons: string[] = []
  const hasManualPass = criteria.some((cr) => cr.via === "manual" && cr.status === "passed")
  if (freshPassingChecks.length === 0 && !unresolvedFailedChecks.length && !hasManualPass) {
    unverifiedReasons.push("No successful verification command was observed on the final state.")
  }
  const noTestPassed = freshPassingTests.length === 0 && !hasManualPass
  // A lint or type check counts as the evidence only where the user approved it as the criterion.
  if (input.changedFiles.length > 0 && noTestPassed && !passedForCriterion.has("static")) {
    unverifiedReasons.push(
      "No recognized test or verification suite passed on the final state; review other checks manually.",
    )
  }
  if (
    input.changedFiles.length === 0 &&
    freshPassingChecks.length > 0 &&
    noTestPassed &&
    passedForCriterion.size === 0
  ) {
    unverifiedReasons.push(
      "Commands succeeded, but none of them was a test or an approved criterion, so nothing was verified.",
    )
  }
  if (noTestPassed && unverifiedReasons.length > 0) {
    if (freshPassingChecks.some((c) => c.kind === "static")) {
      unverifiedReasons.push("Lint or type checks passed; they do not show that any test ran.")
    }
    if (
      input.commands.some(
        (cmd) =>
          cmd.exitCode === 0 &&
          cmd.observedResults === undefined &&
          (cmd.noDeclaredTests === true || runsTestFileDirectly(cmd.command, cmd.args)),
      )
    ) {
      unverifiedReasons.push(
        "A test file exited 0 without reporting a test, so it is not counted as a passing test.",
      )
    }
  }
  if (!evidenceChainOk) {
    unverifiedReasons.push(`Evidence chain check failed (${evVerify.ok ? "" : evVerify.reason}).`)
  }
  if (input.baseline?.partial) {
    unverifiedReasons.push(
      `Workspace baseline scan was partial (${input.baseline.partialReason ?? "bounded"}); integrity is incomplete.`,
    )
  }
  if (input.unobservableMutations) {
    unverifiedReasons.push(
      "Workspace filesystem changes could not be fully observed because a scan was incomplete.",
    )
  }
  if (unresolvedFailedChecks.length > 0) {
    unverifiedReasons.push(`${unresolvedFailedChecks.length} executed command/check(s) failed.`)
  }
  if (unreadableTests.length > 0) {
    unverifiedReasons.push(
      `${unreadableTests.length} test command(s) exited 0 without a readable test summary, so they count neither as passed nor as failed.`,
    )
  }
  const declinedChecks = checks.filter((c) => c.status === "not_run")
  if (declinedChecks.length > 0) {
    unverifiedReasons.push(
      `${declinedChecks.length} proposed command/check(s) were not run (declined).`,
    )
  }
  if (input.testIntegrity.length > 0) {
    unverifiedReasons.push(
      `${input.testIntegrity.length} TestGuard integrity finding(s) recorded during run.`,
    )
  }
  if (stalePassingChecks.length > 0 && freshPassingChecks.length === 0) {
    unverifiedReasons.push(
      "Workspace was modified after the last passing verification command; re-run checks on the final state.",
    )
  }
  if (input.changedTests.length > 0 && freshPassingTests.length === 0 && !hasManualPass) {
    unverifiedReasons.push(
      "Test files were modified with no fresh passing verification command on the final state.",
    )
  } else if (input.changedFiles.length > 0 && freshPassingChecks.length === 0 && !hasManualPass) {
    unverifiedReasons.push(
      "Workspace files were modified without any fresh passing verification command.",
    )
  }
  if (input.contract) {
    if (input.contract.approval !== "approved") {
      unverifiedReasons.push("Task contract is not approved.")
    }
    for (const cr of criteria) {
      if (cr.required && (cr.status === "failed" || cr.status === "not_run")) {
        unverifiedReasons.push(`Required contract criterion '${cr.id}' is ${cr.status}.`)
      }
    }
  }
  const claimsSuccessInText = FALSE_CLAIM_PATTERN.test(input.finalText)
  if (claimsSuccessInText && freshPassingChecks.length === 0) {
    unverifiedReasons.push(
      "Model output claimed passing checks/tests without observed fresh passing command evidence.",
    )
  }

  const claimEvaluation = evaluateClaims({
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    finalText: input.finalText,
    checks,
    changedFiles: input.changedFiles,
    changedTests: input.changedTests,
    ...(input.requestedTestFiles !== undefined
      ? { requestedTestFiles: input.requestedTestFiles }
      : {}),
    ...(input.requiredCaseIds !== undefined ? { requiredCaseIds: input.requiredCaseIds } : {}),
  })
  for (const reason of claimEvaluation.reasons) unverifiedReasons.push(reason)

  // BW-064: risk-based governor. A would-be verified claim over high-risk
  // changes (auth/session/crypto/destructive surfaces) requires independent
  // evidence plus explicit user confirmation; below-tier evidence downgrades
  // the claim instead of certifying it.
  if (unverifiedReasons.length === 0) {
    const governor = governVerification({
      changedFiles: input.changedFiles,
      hasBoundCheckEvidence: freshPassingChecks.length > 0 || criteria.length === 0,
      hasIndependentEvidence: input.independentEvidence === true,
      hasUserConfirmation: input.userConfirmed === true,
    })
    if (!governor.allowsVerified) {
      for (const reason of governor.reasons) {
        if (reason !== `evidence satisfies tier '${governor.tier}'`) {
          unverifiedReasons.push(`Verification governor: ${reason}`)
        }
      }
    }
  }

  let claimStatus: ClaimStatus
  if (input.outcome === "cancelled") {
    claimStatus = "cancelled"
  } else if (input.outcome === "budget_stopped") {
    claimStatus = "budget_stopped"
  } else if (input.outcome === "failed") {
    claimStatus = "failed"
  } else if (input.outcome === "uncertain") {
    claimStatus = "inconclusive"
  } else if (unverifiedReasons.length === 0) {
    claimStatus = "verified"
  } else if (
    unresolvedFailedChecks.length > 0 ||
    input.testIntegrity.length > 0 ||
    input.unobservableMutations ||
    Boolean(input.baseline?.partial) ||
    criteria.some((cr) => cr.required && cr.status === "failed") ||
    !evidenceChainOk
  ) {
    claimStatus = "inconclusive"
  } else {
    claimStatus = "done_unverified"
  }

  return {
    version: 1,
    runId: input.runId,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.baseline ? { baseline: input.baseline } : {}),
    checks,
    criteria,
    testIntegrity: input.testIntegrity,
    ...(claimEvaluation.evaluations.length > 0
      ? { claimEvaluations: claimEvaluation.evaluations }
      : {}),
    ...(input.requestedTestFiles !== undefined && input.requestedTestFiles.length > 0
      ? { requestedTestFiles: input.requestedTestFiles }
      : {}),
    verified: claimStatus === "verified",
    claimStatus,
    unverifiedReasons,
    governorEvidence: {
      independent: input.independentEvidence === true,
      confirmed: input.userConfirmed === true,
    },
    changedFiles: input.changedFiles,
    ...(input.unobservableMutations ? { unobservableMutations: true } : {}),
    ...(input.manualReviews && input.manualReviews.length > 0
      ? { manualReviews: [...input.manualReviews] }
      : {}),
    evidenceFile: input.evidenceFile,
    evidenceEntries,
    evidenceChainOk,
  }
}

/**
 * Seal a manual review into the evidence chain and rebuild the proof. The caller supplies the
 * recorder entry already written with tool `manual_review`; the review is then bound by the
 * same unkeyed chain anchor as the proof itself. Reviews recorded after sealing require a
 * fresh seal, which is exactly the `proof review` CLI flow.
 */
export function attachManualReviews(
  manifest: ProofPackManifest,
  reviews: readonly ManualReviewRecord[],
): ProofPackManifest {
  const contract = manifest.binding?.contract
  if (!contract) {
    throw new Error("Manual reviews can only attach to a sealed (version 2) proof")
  }
  const allReviews = [...(manifest.manualReviews ?? []), ...reviews]
  const criteria: ProofPackManifest["criteria"] = manifest.criteria.map((criterion) => {
    if (!contract) return criterion
    const review = effectiveManualReview(
      allReviews,
      criterion.id,
      contract,
      manifest.runId,
      manifest.binding?.finalTreeDigest,
    )
    if (!review || criterion.status === "dropped") return criterion
    if (criterion.via === "command" && criterion.status === "passed") return criterion
    const { reason: _oldReason, ...rest } = criterion
    return {
      ...rest,
      status: review.verdict === "pass" ? "passed" : "failed",
      via: "manual" as const,
      reviewedBy: review.reviewer,
      reviewedAt: review.reviewedAt,
      ...(review.note ? { reason: review.note } : {}),
    }
  })
  // Recheck2 BW-064: manual review NEVER satisfies the risk governor. The
  // stamped governor evidence (or its absence) is re-applied here so a
  // review cannot erase below-tier blockers; the terminal's upgrade path
  // additionally requires governor allowance before verifying.
  const governor = governVerification({
    changedFiles: manifest.changedFiles,
    hasBoundCheckEvidence: manifest.checks.some((c) => c.status === "passed" && !c.stale),
    hasIndependentEvidence: manifest.governorEvidence?.independent === true,
    hasUserConfirmation: manifest.governorEvidence?.confirmed === true,
  })
  const governorReasons = governor.allowsVerified
    ? []
    : governor.reasons
        .filter((r) => r !== `evidence satisfies tier '${governor.tier}'`)
        .map((r) => `Verification governor: ${r}`)
  const keptReasons = manifest.unverifiedReasons.filter((r) => !/governor/i.test(r))
  return {
    ...manifest,
    criteria,
    unverifiedReasons: [...keptReasons, ...governorReasons],
    manualReviews: allReviews,
  }
}

/** A chain anchor detects edited exports. It is not a signature against an owner who rewrites the whole chain. */
export function sanitizeProofMaterial(
  manifest: ProofPackManifest,
  contract: TaskContract | undefined,
  secret?: string,
): { manifest: ProofPackManifest; contract?: TaskContract } {
  const secrets = secret ? [secret] : []
  return {
    manifest: redact(manifest, 0, secrets) as ProofPackManifest,
    ...(contract ? { contract: redact(contract, 0, secrets) as TaskContract } : {}),
  }
}

export function proofBindingDigest(
  manifest: ProofPackManifest,
  contract: TaskContract | undefined,
  finalTreeDigest: string | undefined,
): string {
  const { binding: _binding, version: _version, evidenceEntries: _entries, ...payload } = manifest
  return createHash("sha256")
    .update(
      canonical({ payload, contract: contract ?? null, finalTreeDigest: finalTreeDigest ?? null }),
    )
    .digest("hex")
}

export function sealProofPack(
  manifest: ProofPackManifest,
  contract: TaskContract | undefined,
  finalTreeDigest: string | undefined,
  anchor: EvidenceEntry,
): ProofPackManifest {
  const expected = proofBindingDigest(manifest, contract, finalTreeDigest)
  const input = anchor.payload.input
  if (
    anchor.call.tool !== "proof_binding" ||
    anchor.call.sessionID !== manifest.runId ||
    anchor.phase !== "after" ||
    anchor.payload.status !== "completed" ||
    typeof input !== "object" ||
    input === null ||
    (input as Record<string, unknown>)["digest"] !== expected
  ) {
    throw new Error("Invalid proof binding anchor")
  }
  return {
    ...manifest,
    version: 2,
    evidenceEntries: anchor.seq,
    binding: {
      ...(contract ? { contract } : {}),
      ...(finalTreeDigest ? { finalTreeDigest } : {}),
      anchorSeq: anchor.seq,
      anchorHash: anchor.hash,
    },
  }
}

export function verifyProofPack(manifest: ProofPackManifest): {
  readonly ok: boolean
  readonly issues: readonly string[]
} {
  const issues: string[] = []
  if (manifest.version !== 1 && manifest.version !== 2)
    issues.push(`Unsupported ProofPack version: ${String(manifest.version)}`)
  const entriesBySeq = new Map<number, EvidenceEntry>()
  const beforeByCallId = new Map<string, EvidenceEntry>()
  if (!existsSync(manifest.evidenceFile)) {
    issues.push(`Missing evidence file: ${manifest.evidenceFile}`)
  } else {
    const ev = verifyEvidenceFile(manifest.evidenceFile)
    if (!ev.ok) {
      issues.push(`Evidence chain verification failed: ${ev.reason}`)
    } else {
      if (ev.entries < manifest.evidenceEntries) {
        issues.push(
          `Evidence file has fewer entries (${ev.entries}) than ProofPack declared (${manifest.evidenceEntries}).`,
        )
      }
      try {
        const lines = readFileSync(manifest.evidenceFile, "utf8")
          .split("\n")
          .filter((l) => l.trim().length > 0)
        for (const line of lines) {
          const parsed = JSON.parse(line) as EvidenceEntry
          entriesBySeq.set(parsed.seq, parsed)
          if (
            parsed.phase === "before" &&
            parsed.call.tool === "run_command" &&
            parsed.call.sessionID === manifest.runId
          ) {
            beforeByCallId.set(parsed.call.id, parsed)
          }
        }
      } catch {
        issues.push(`Could not parse evidence entries from ${manifest.evidenceFile}`)
      }
    }
  }
  if (manifest.version === 1 && (manifest.verified || manifest.claimStatus === "verified")) {
    issues.push("Legacy verified proof lacks an evidence-bound contract and final state.")
  }
  if (manifest.version === 2) {
    const binding = manifest.binding
    const anchor = binding ? entriesBySeq.get(binding.anchorSeq) : undefined
    const input = anchor?.payload.input
    if (
      !binding ||
      !anchor ||
      anchor.hash !== binding.anchorHash ||
      anchor.seq !== manifest.evidenceEntries ||
      anchor.phase !== "after" ||
      anchor.call.tool !== "proof_binding" ||
      anchor.call.sessionID !== manifest.runId ||
      anchor.payload.status !== "completed" ||
      typeof input !== "object" ||
      input === null ||
      (input as Record<string, unknown>)["digest"] !==
        proofBindingDigest(manifest, binding.contract, binding.finalTreeDigest)
    ) {
      issues.push("Proof binding is missing, changed, or does not match the evidence chain.")
    }
    if (binding?.contract && !validateContract(binding.contract).ok) {
      issues.push("Proof contract is malformed.")
    } else if (binding?.contract) {
      const contract = binding.contract
      if (contract.approval !== "approved") issues.push("Proof contract is not approved.")
      if (
        contract.criteria.length !== manifest.criteria.length ||
        new Set(contract.criteria.map((c) => c.id)).size !== contract.criteria.length
      ) {
        issues.push("Proof criteria differ from the approved contract.")
      }
      for (const [i, criterion] of contract.criteria.entries()) {
        const result = manifest.criteria[i]
        if (
          !result ||
          result.id !== criterion.id ||
          result.statement !== criterion.statement ||
          result.required !== criterion.required
        ) {
          issues.push(`Criterion '${criterion.id}' does not match the approved contract.`)
          continue
        }
        if (result.status === "passed" && result.via === "manual") {
          const review = effectiveManualReview(
            manifest.manualReviews,
            criterion.id,
            contract,
            manifest.runId,
            binding.finalTreeDigest,
          )
          if (
            !review ||
            review.verdict !== "pass" ||
            result.reviewedBy !== review.reviewer ||
            result.reviewedAt !== review.reviewedAt
          ) {
            issues.push(
              `Criterion '${criterion.id}' claims a manual pass without a matching bound review.`,
            )
          }
          // Audit BW-092: a historical-scope review attests to bytes as they stood
          // at the run, not to the current tree. It may record the observation but
          // can never support a verified claim. Fail closed for legacy records
          // sealed before scope existed.
          if (manifest.verified && review && review.scope !== "current") {
            issues.push(
              `Criterion '${criterion.id}' relies on a historical manual review; verified requires a current-tree review.`,
            )
          }
          if (review && typeof review.evidenceSeq === "number" && review.evidenceHash) {
            const entry = entriesBySeq.get(review.evidenceSeq)
            if (
              !entry ||
              entry.hash !== review.evidenceHash ||
              entry.phase !== "after" ||
              entry.call.tool !== "manual_review" ||
              entry.call.sessionID !== manifest.runId ||
              entry.payload.status !== "completed"
            ) {
              issues.push(
                `Criterion '${criterion.id}' manual review is not anchored in the evidence chain.`,
              )
            }
          }
        } else if (result.status === "passed") {
          const command = criterion.command?.trim()
          const matching = manifest.checks.some((check) => {
            if (
              check.status !== "passed" ||
              check.stale ||
              !check.command ||
              !check.cwd ||
              !binding.finalTreeDigest ||
              !/^[a-f0-9]{64}$/.test(binding.finalTreeDigest) ||
              check.treeDigest !== binding.finalTreeDigest
            )
              return false
            // Audit BW-092: sealed observed counts are part of the binding. A
            // test-runner check whose sealed summary shows no executed passes
            // (or any failures) can never satisfy a criterion, however it was sealed.
            if (
              check.observedUnparsed === true ||
              (check.observedPasses !== undefined &&
                !observedResultsAffirmPass({
                  passes: check.observedPasses,
                  failures: check.observedFailures ?? 0,
                  skipped: check.observedSkipped ?? 0,
                }))
            )
              return false
            const parsed = tokenizeCommandLine(check.command)
            const [exe, ...args] = parsed.tokens
            return Boolean(
              command &&
              exe &&
              !parsed.hasShellMeta &&
              matchesCriterionCommand(
                command,
                {
                  command: exe,
                  args,
                  cwd: check.cwd,
                  decision: "approved",
                  exitCode: check.exitCode ?? null,
                  signal: null,
                  timedOut: false,
                },
                manifest.workspace,
              ),
            )
          })
          if (!matching) issues.push(`Criterion '${criterion.id}' lacks its matching fresh check.`)
        }
        if (result.via === "manual" && result.status !== "passed") {
          const review = effectiveManualReview(
            manifest.manualReviews,
            criterion.id,
            contract,
            manifest.runId,
            binding.finalTreeDigest,
          )
          if (!review || review.verdict !== "fail") {
            issues.push(
              `Criterion '${criterion.id}' claims a manual outcome without a matching bound review.`,
            )
          }
        }
      }
    } else if (manifest.criteria.length > 0) {
      issues.push("Proof criteria lack an approved contract.")
    }
  }
  if (manifest.verified || manifest.claimStatus === "verified") {
    // A plain command that exited 0 verifies nothing by itself. Proofs sealed before lint and type
    // checks had their own kind name them `test` and are read as they were sealed.
    if (
      !manifest.criteria.some((c) => c.status === "passed") &&
      !manifest.checks.some((c) => c.kind === "test" && c.status === "passed" && !c.stale)
    ) {
      issues.push("ProofPack claims verified=true without a passed test or criterion.")
    }
    for (const issue of validateClaimEvaluations(
      manifest.claimEvaluations ?? [],
      manifest.checks,
      manifest.requestedTestFiles,
    )) {
      issues.push(issue)
    }
    for (const evaluation of manifest.claimEvaluations ?? []) {
      if (evaluation.required && evaluation.kind === "tests" && !evaluation.satisfied) {
        issues.push(
          `ProofPack claims verified=true despite an unsatisfied ${evaluation.kind} claim (${evaluation.id}).`,
        )
      }
    }
    if (!manifest.verified || manifest.claimStatus !== "verified") {
      issues.push(
        `ProofPack inconsistent verified (${String(manifest.verified)}) vs claimStatus (${manifest.claimStatus}).`,
      )
    }
    if (!manifest.evidenceChainOk) {
      issues.push("ProofPack claims verified=true while evidenceChainOk=false.")
    }
    if (manifest.unverifiedReasons.length > 0) {
      issues.push("ProofPack claims verified=true despite non-empty unverifiedReasons.")
    }
    // Recheck2 BW-064: offline verification re-applies the SAME governor.
    // A verified claim over high-risk changed files requires stamped
    // independent evidence plus run confirmation; missing either fails.
    {
      const gov = governVerification({
        changedFiles: manifest.changedFiles ?? [],
        hasBoundCheckEvidence: manifest.checks.some((c) => c.status === "passed" && !c.stale),
        hasIndependentEvidence: manifest.governorEvidence?.independent === true,
        hasUserConfirmation: manifest.governorEvidence?.confirmed === true,
      })
      if (!gov.allowsVerified) {
        for (const r of gov.reasons) {
          if (r !== `evidence satisfies tier '${gov.tier}'`) {
            issues.push(`Verification governor: ${r}`)
          }
        }
      }
    }
    if (manifest.baseline?.partial) {
      issues.push("ProofPack claims verified=true despite partial baseline scan.")
    }
    if (manifest.unobservableMutations) {
      issues.push("ProofPack claims verified=true despite unobservable workspace mutations.")
    }
    if (manifest.checks.some((c) => c.status === "failed" && !c.superseded && !c.exploratory)) {
      issues.push("ProofPack claims verified=true despite unresolved failed check(s).")
    }
    if (manifest.checks.some((c) => c.status === "not_parsed" && !c.superseded)) {
      issues.push("ProofPack claims verified=true despite a test summary that was not readable.")
    }
    for (const check of manifest.checks.filter((c) => c.exploratory)) {
      const tokens = tokenizeCommandLine(check.command ?? "").tokens
      if (
        check.status !== "failed" ||
        check.exitCode !== 128 ||
        manifest.baseline?.mode !== "filesystem" ||
        !manifest.workspace ||
        !check.cwd ||
        path.resolve(check.cwd) !== path.resolve(manifest.workspace) ||
        normalizeExeName(tokens[0] ?? "") !== "git" ||
        tokens[1] !== "status" ||
        !tokens.slice(2).every((arg) => arg === "--short" || arg === "-s")
      ) {
        issues.push(`Check '${check.id}' has an invalid exploratory classification.`)
      }
    }
    if (manifest.checks.some((c) => c.status === "not_run")) {
      issues.push("ProofPack claims verified=true despite declined/not_run check(s).")
    }
    if (manifest.checks.some((c) => c.status === "passed" && c.stale)) {
      const hasFresh = manifest.checks.some((c) => c.status === "passed" && !c.stale)
      if (!hasFresh) {
        issues.push("ProofPack claims verified=true with only stale check(s).")
      }
    }
    if (
      manifest.criteria.some((c) => c.required && (c.status === "failed" || c.status === "not_run"))
    ) {
      issues.push("ProofPack claims verified=true despite unmet required criterion.")
    }
    if (manifest.testIntegrity.length > 0) {
      issues.push("ProofPack claims verified=true despite TestGuard findings.")
    }
  }
  for (const chk of manifest.checks) {
    if (chk.status !== "passed") continue
    if (chk.evidenceSeq === undefined || !chk.evidenceHash) {
      issues.push(`Passed check '${chk.id}' lacks linked evidenceSeq/evidenceHash.`)
      continue
    }
    const evEntry = entriesBySeq.get(chk.evidenceSeq)
    if (!evEntry) {
      issues.push(`Passed check '${chk.id}' references missing evidence seq ${chk.evidenceSeq}.`)
      continue
    }
    if (evEntry.hash !== chk.evidenceHash) {
      issues.push(`Passed check '${chk.id}' evidenceHash mismatch at seq ${chk.evidenceSeq}.`)
    }
    if (
      evEntry.phase !== "after" ||
      evEntry.payload.status !== "completed" ||
      evEntry.payload.exit !== 0
    ) {
      issues.push(
        `Passed check '${chk.id}' linked evidence seq ${chk.evidenceSeq} does not record a passing exit=0 completion.`,
      )
    }
    if (evEntry.call.sessionID !== manifest.runId) {
      issues.push(
        `Passed check '${chk.id}' linked evidence seq ${chk.evidenceSeq} belongs to run '${evEntry.call.sessionID}', not '${manifest.runId}'.`,
      )
    }
    if (evEntry.call.tool !== "run_command") {
      issues.push(
        `Passed check '${chk.id}' linked evidence seq ${chk.evidenceSeq} has tool '${evEntry.call.tool}', expected 'run_command'.`,
      )
    }
    const evBefore = beforeByCallId.get(evEntry.call.id)
    if (!evBefore) {
      issues.push(
        `Passed check '${chk.id}' lacks matching 'before' run_command receipt for call '${evEntry.call.id}'.`,
      )
    } else if (chk.command) {
      const inp = evBefore.payload.input
      if (typeof inp !== "object" || inp === null || Array.isArray(inp)) {
        issues.push(`Passed check '${chk.id}' before-receipt input is missing or invalid.`)
      } else {
        const recInput = inp as Record<string, unknown>
        const { tokens } = tokenizeCommandLine(chk.command)
        const declExe = tokens[0] ? normalizeExeName(tokens[0]) : ""
        const declArgs = tokens.slice(1)
        const evCmd =
          typeof recInput["command"] === "string" ? normalizeExeName(recInput["command"]) : ""
        const evArgs = Array.isArray(recInput["args"]) ? recInput["args"].map((a) => String(a)) : []
        if (!declExe || evCmd !== declExe || JSON.stringify(evArgs) !== JSON.stringify(declArgs)) {
          issues.push(
            `Passed check '${chk.id}' claims '${chk.command}' but before-receipt recorded '${String(recInput["command"] ?? "")} ${evArgs.join(" ")}'.`,
          )
        }
        const evCwdRaw = recInput["resolvedCwd"] ?? recInput["cwd"]
        if (typeof evCwdRaw === "string" && chk.cwd) {
          const resolvedEvCwd =
            manifest.workspace && !path.isAbsolute(evCwdRaw)
              ? path.resolve(manifest.workspace, evCwdRaw)
              : path.resolve(evCwdRaw)
          if (resolvedEvCwd !== path.resolve(chk.cwd)) {
            issues.push(
              `Passed check '${chk.id}' claims cwd '${chk.cwd}' but before-receipt recorded '${resolvedEvCwd}'.`,
            )
          }
        }
      }
    }
  }
  return { ok: issues.length === 0, issues }
}

export function renderProofSummary(result: TaskResult): string {
  const lines: string[] = []
  const pack = result.proofPack
  const claim = result.claimStatus ?? pack?.claimStatus ?? "inconclusive"
  lines.push(`Claim: ${claim} (${pack?.verified ? "verified" : "unverified"})`)
  if (pack && pack.unverifiedReasons.length > 0) {
    for (const reason of pack.unverifiedReasons) {
      lines.push(`  Reason: ${reason}`)
    }
  }
  if (pack && pack.checks.length > 0) {
    for (const check of pack.checks) {
      const code =
        check.exitCode !== undefined && check.exitCode !== null ? ` (exit ${check.exitCode})` : ""
      const note = check.kind === "static" ? " — lint/type check, not a test" : ""
      lines.push(`  Check [${check.status}] ${check.name}${code}${note}`)
    }
  } else {
    lines.push("  Check [not_run] no verification commands executed")
  }
  if (pack && pack.criteria.length > 0) {
    for (const c of pack.criteria) {
      const via =
        c.via === "manual"
          ? ` (manual review by ${c.reviewedBy ?? "unknown"}${c.reviewedAt ? ` at ${c.reviewedAt}` : ""})`
          : ""
      lines.push(`  Criterion [${c.status}] ${c.id}: ${c.statement}${via}`)
    }
  }
  if (pack && pack.testIntegrity.length > 0) {
    for (const f of pack.testIntegrity) {
      lines.push(`  TestGuard [${f.kind}] ${f.path}: ${f.detail}`)
    }
  }
  if (pack) {
    lines.push(
      `  Evidence chain: ${pack.evidenceChainOk ? "ok" : "FAILED"} (${pack.evidenceEntries} entries) [${path.basename(pack.evidenceFile)}]`,
    )
  }
  return lines.join("\n")
}

export function exportProofBundle(
  summary: RunSummaryRecord,
  options: { readonly format: "json" | "md" },
): string {
  const evidenceSha256 = fileSha256(summary.evidenceFile)
  if (options.format === "json") {
    return `${JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        runId: summary.runId,
        workspace: summary.workspace,
        outcome: summary.outcome,
        claimStatus: summary.claimStatus ?? summary.proofPack?.claimStatus ?? "inconclusive",
        ...(summary.contractId
          ? { contractId: summary.contractId, contractRevision: summary.contractRevision }
          : {}),
        changedFiles: summary.changedFiles,
        changedTests: summary.changedTests,
        proofPack: summary.proofPack ?? null,
        evidenceFile: summary.evidenceFile,
        ...(evidenceSha256 ? { evidenceFileSha256: evidenceSha256 } : {}),
      },
      null,
      2,
    )}\n`
  }

  const pack = summary.proofPack
  const lines = [
    `# Bashwink Proof & Evidence Export (${summary.runId})`,
    "",
    `- **Workspace:** \`${summary.workspace}\``,
    `- **Outcome:** \`${summary.outcome}\``,
    `- **Claim status:** \`${summary.claimStatus ?? pack?.claimStatus ?? "inconclusive"}\``,
    `- **Changed files:** ${summary.changedFiles.length > 0 ? summary.changedFiles.map((f) => `\`${f}\``).join(", ") : "none"}`,
    `- **Evidence file:** \`${summary.evidenceFile}\`${evidenceSha256 ? ` (sha256: \`${evidenceSha256}\`)` : ""}`,
    "",
    "## Checks",
    ...(pack && pack.checks.length > 0
      ? pack.checks.map(
          (c) =>
            `- [${c.status}] \`${c.name}\`${c.exitCode !== undefined && c.exitCode !== null ? ` (exit ${c.exitCode})` : ""}${c.evidenceSeq !== undefined ? ` [seq=${c.evidenceSeq}]` : ""}`,
        )
      : ["- [not_run] No verification commands executed."]),
  ]
  if (pack && pack.criteria.length > 0) {
    lines.push("", "## Criteria")
    for (const cr of pack.criteria) {
      const via =
        cr.via === "manual"
          ? ` (manual review by ${cr.reviewedBy ?? "unknown"}${cr.reviewedAt ? ` at ${cr.reviewedAt}` : ""})`
          : ""
      lines.push(
        `- [${cr.status}] \`${cr.id}\`: ${cr.statement}${via}${cr.reason ? ` — ${cr.reason}` : ""}`,
      )
    }
  }
  if (pack && pack.manualReviews && pack.manualReviews.length > 0) {
    lines.push("", "## Manual Reviews")
    for (const review of pack.manualReviews) {
      lines.push(
        `- \`${review.criterionId}\` ${review.verdict} by ${review.reviewer} at ${review.reviewedAt}${review.note ? ` — ${review.note}` : ""}`,
      )
    }
  }
  if (pack && pack.testIntegrity.length > 0) {
    lines.push("", "## TestGuard Findings")
    for (const f of pack.testIntegrity) {
      lines.push(`- [${f.kind}] \`${f.path}\`: ${f.detail}`)
    }
  }
  if (pack && pack.unverifiedReasons.length > 0) {
    lines.push("", "## ClaimGuard Reasons")
    for (const r of pack.unverifiedReasons) {
      lines.push(`- ${r}`)
    }
  }
  lines.push("")
  return lines.join("\n")
}
