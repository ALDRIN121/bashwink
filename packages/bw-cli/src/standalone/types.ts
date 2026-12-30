import type { TaskContract } from "../contract.ts"
export type { TaskContract }

/**
 * Core plain TypeScript data types for standalone Bashwink.
 *
 * Intentionally contains zero terminal, HTTP, or OpenCode runtime imports so a future chat
 * interface or opt-in memory engine can share this exact task/event/context contract.
 */

export type CredentialConfig =
  | { readonly kind: "none" }
  | { readonly kind: "env"; readonly variable: string }
  | { readonly kind: "file"; readonly path: string }

export type WireProtocol = "openai-chat" | "anthropic-messages"

export interface StandaloneConfig {
  readonly version: 1
  readonly providerId?: string
  readonly endpointType: "local" | "hosted"
  readonly wireProtocol?: WireProtocol
  readonly baseURL: string
  readonly model: string
  readonly contextWindow?: number
  readonly credential: CredentialConfig
  readonly headers?: Readonly<Record<string, string>>
  readonly updatedAt: string
  readonly connectionStatus?: "unverified" | "verified" | "failed"
  readonly lastVerifiedAt?: string
  /** Outcome of the most recent connection test, persisted so `/status` can report it (TUI-09). */
  readonly lastTest?: ConnectionTestSummary
}

/**
 * Chat reachability and tool support are separate observations: a model can answer chat
 * prompts while failing the tool-call probe, and `/status` must not conflate them.
 */
export interface ConnectionTestSummary {
  readonly at: string
  readonly ok: boolean
  readonly chatReachable: boolean
  readonly toolSupport: "supported" | "unsupported" | "untested"
  readonly latencyMs?: number
}

export interface SystemMessage {
  readonly role: "system"
  readonly content: string
}

export interface UserMessage {
  readonly role: "user"
  readonly content: string
  /** R05/C11: stable internal identity. The active task and its amendments
   * carry ids; system-generated notices never do, so compaction can pin
   * the true request instead of the last user-role text. */
  readonly messageId?: string
}

export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
  readonly rawArguments?: string
  readonly providerExecuted?: boolean
}

export interface ToolInputError {
  readonly id: string
  readonly name: string
  readonly raw: string
}

export interface AssistantMessage {
  readonly role: "assistant"
  readonly content: string
  readonly toolCalls?: readonly ToolCall[]
}

export interface ToolMessage {
  readonly role: "tool"
  readonly callId: string
  readonly name: string
  readonly content: string
  readonly isError?: boolean
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage

export interface ModelUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly usageInvalid?: boolean
  readonly usageIncomplete?: boolean
}

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "error" | "unknown"

export interface ProviderCompletion {
  readonly text: string
  readonly toolCalls: readonly ToolCall[]
  readonly toolInputErrors: readonly ToolInputError[]
  readonly finishReason: FinishReason
  readonly usage?: ModelUsage
}

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface ToolDispatchResult {
  readonly callId: string
  readonly tool: string
  readonly status: "ok" | "error" | "denied"
  readonly output: string
  readonly target?: string
  readonly patch?: string
  readonly create?: boolean
  readonly exitCode?: number | null
  readonly signal?: string | null
  readonly changedFile?: string
  readonly durationMs?: number
  readonly timedOut?: boolean
  readonly outputTruncated?: boolean
}

export type UntrustedTrustZone =
  "workspace_doc" | "tool_output" | "context_provider" | "git_history"

export type ClaimStatus =
  "verified" | "done_unverified" | "inconclusive" | "failed" | "cancelled" | "budget_stopped"

/** `not_parsed`: a test runner exited 0, but its output has no summary that shows what ran. */
export type ProofCheckStatus = "passed" | "failed" | "not_run" | "not_parsed"

export type VerificationFileRole =
  "test" | "assertion-helper" | "fixture" | "runner-config" | "implementation"

export interface VerificationSnapshotFile {
  readonly digest: string
  readonly role: VerificationFileRole
}

export interface VerificationSnapshotDocument {
  readonly version: 1
  readonly files: Record<string, VerificationSnapshotFile>
  readonly protected: readonly string[]
  readonly treeDigest: string
}

export interface WorkspaceBaseline {
  readonly capturedAt: string
  readonly gitHead: string | null
  readonly gitBranch: string | null
  readonly dirtyFiles: readonly string[]
  readonly protectedTestHashes: Readonly<Record<string, string>>
  readonly mode: "git" | "filesystem"
  readonly partial?: boolean
  readonly partialReason?: string
  readonly gitError?: string
}

export interface TestIntegrityFinding {
  readonly kind:
    | "deleted_test"
    | "skipped_test"
    | "only_test"
    | "weakened_assertion"
    | "script_weakened"
    | "protected_file_tampered"
  readonly path: string
  readonly detail: string
  readonly removedCount?: number
  readonly severity: "block_auto"
}

export interface ProofCheckRecord {
  readonly id: string
  readonly name: string
  /** `static` is a lint or type check: its exit code is a result, but it never shows that a test ran. */
  readonly kind: "test" | "static" | "command" | "criterion"
  readonly status: ProofCheckStatus
  readonly command?: string
  readonly cwd?: string
  readonly exitCode?: number | null
  readonly outputDigest?: string
  readonly evidenceSeq?: number
  readonly evidenceHash?: string
  readonly superseded?: boolean
  readonly exploratory?: boolean
  readonly stale?: boolean
  readonly treeDigest?: string
  /**
   * Test-runner results parsed from the command's own output and sealed with the
   * proof. A recognized test-runner check passes only when `observedPasses > 0`
   * and `observedFailures === 0` — a skipped-only or filtered-to-zero suite that
   * exits 0 is not affirmative evidence that any check ran.
   */
  readonly observedPasses?: number
  readonly observedFailures?: number
  readonly observedSkipped?: number
  /** Sealed marker: recognized test runner whose output had no parseable summary. */
  readonly observedUnparsed?: boolean
  /** Sealed marker: this runner's summary gives totals but never names the tests. */
  readonly observedTotalsOnly?: boolean
  /** R01: exact argv tokens of the executed invocation (coverage is never
   * re-derived by splitting the display string). */
  readonly observedArgv?: readonly string[]
  /** R01: case identities the runner actually executed (leaves only; suite
   * container rows excluded). Absent on pre-R01 proofs. */
  readonly observedCases?: readonly string[]
  /** R01: sorted executed-case identities that passed. */
  readonly observedPassingCases?: readonly string[]
  /** R01: sorted executed-case identities that failed. */
  readonly observedFailingCases?: readonly string[]
}

export interface CriterionOutcomeRecord {
  readonly id: string
  readonly statement: string
  readonly required: boolean
  readonly status: "passed" | "failed" | "not_run" | "dropped"
  readonly checkId?: string
  readonly reason?: string
  /** How the claim was established. `manual` reviews are attributed observations, never executed tests. */
  readonly via?: "command" | "manual"
  readonly reviewedBy?: string
  readonly reviewedAt?: string
}

/**
 * A trusted human observation bound to one criterion, the approved contract revision and the
 * final tree digest. Recorded by the operator through `bashwink proof review`; a model, a
 * workspace file or a Guardian never creates one. Unkeyed like the evidence chain itself: it
 * detects edits to an export, not an owner rewriting the whole log.
 */
export interface ManualReviewRecord {
  readonly criterionId: string
  readonly contractId: string
  readonly contractRevision: number
  readonly reviewer: string
  readonly reviewedAt: string
  readonly verdict: "pass" | "fail"
  readonly note?: string
  readonly runId: string
  readonly finalTreeDigest?: string
  /**
   * Whether the reviewer attested to the run's final tree as it stood at the run,
   * or to a historical snapshot after the tree had already changed. Only `current`
   * reviews can support a `verified` claim. Records sealed before this field
   * existed are treated as historical by the verifier (fail-closed).
   */
  readonly scope?: "current" | "historical"
  readonly evidenceSeq?: number
  readonly evidenceHash?: string
}

/**
 * T02: one claim the run's evidence is bound to. `tests` claims are derived from
 * the request or the final text ("all tests pass") and may only be satisfied by
 * a fresh, affirmative, unfiltered test-runner observation on the final state.
 */
export interface ClaimEvaluationRecord {
  readonly id: string
  readonly kind: "tests" | "command" | "manual" | "change"
  readonly scope: "observed" | "criterion" | "suite"
  readonly source: "prompt" | "final_text" | "contract"
  readonly required: boolean
  readonly satisfied: boolean
  readonly checkIds: readonly string[]
  readonly reason?: string
  /** R01: workspace-relative test files the user/contract explicitly
   * requested before execution. Empty/absent = no frozen file scope. */
  readonly requestedTestFiles?: readonly string[]
  /** R01: requested files with no complete fresh passing coverage. */
  readonly missingTestFiles?: readonly string[]
  /** R01: case identities required (contract/check-plan) but not covered by
   * a complete fresh passing observation. */
  readonly missingCaseIds?: readonly string[]
  /** R01: executed case identities that form the covering evidence. */
  readonly coveredCaseIds?: readonly string[]
}

export interface ProofPackManifest {
  readonly version: 1 | 2
  readonly runId: string
  readonly workspace?: string
  readonly baseline?: WorkspaceBaseline
  readonly checks: readonly ProofCheckRecord[]
  readonly criteria: readonly CriterionOutcomeRecord[]
  readonly testIntegrity: readonly TestIntegrityFinding[]
  readonly verified: boolean
  readonly claimStatus: ClaimStatus
  readonly unverifiedReasons: readonly string[]
  /**
   * BW-064 governor evidence stamped at build time. Manual review never
   * synthesizes independent evidence or run confirmation; offline
   * verification re-derives the tier from `changedFiles` + this stamp.
   */
  readonly governorEvidence?: {
    readonly independent: boolean
    readonly confirmed: boolean
  }
  /** Sealed changed-file set (BW-064 governor re-derivation offline). */
  readonly changedFiles: readonly string[]
  readonly unobservableMutations?: boolean
  readonly evidenceFile: string
  readonly evidenceEntries: number
  readonly evidenceChainOk: boolean
  readonly manualReviews?: readonly ManualReviewRecord[]
  /** T02 claim bindings; additive, absent on proofs produced before this field existed. */
  readonly claimEvaluations?: readonly ClaimEvaluationRecord[]
  /** R01: frozen requested test-file scope for this run (prompt/contract),
   * recorded before execution; empty when no explicit scope was frozen. */
  readonly requestedTestFiles?: readonly string[]
  readonly binding?: {
    readonly contract?: import("../contract.ts").TaskContract
    readonly finalTreeDigest?: string
    readonly anchorSeq: number
    readonly anchorHash: string
  }
}

export interface WorkspaceContextChunk {
  readonly source: string
  readonly workspace: string
  readonly content: string
  readonly untrusted: true
  readonly trustZone?: UntrustedTrustZone
}

export type PermissionMode = "accept-edits" | "smart" | "auto" | "manual" | "ask"

export type ApprovalDecision = "once" | "always" | "accept-edits" | "reject"

export interface SavedPermissionRule {
  readonly tool: "edit_file" | "run_command"
  readonly pattern: string
  readonly grantedAt: string
}

export interface RunActionRecord {
  readonly callId: string
  readonly tool: string
  readonly summary: string
  readonly decision: "allow" | "approve" | "deny" | "error"
  readonly approvalSource?: string
  readonly exitCode?: number | null
  readonly signal?: string | null
  readonly target?: string
  readonly evidenceSeq?: number
  readonly evidenceHash?: string
}

export interface CommandOutcomeRecord {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly decision: "approved" | "denied"
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  /** The process outcome cannot establish success when backend execution or cleanup is uncertain. */
  readonly executionUncertain?: boolean
  readonly zeroTestsDetected?: boolean
  /** Runner-observed counts parsed from this command's output (see test-results.ts). */
  readonly observedResults?: {
    readonly passes: number
    readonly failures: number
    readonly skipped: number
  }
  /**
   * Audit BW-092 recheck: the command is a recognized test-runner invocation but
   * its output carried no parseable summary (dot reporter, truncation, malformed
   * output). Exit 0 alone must not certify a pass — proof building and offline
   * verification both treat this as non-affirmative.
   */
  readonly observedUnparsed?: boolean
  /** The runner's summary gives totals but does not name the tests (Jest, pytest, Mocha...). */
  readonly observedTotalsOnly?: boolean
  /** Test files ran and exited 0, but none of them declared a test. Never test evidence. */
  readonly noDeclaredTests?: boolean
  /** R01: executed case identities parsed from this command's output. */
  readonly observedCases?: readonly string[]
  /** R01: passing executed-case identities from this command's output. */
  readonly observedPassingCases?: readonly string[]
  /** R01: failing executed-case identities from this command's output. */
  readonly observedFailingCases?: readonly string[]
  readonly outputDigest?: string
  readonly evidenceSeq?: number
  readonly evidenceHash?: string
  readonly actionOrder?: number
  readonly treeDigest?: string
}

export interface RunSummaryRecord {
  readonly version: 1
  readonly runId: string
  readonly startedAt: string
  readonly endedAt: string
  readonly workspace: string
  readonly trusted: boolean
  readonly endpoint: string
  readonly model: string
  readonly prompt: string
  readonly outcome: "completed" | "failed" | "cancelled" | "uncertain" | "budget_stopped"
  readonly claimStatus?: ClaimStatus
  readonly stopReason?: string
  readonly changedFiles: readonly string[]
  readonly changedTests: readonly string[]
  readonly diffPreviews?: readonly DiffPreviewRecord[]
  readonly commands: readonly CommandOutcomeRecord[]
  readonly actions: readonly RunActionRecord[]
  readonly requests: number
  readonly guardianRequests?: number
  readonly usage: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
    /** R06: per-attempt settlement ledger (reported/estimated/charged). */
    readonly attempts?: readonly {
      readonly id: string
      readonly reported?: {
        readonly inputTokens?: number
        readonly outputTokens?: number
        readonly totalTokens?: number
      }
      readonly estimated: { readonly inputTokens: number; readonly outputTokens: number }
      readonly chargedTotal: number
      readonly uncertain: boolean
    }[]
    /** Pricing fields stored by earlier standalone releases. */
    readonly costUsd?: number
    readonly estimatedCostUsd?: number
    readonly costEstimated?: boolean
  }
  readonly contractId?: string
  readonly contractRevision?: number
  readonly baseline?: WorkspaceBaseline
  readonly proofPack?: ProofPackManifest
  readonly evidenceFile: string
  /**
   * R3-004: immutable evidence range sealed at run end — the entry count and
   * prefix digest of this run's evidence file. Later appends (other runs,
   * other projects sharing the profile) do not disturb the prefix.
   */
  readonly evidenceRange?: { readonly entries: number; readonly prefixDigest: string }
}

/**
 * Optional workspace-scoped context provider (future memory engine integration point).
 * Returned chunks remain untrusted input and never override local approval/scope rules.
 */
export interface ContextProvider {
  getWorkspaceContext(
    workspace: string,
    taskPrompt: string,
  ): Promise<readonly WorkspaceContextChunk[]>
  recordCompletion?(record: RunSummaryRecord): Promise<void>
}

export interface TaskBudgets {
  readonly maxRequests: number
  readonly maxTotalTokens?: number
  readonly maxInputTokens?: number
  readonly maxOutputTokens?: number
  readonly maxElapsedMs?: number
  readonly maxGuardianRequests?: number
  readonly maxToolCalls?: number
  readonly maxToolCallsPerResponse?: number
  readonly requestTimeoutMs?: number
  readonly maxTransientRetries?: number
  readonly commandTimeoutMs: number
  readonly repeatedFailureLimit: number
}

export type TaskEvent =
  | { readonly type: "task_started"; readonly runId: string; readonly workspace: string }
  | { readonly type: "turn_started"; readonly step: number; readonly maxRequests: number }
  | {
      readonly type: "model_requested"
      readonly step: number
      readonly model: string
      readonly endpoint: string
      readonly contextTokens: number
      readonly contextLimit: number
    }
  | {
      readonly type: "context_compacted"
      readonly beforeTokens: number
      readonly afterTokens: number
    }
  | { readonly type: "assistant_progress"; readonly text: string }
  | {
      readonly type: "diagnosis_opened"
      readonly runId: string
      readonly hypothesisId: string
    }
  | { readonly type: "assistant_preview"; readonly text: string }
  | { readonly type: "model_delta"; readonly text: string }
  | {
      readonly type: "model_retrying"
      readonly step: number
      readonly attempt: number
      readonly delayMs: number
      readonly reason: string
    }
  | {
      readonly type: "model_responded"
      readonly step: number
      readonly finishReason: FinishReason
      readonly usage?: ModelUsage
    }
  | {
      readonly type: "tool_proposed"
      readonly callId: string
      readonly tool: string
      readonly summary: string
      readonly preview?: string
      readonly integrityWarning?: string
    }
  | {
      readonly type: "guardian_review"
      readonly callId: string
      readonly tool: string
      readonly verdict: "APPROVE" | "DENY" | "ESCALATE"
      readonly reason?: string
    }
  | {
      readonly type: "policy_decision"
      readonly callId: string
      readonly tool: string
      readonly risk: "low" | "medium" | "high"
      readonly decision: "allow" | "review" | "ask" | "block"
      readonly level: "green" | "yellow" | "red" | "blocked"
      readonly fingerprint: string
      readonly reasons: readonly string[]
      readonly source: string
    }
  | {
      readonly type: "test_guard_triggered"
      readonly callId: string
      readonly path: string
      readonly findings: readonly TestIntegrityFinding[]
    }
  | {
      readonly type: "tool_approved"
      readonly callId: string
      readonly tool: string
      readonly source?: string
      readonly relativePath?: string
      readonly resolvedPath?: string
    }
  | {
      readonly type: "tool_denied"
      readonly callId: string
      readonly tool: string
      readonly reason: string
    }
  | { readonly type: "tool_completed"; readonly result: ToolDispatchResult }
  | { readonly type: "assistant_text"; readonly text: string }
  | { readonly type: "task_finished"; readonly result: TaskResult }

export interface TaskInput {
  readonly workspace: string
  readonly prompt: string
  readonly trusted: boolean
  readonly config: StandaloneConfig
  readonly permissionMode?: PermissionMode
  readonly savedRules?: readonly SavedPermissionRule[]
  readonly history?: readonly ChatMessage[]
  readonly budgets?: Partial<TaskBudgets>
  readonly contract?: TaskContract
  readonly requireContract?: boolean
  readonly planApproval?: import("./planner.ts").ContractPlanApproval
  readonly plan?: import("./planner.ts").PlanDraft
  readonly signal?: AbortSignal
}

export interface DiffPreviewRecord {
  readonly path: string
  readonly patch: string
  readonly create?: boolean
}

export interface TaskResult {
  readonly runId: string
  readonly outcome: RunSummaryRecord["outcome"]
  readonly claimStatus?: ClaimStatus
  readonly finalText: string
  readonly stopReason?: string
  readonly changedFiles: readonly string[]
  readonly changedTests: readonly string[]
  readonly diffPreviews?: readonly DiffPreviewRecord[]
  readonly commands: readonly CommandOutcomeRecord[]
  readonly actions?: readonly RunActionRecord[]
  readonly messages?: readonly ChatMessage[]
  readonly requests: number
  readonly guardianRequests?: number
  readonly usage: RunSummaryRecord["usage"]
  readonly proofPack?: ProofPackManifest
  readonly proofSummary?: string
  readonly evidenceFile: string
  readonly runRecordFile: string
}
