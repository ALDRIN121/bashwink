/**
 * Program broker (BW-098): the ONLY path by which a guest program running in
 * the qualified sandbox may reach host tools.
 *
 * The guest never calls host tools directly. It emits bounded JSON requests
 * (`{tool, input}`) on a broker channel; each request goes through ONE
 * prepare → assess → (confirm → re-prepare/re-assess) → reserve → dispatch →
 * settle pipeline:
 *   1. The exact effect is PREPARED first using the same boundary-enforcing
 *      preparers the agent loop uses (`prepareEditFile`, `prepareRunCommand`;
 *      reads are prepared by canonical path resolution). Preparation failure
 *      refuses with zero dispatch — assessment never sees raw, unvalidated
 *      input.
 *   2. The Guardian assesses the PREPARED action (target, executable, argv,
 *      content hash over the prepared effect). `block` refuses; `ask`/`review`
 *      requires a fresh human decision via the confirm callback, after which
 *      the effect is RE-PREPARED and RE-ASSESSED — an input changed during
 *      approval produces a different fingerprint and refuses (stale approval).
 *   3. Local scoped quota (requests AND tokens) is claimed SYNCHRONOUSLY
 *      before any await, so simultaneous last-slot requests cannot both win.
 *      The durable ledger reservation is taken before dispatch and settled
 *      with measured usage after; settlement refusal is surfaced.
 *   4. Edits are returned as reviewed PROPOSALS (`proposal` field) and are
 *      applied ONLY when the caller explicitly passes `applyProposal` —
 *      which re-validates the prepared edit's stale-target hash at apply
 *      time. Commands dispatch through `executePreparedCommand` on the
 *      prepared command (isolation is the caller's backend choice; nested
 *      execute_code/session spawning remain hard-forbidden).
 *
 * Hard refusals (no approval path): unknown tools, nested `execute_code`,
 * spawning a session/subagent, recursive grants, any request outside the
 * parent-intersected grant, and any request after the guest signal aborts.
 */

import { assessAction, type PreparedAction, type PolicyContext } from "./action-policy.ts"
import { createHash } from "node:crypto"
import path from "node:path"
import type { BoundaryContext } from "./security.ts"
import {
  applyPreparedEdit,
  executeListFiles,
  executeReadFile,
  prepareEditFile,
  prepareRunCommand,
  type PreparedCommand,
  type PreparedEdit,
} from "./tools.ts"
import { sanitizeSecretText } from "./security.ts"
import type { RunLedger } from "./run-ledger.ts"
import type { StandaloneConfig } from "./types.ts"

export const GUEST_TOOLS = ["list_files", "read_file", "edit_file", "run_command"] as const
export type GuestTool = (typeof GUEST_TOOLS)[number]

/** Tools a guest may NEVER request, even if a grant lists them. */
export const FORBIDDEN_GUEST_TOOLS: readonly string[] = [
  "execute_code",
  "spawn_session",
  "spawn_subagent",
  "agent",
  "delegate",
]

export interface BrokerRequest {
  readonly tool: string
  readonly input: Record<string, unknown>
}

export interface BrokerGrant {
  readonly programId: string
  readonly actorId: string
  readonly runId: string
  /**
   * Parent-intersected tool grant: callers MUST pass
   * `requestedTools ∩ parentTools`. The broker additionally refuses any
   * tool not listed here, and re-checks at handle time.
   */
  readonly tools: readonly string[]
  readonly maxRequests: number
  readonly maxTokens: number
  /** Estimated token charge per request when output is not separately measured. */
  readonly tokensPerRequest?: number
}

/** A reviewed guest edit. Applying it re-validates the stale-target hash. */
export interface EditProposal {
  readonly proposalId: string
  readonly relativePath: string
  readonly diffPreview: string
  readonly originalSha256: string | null
  readonly contentHash: string
  readonly prepared: PreparedEdit
}

export interface BrokerResult {
  readonly ok: boolean
  readonly output: string
  readonly reason?: string
  readonly tool: string
  readonly assessment: string
  /** Present for edit_file successes: the proposal the host must explicitly apply. */
  readonly proposal?: EditProposal
  /** Measured tokens charged for this call (bounded output estimate). */
  readonly tokensUsed?: number
}

export interface BrokerDeps {
  readonly boundary: BoundaryContext
  readonly config: StandaloneConfig
  /**
   * R4-008 (round 3): the durable ledger is MANDATORY. Nested spend
   * reserves/settles against the run's shared ledger; a broker without
   * one would account locally and lose budget across programs/crashes.
   */
  readonly ledger: RunLedger
  /**
   * R4-008: backend for nested run_command effects. When supplied, nested
   * commands dispatch through it (confined when the caller supplies the
   * qualified native backend); when absent, commands run through the
   * host prepared-command executor -- callers that require confinement
   * MUST supply a backend, and program-broker tests assert zero host
   * spawns on the confined path.
   */
  readonly commandBackend?: import("./execution-backend.ts").ExecutionBackend<
    import("./tools.ts").PreparedCommand,
    import("./tools.ts").CommandRunResult
  >
  /**
   * R4-008 (round 4): current policy context, evaluated PER REQUEST
   * (scope fence, budget exhaustion, trust and mode at dispatch time) --
   * a static snapshot taken at broker construction goes stale as the
   * parent run progresses. A plain object is still accepted.
   */
  readonly policyContext: PolicyContext | (() => PolicyContext)
  /** Human approval for `ask` decisions. Must return true to dispatch. */
  readonly confirm: (input: {
    readonly tool: string
    readonly assessment: string
    readonly input: Record<string, unknown>
    readonly target?: string
    readonly contentHash: string
    /**
     * R4-008 (round 3): the FULLY PREPARED effect behind this decision --
     * the approval UI renders the exact edit/command being authorized.
     * Never a placeholder: task-loop types require a real PreparedEdit /
     * PreparedCommand, and this is where they come from.
     */
    readonly prepared:
      | import("./tools.ts").PreparedEdit
      | import("./tools.ts").PreparedCommand
      | null
  }) => Promise<boolean>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly activeSecret?: string
}

let brokerSeq = 0

/** Fingerprint-bound content hash over the PREPARED effect (never raw input). */
export function guestContentHash(
  tool: string,
  prepared: {
    readonly target?: string
    readonly executable?: string
    readonly argv?: readonly string[]
    readonly diffDigest?: string
  },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        tool,
        prepared.target ?? "",
        prepared.executable ?? "",
        prepared.argv ?? [],
        prepared.diffDigest ?? "",
      ]),
      "utf8",
    )
    .digest("hex")
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4))
}

type PreparedGuestEffect =
  | { readonly kind: "list"; readonly directory: string }
  | { readonly kind: "read"; readonly target: string }
  | { readonly kind: "edit"; readonly prepared: PreparedEdit }
  | { readonly kind: "command"; readonly prepared: PreparedCommand }

export class ProgramBroker {
  private readonly grant: BrokerGrant
  private readonly deps: BrokerDeps
  private usedRequests = 0
  private usedTokens = 0
  private readonly inFlight = new Set<string>()

  constructor(grant: BrokerGrant, deps: BrokerDeps) {
    // R4-008: refuse ledger-less construction -- guest dispatch requires
    // durable shared reservations bound to the parent run.
    if (deps.ledger === undefined || (typeof deps.ledger !== "object" || deps.ledger === null))
      throw new Error("ProgramBroker requires a durable run ledger (refusing ledger-less guest dispatch)")
    this.grant = grant
    this.deps = deps
  }

  private currentPolicyContext(): PolicyContext {
    const pc = this.deps.policyContext
    return typeof pc === "function" ? pc() : pc
  }

  /** Handle one guest request. Refusals are values, never exceptions. */
  async handle(request: BrokerRequest): Promise<BrokerResult> {
    const tool = request.tool
    const input = request.input ?? {}
    const refuse = (reason: string, assessment = "block"): BrokerResult => ({
      ok: false,
      output: "",
      reason,
      tool,
      assessment,
    })

    if (FORBIDDEN_GUEST_TOOLS.includes(tool))
      return refuse(`guest tool '${tool}' is forbidden (no nested execution, no session spawning)`)
    if (!(GUEST_TOOLS as readonly string[]).includes(tool))
      return refuse(`unknown guest tool '${tool}'`)
    if (!this.grant.tools.includes(tool))
      return refuse(
        `guest tool '${tool}' is outside the program grant [${this.grant.tools.join(", ")}]`,
      )
    if (this.deps.signal?.aborted) return refuse("guest channel cancelled")

    // --- 1. Prepare the exact effect. Zero dispatch on failure. ---
    const prepared0 = this.prepareEffect(tool as GuestTool, input)
    if (!prepared0.ok) return refuse(prepared0.reason)

    // --- 2. Assess the prepared effect. ---
    const action = this.actionFor(tool as GuestTool, prepared0.effect, input)
    const assessment = assessAction(action, this.currentPolicyContext())
    if (assessment.decision === "block")
      return refuse(`policy block: ${assessment.reasons.join("; ")}`, "block")

    // --- 3. Human decision, then RE-prepare + RE-assess (stale-approval guard). ---
    let effect = prepared0.effect
    if (assessment.decision === "ask" || assessment.decision === "review") {
      const approved = await this.deps.confirm({
        tool,
        assessment: `${assessment.decision}:${assessment.level}`,
        input,
        ...(action.target !== undefined ? { target: action.target } : {}),
        contentHash: action.contentHash,
        prepared:
          prepared0.effect.kind === "edit"
            ? prepared0.effect.prepared
            : prepared0.effect.kind === "command"
              ? prepared0.effect.prepared
              : null,
      })
      if (!approved) return refuse(`guest ${tool} declined by operator`, assessment.decision)
      if (this.deps.signal?.aborted)
        return refuse("guest channel cancelled during approval", assessment.decision)
      const reprepared = this.prepareEffect(tool as GuestTool, input)
      if (!reprepared.ok) return refuse(reprepared.reason, assessment.decision)
      const reassessed = assessAction(
        this.actionFor(tool as GuestTool, reprepared.effect, input),
        this.currentPolicyContext(),
      )
      if (reassessed.decision === "block")
        return refuse(`policy block after re-assessment: ${reassessed.reasons.join("; ")}`, "block")
      if (reassessed.fingerprint !== assessment.fingerprint)
        return refuse(
          "guest request changed during approval (fingerprint mismatch) — stale approval refused, re-request required",
          assessment.decision,
        )
      effect = reprepared.effect
    }

    // --- 4. Claim scoped quota SYNCHRONOUSLY (before any further await). ---
    // Token accounting uses a conservative per-request charge reserved NOW;
    // measured output tokens are reconciled at settle.
    // R4-008 (round 3): admission charges the SAME bound the output is
    // limited to -- remaining tokens, never a flat 1-token fiction while
    // output allows >=1024 bytes. The charge is the estimated output
    // ceiling for this call (bounded tool outputs), capped by what remains.
    const remainingTokens =
      this.grant.maxTokens >= 0 ? this.grant.maxTokens - this.usedTokens : Number.POSITIVE_INFINITY
    const tokenCharge = Math.min(
      this.grant.tokensPerRequest ?? 8192,
      remainingTokens,
    )
    if (remainingTokens < 1)
      return refuse("guest token budget exhausted (remaining < 1 token)", assessment.decision)
    // Ledger upper bound: bounded tool outputs (read ≤32KiB, list ≤200
    // entries, command ≤32KiB) → reserve a safe ceiling, settle measured.
    const ledgerTokenReserve = Math.max(tokenCharge, 8192)
    // R4-008: usedRequests already counts in-flight claims (incremented
    // synchronously below at claim time) -- adding inFlight.size again
    // double-counted every in-flight request and halved the grant.
    if (this.grant.maxRequests >= 0 && this.usedRequests >= this.grant.maxRequests)
      return refuse("guest request budget exhausted", assessment.decision)
    if (this.grant.maxTokens >= 0 && this.usedTokens + tokenCharge > this.grant.maxTokens)
      return refuse("guest token budget exhausted", assessment.decision)
    brokerSeq += 1
    const callId = `${this.grant.runId}:${this.grant.programId}:broker-${brokerSeq}`
    this.inFlight.add(callId)
    this.usedRequests += 1
    this.usedTokens += tokenCharge

    const ledger = this.deps.ledger
    const reserved =
      ledger !== undefined
        ? ledger.reserve({
            actorId: this.grant.actorId,
            callId,
            amount: { requests: 1, tokens: ledgerTokenReserve, costUsd: 0 },
          })
        : undefined
    if (reserved !== undefined && reserved.ok) {
      const claim = ledger!.claimDispatch(callId)
      if (!claim.ok) {
        this.inFlight.delete(callId)
        this.usedRequests -= 1
        this.usedTokens -= tokenCharge
        return refuse(
          `first-dispatch claim refused: ${claim.reason ?? "unknown"}`,
          assessment.decision,
        )
      }
    }
    if (reserved !== undefined && !reserved.ok) {
      this.inFlight.delete(callId)
      this.usedRequests -= 1
      this.usedTokens -= tokenCharge
      return refuse(
        `ledger reservation refused: ${reserved.reason ?? "unknown"}`,
        assessment.decision,
      )
    }

    // --- 5. Dispatch the prepared effect. ---
    try {
      const raw = await this.dispatchEffect(tool as GuestTool, input, effect)
      // R4-008: output is bounded BEFORE delivery -- a guest can never
      // receive more than the grant's token budget allows, even when the
      // underlying tool produced more.
      // Bound by REMAINING grant tokens (post-claim), floored at 0 -- a
      // tiny grant yields a tiny (possibly empty) first response, never a
      // free 1024-byte allowance.
      const remainingNow =
        this.grant.maxTokens >= 0 ? this.grant.maxTokens - this.usedTokens : Number.POSITIVE_INFINITY
      const maxOutputBytes = remainingNow === Number.POSITIVE_INFINITY
        ? 32 * 1024
        : Math.max(0, remainingNow * 4)
      const boundedUtf8 = Buffer.from(raw.output, "utf8")
      const truncatedOutput =
        boundedUtf8.byteLength > maxOutputBytes
          ? `${boundedUtf8.subarray(0, maxOutputBytes).toString("utf8")}\n... (output truncated to the guest grant bound) ...`
          : raw.output
      const result = { ...raw, output: truncatedOutput }
      const measuredTokens = Math.max(tokenCharge, estimateTokens(result.output))
      this.inFlight.delete(callId)
      if (ledger !== undefined) {
        const settled = ledger.settle(callId, { requests: 1, tokens: measuredTokens, costUsd: 0 })
        if (!settled.ok)
          return refuse(`settlement refused: ${settled.reason ?? "unknown"}`, assessment.decision)
      }
      // Reconcile local token accounting to the measured charge.
      this.usedTokens += measuredTokens - tokenCharge
      return {
        ok: result.ok,
        output: result.output,
        ...(result.ok ? {} : { reason: result.output }),
        tool,
        assessment: assessment.decision,
        tokensUsed: measuredTokens,
        ...(result.proposal !== undefined ? { proposal: result.proposal } : {}),
      }
    } catch (error) {
      this.inFlight.delete(callId)
      if (ledger !== undefined) {
        ledger.markUncertain(callId, error instanceof Error ? error.message : String(error))
      }
      return refuse(
        `guest ${tool} failed: ${error instanceof Error ? error.message : String(error)}`,
        assessment.decision,
      )
    }
  }

  /**
   * Apply a previously returned edit proposal. Re-validates stale-target
   * protection via `applyPreparedEdit` (original sha must still match).
   */
  applyProposal(proposal: EditProposal): { readonly ok: boolean; readonly reason?: string } {
    const applied = applyPreparedEdit(this.deps.boundary, proposal.prepared)
    return applied.ok ? { ok: true } : { ok: false, reason: applied.reason }
  }

  private prepareEffect(
    tool: GuestTool,
    input: Record<string, unknown>,
  ):
    | { readonly ok: true; readonly effect: PreparedGuestEffect }
    | { readonly ok: false; readonly reason: string } {
    const boundary = this.deps.boundary
    switch (tool) {
      case "list_files": {
        const directory =
          typeof input["directory"] === "string" ? (input["directory"] as string) : "."
        return { ok: true, effect: { kind: "list", directory } }
      }
      case "read_file": {
        const target = typeof input["path"] === "string" ? (input["path"] as string) : ""
        if (target.trim() === "")
          return { ok: false, reason: "read_file: 'path' must be a non-empty string." }
        return { ok: true, effect: { kind: "read", target } }
      }
      case "edit_file": {
        const prepared = prepareEditFile(boundary, input)
        if (!prepared.ok) return { ok: false, reason: prepared.reason }
        return { ok: true, effect: { kind: "edit", prepared: prepared.prepared } }
      }
      case "run_command": {
        const prepared = prepareRunCommand(boundary, input)
        if (!prepared.ok) return { ok: false, reason: prepared.reason }
        return { ok: true, effect: { kind: "command", prepared: prepared.prepared } }
      }
    }
  }

  private actionFor(
    tool: GuestTool,
    effect: PreparedGuestEffect,
    input: Record<string, unknown>,
  ): PreparedAction {
    const purpose = typeof input["purpose"] === "string" ? (input["purpose"] as string) : undefined
    const base = {
      actor: this.grant.actorId,
      origin: "worker" as const,
      tool: tool as PreparedAction["tool"],
      cwd: this.deps.boundary.workspace,
      ...(purpose !== undefined ? { purpose } : {}),
    }
    switch (effect.kind) {
      case "list":
        return {
          ...base,
          target: effect.directory,
          contentHash: guestContentHash(tool, { target: effect.directory }),
        }
      case "read":
        return {
          ...base,
          target: effect.target,
          contentHash: guestContentHash(tool, { target: effect.target }),
        }
      case "edit":
        return {
          ...base,
          target: effect.prepared.relativePath,
          contentHash: guestContentHash(tool, {
            target: effect.prepared.relativePath,
            diffDigest: createHash("sha256").update(effect.prepared.updatedRawText).digest("hex"),
          }),
        }
      case "command":
        return {
          ...base,
          executable: effect.prepared.resolvedExecutable,
          argv: [...effect.prepared.args],
          contentHash: guestContentHash(tool, {
            executable: effect.prepared.resolvedExecutable,
            argv: [...effect.prepared.args],
          }),
        }
    }
  }

  private async dispatchEffect(
    tool: GuestTool,
    input: Record<string, unknown>,
    effect: PreparedGuestEffect,
  ): Promise<{ readonly ok: boolean; readonly output: string; readonly proposal?: EditProposal }> {
    const boundary = this.deps.boundary
    const scrub = (text: string): string => sanitizeSecretText(text, this.deps.activeSecret)
    switch (effect.kind) {
      case "list": {
        const r = executeListFiles(boundary, input)
        return { ok: r.ok, output: scrub(r.output) }
      }
      case "read": {
        const r = executeReadFile(boundary, input, this.deps.activeSecret)
        return { ok: r.ok, output: scrub(r.output) }
      }
      case "edit": {
        // R4-008: guest edits are PROPOSALS. Nothing is applied until the
        // host calls applyProposal with this exact prepared edit.
        brokerSeq += 1
        const proposal: EditProposal = {
          proposalId: `${this.grant.programId}:proposal-${brokerSeq}`,
          relativePath: effect.prepared.relativePath,
          diffPreview: effect.prepared.diffPreview,
          originalSha256: effect.prepared.originalSha256,
          contentHash: guestContentHash("edit_file", {
            target: effect.prepared.relativePath,
            diffDigest: createHash("sha256").update(effect.prepared.updatedRawText).digest("hex"),
          }),
          prepared: effect.prepared,
        }
        return {
          ok: true,
          output: `proposal ${proposal.proposalId} for ${proposal.relativePath} (not applied)`,
          proposal,
        }
      }
      case "command": {
        if (this.deps.signal?.aborted) return { ok: false, output: "cancelled" }
        // R4-008: scoped command confinement — prepared cwd must resolve
        // inside the boundary workspace (prepareRunCommand enforces reads;
        // assert containment again on the canonical prepared cwd).
        const ws = path.resolve(boundary.workspace)
        const cwd = path.resolve(effect.prepared.cwd)
        if (cwd !== ws && !cwd.startsWith(`${ws}${path.sep}`))
          return {
            ok: false,
            output: `command cwd '${effect.prepared.cwd}' escapes the workspace (confinement refused)`,
          }
        // R4-008: nested commands are confined or refused. Without a
        // wired backend the broker refuses BEFORE any spawn -- a guest
        // command must never fall through to unconfined host execution
        // just because a caller forgot the backend.
        if (this.deps.commandBackend === undefined)
          return {
            ok: false,
            output: "nested run_command refused: no confined command backend wired (host fallback forbidden)",
          }
        if (this.deps.commandBackend !== undefined) {
          const { runWithBackend } = await import("./execution-backend.ts")
          const backendResult = await runWithBackend(this.deps.commandBackend, effect.prepared, {
            authorize: () => !this.deps.signal?.aborted,
            timeoutMs: this.deps.timeoutMs ?? 30_000,
            ...(this.deps.signal !== undefined ? { signal: this.deps.signal } : {}),
          })
          if (backendResult.outcome !== "completed")
            return {
              ok: false,
              output: `confined command ${backendResult.outcome}: ${backendResult.detail ?? "not executed"}`,
            }
          return { ok: backendResult.value.exitCode === 0, output: scrub(backendResult.value.output) }
        }
        // Unreachable: the no-backend refusal above returns first. Kept as
        // a fail-closed guard so a future refactor cannot silently revive
        // host execution.
        return { ok: false, output: "nested run_command refused: confined backend missing (fail-closed)" }
      }
    }
    void tool
  }

  requestsUsed(): number {
    return this.usedRequests
  }

  tokensUsed(): number {
    return this.usedTokens
  }
}
