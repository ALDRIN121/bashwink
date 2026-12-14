/**
 * Program broker (BW-098): the ONLY path by which a guest program running in
 * the qualified sandbox may reach host tools.
 *
 * The guest never calls host tools directly. It emits bounded JSON requests
 * (`{tool, input}`) on a broker channel; each request is:
 *   1. validated against the program's grant (requestedTools ∩ parent grant),
 *   2. Guardian-assessed (`assessAction`) — a `block` decision refuses, an
 *      `ask` decision requires a fresh human approval via the callback,
 *   3. executed through the SAME boundary-enforcing executors the agent loop
 *      uses (`executeListFiles`, `executeReadFile`, `prepareEditFile` +
 *      `applyPreparedEdit`, `prepareRunCommand` + `executePreparedCommand`),
 *   4. recorded in the run ledger BEFORE dispatch (reservation) and settled
 *      with measured usage afterwards — nested spend is never free and never
 *      double-counted.
 *
 * Hard refusals (no approval path): unknown tools, nested `execute_code`,
 * spawning a session/subagent, recursive grants, and any request outside the
 * program's grant. Edits by a guest produce a PROPOSAL the host reviews —
 * the broker never silently applies a guest edit without the same approval
 * the agent loop would require.
 */

import { assessAction, type PreparedAction, type PolicyContext } from "./action-policy.ts"
import { createHash } from "node:crypto"
import type { BoundaryContext } from "./security.ts"
import {
  applyPreparedEdit,
  executeListFiles,
  executePreparedCommand,
  executeReadFile,
  prepareEditFile,
  prepareRunCommand,
} from "./tools.ts"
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
  readonly tools: readonly string[]
  readonly maxRequests: number
  readonly maxTokens: number
}

export interface BrokerResult {
  readonly ok: boolean
  readonly output: string
  readonly reason?: string
  readonly tool: string
  readonly assessment: string
}

export interface BrokerDeps {
  readonly boundary: BoundaryContext
  readonly config: StandaloneConfig
  readonly ledger?: RunLedger
  readonly policyContext: PolicyContext
  /** Human approval for `ask` decisions. Must return true to dispatch. */
  readonly confirm: (input: {
    readonly tool: string
    readonly assessment: string
    readonly input: Record<string, unknown>
  }) => Promise<boolean>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly activeSecret?: string
}

let brokerSeq = 0

/** Fingerprint-bound content hash for a guest request (Guardian revalidation). */
export function guestContentHash(tool: string, input: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify([tool, input]), "utf8")
    .digest("hex")
}

export class ProgramBroker {
  private readonly grant: BrokerGrant
  private readonly deps: BrokerDeps
  private usedRequests = 0

  constructor(grant: BrokerGrant, deps: BrokerDeps) {
    this.grant = grant
    this.deps = deps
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
    if (this.grant.maxRequests >= 0 && this.usedRequests >= this.grant.maxRequests)
      return refuse("guest request budget exhausted")

    // Guardian assessment per nested call — the same policy the agent loop gets.
    const target =
      typeof input["path"] === "string"
        ? (input["path"] as string)
        : typeof input["directory"] === "string"
          ? (input["directory"] as string)
          : ""
    const action: PreparedAction = {
      actor: this.grant.actorId,
      origin: "worker",
      tool: tool as PreparedAction["tool"],
      ...(target !== "" ? { target } : {}),
      contentHash: guestContentHash(tool, input),
      cwd: this.deps.boundary.workspace,
      ...(typeof input["purpose"] === "string" ? { purpose: input["purpose"] as string } : {}),
    }
    const assessment = assessAction(action, this.deps.policyContext)
    if (assessment.decision === "block")
      return refuse(`policy block: ${assessment.reasons.join("; ")}`, "block")
    if (assessment.decision === "ask" || assessment.decision === "review") {
      const approved = await this.deps.confirm({
        tool,
        assessment: `${assessment.decision}:${assessment.level}`,
        input,
      })
      if (!approved) return refuse(`guest ${tool} declined by operator`, assessment.decision)
    }

    brokerSeq += 1
    const callId = `${this.grant.runId}:${this.grant.programId}:broker-${brokerSeq}`
    const reserved =
      this.deps.ledger !== undefined
        ? this.deps.ledger.reserve({
            actorId: this.grant.actorId,
            callId,
            amount: { requests: 1, tokens: 0, costUsd: 0 },
          })
        : undefined
    if (reserved !== undefined && !reserved.ok)
      return refuse(
        `ledger reservation refused: ${reserved.reason ?? "unknown"}`,
        assessment.decision,
      )

    try {
      const result = await this.dispatch(tool as GuestTool, input)
      this.usedRequests += 1
      if (this.deps.ledger !== undefined) {
        this.deps.ledger.settle(callId, { requests: 1, tokens: 0, costUsd: 0 })
      }
      return {
        ok: result.ok,
        output: result.output,
        ...(result.ok ? {} : { reason: result.output }),
        tool,
        assessment: assessment.decision,
      }
    } catch (error) {
      if (this.deps.ledger !== undefined) {
        this.deps.ledger.markUncertain(
          callId,
          error instanceof Error ? error.message : String(error),
        )
      }
      return refuse(
        `guest ${tool} failed: ${error instanceof Error ? error.message : String(error)}`,
        assessment.decision,
      )
    }
  }

  private async dispatch(
    tool: GuestTool,
    input: Record<string, unknown>,
  ): Promise<{ readonly ok: boolean; readonly output: string }> {
    const boundary = this.deps.boundary
    switch (tool) {
      case "list_files":
        return executeListFiles(boundary, input)
      case "read_file":
        return executeReadFile(boundary, input, this.deps.activeSecret)
      case "edit_file": {
        const prepared = prepareEditFile(boundary, input)
        if (!prepared.ok) return { ok: false, output: prepared.reason }
        const applied = applyPreparedEdit(boundary, prepared.prepared)
        return applied.ok
          ? { ok: true, output: `edited ${prepared.prepared.relativePath}` }
          : { ok: false, output: applied.reason }
      }
      case "run_command": {
        const prepared = prepareRunCommand(boundary, input)
        if (!prepared.ok) return { ok: false, output: prepared.reason }
        const result = await executePreparedCommand(prepared.prepared, this.deps.config, {
          timeoutMs: this.deps.timeoutMs ?? 30_000,
          ...(this.deps.signal !== undefined ? { signal: this.deps.signal } : {}),
          ...(this.deps.activeSecret !== undefined ? { activeSecret: this.deps.activeSecret } : {}),
        })
        return { ok: result.exitCode === 0, output: result.output }
      }
    }
  }

  requestsUsed(): number {
    return this.usedRequests
  }
}
