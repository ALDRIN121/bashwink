/**
 * Phase 4 audit/operations modules:
 *
 *  - BW-072 MCP/skill fingerprint & trust audit: every MCP server and skill directory is
 *    fingerprinted (sha256 over its manifest + entry files); an audited-trust record binds the
 *    fingerprint, so a changed tool is visibly untrusted until re-audited. Un-audited or
 *    changed tools are denied, never silently allowed.
 *  - BW-079 causal debug hypothesis ledger: hypotheses carry a claim, evidence pointers, and a
 *    status (open/confirmed/refuted). A root cause may be declared only when a hypothesis is
 *    confirmed by evidence that distinguishes it from its rivals; refuted rivals stay visible.
 *  - BW-101 live team console state: a read-only projection of run state (children, board
 *    depth, budget usage, evidence head) plus operator controls (pause/resume/cancel) that
 *    mutate only run control state — never evidence or artifacts.
 *  - BW-102 generated-program-as-skill review: a program reviewed against a checklist
 *    (bounded, deterministic, no network/secret use, sandboxed execution evidence) becomes a
 *    candidate skill only when every check passes; the review itself is the evidence record.
 */

import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import type { ProgramRunRecord } from "./execute-code.ts"
import type { ChildResult } from "./coordinator.ts"

// ---------------------------------------------------------------------------
// BW-072: fingerprint + trust audit
// ---------------------------------------------------------------------------

export interface ToolFingerprint {
  readonly name: string
  readonly kind: "mcp" | "skill"
  readonly digest: string
  readonly files: readonly string[]
}

export interface TrustAudit {
  readonly name: string
  readonly kind: "mcp" | "skill"
  readonly expectedDigest: string | null
  readonly actualDigest: string
  readonly verdict: "trusted" | "changed" | "untrusted"
  readonly detail: string
}

function digestOf(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\n")).digest("hex")
}

/** Fingerprint a tool directory: sorted relative paths + per-file digests, hashed together. */
export function fingerprintToolDir(input: {
  readonly name: string
  readonly kind: "mcp" | "skill"
  readonly dir: string
  /** R4-016: declared capabilities bound into the fingerprint when supplied. */
  readonly capabilities?: readonly string[]
}): ToolFingerprint {
  if (!existsSync(input.dir)) throw new Error(`tool directory not found: ${input.dir}`)
  const canonicalDir = realpathSync(input.dir)
  const files: string[] = []
  const walk = (dir: string, relBase: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      const rel = relBase.length > 0 ? `${relBase}/${entry.name}` : entry.name
      const abs = path.join(dir, entry.name)
      // R4-016: symlinks are fingerprint ENTRIES (target recorded), never
      // silently followed or excluded — a swapped symlink changes the digest.
      const lst = lstatSync(abs)
      if (lst.isSymbolicLink()) {
        files.push(rel)
        continue
      }
      if (entry.isDirectory()) walk(abs, rel)
      else if (entry.isFile()) files.push(rel)
    }
  }
  walk(canonicalDir, "")
  files.sort()
  const parts = files.map((rel) => {
    const abs = path.join(canonicalDir, rel)
    const lst = lstatSync(abs)
    if (lst.isSymbolicLink()) {
      const target = readFileSync(abs, "utf8")
      return `${rel}:symlink:${target}`
    }
    const size = statSync(abs).size
    const hash = createHash("sha256").update(readFileSync(abs)).digest("hex")
    return `${rel}:${size}:${hash}`
  })
  // R4-016: bind canonical location + kind + declared capabilities so the
  // same bytes under a different kind/dir/capability set fingerprint
  // differently and cannot inherit an approval.
  const header = [
    `name:${input.name}`,
    `kind:${input.kind}`,
    `dir:${canonicalDir}`,
    `capabilities:${[...(input.capabilities ?? [])].sort().join(",")}`,
  ]
  return { name: input.name, kind: input.kind, digest: digestOf([...header, ...parts]), files }
}

/**
 * Audit a fingerprint against the expected (previously audited) digest.
 * `expectedDigest === null` means never audited → untrusted. A mismatch is "changed".
 */
export function auditTool(input: {
  readonly fingerprint: ToolFingerprint
  readonly expectedDigest: string | null
}): TrustAudit {
  const { fingerprint, expectedDigest } = input
  if (expectedDigest === null) {
    return {
      name: fingerprint.name,
      kind: fingerprint.kind,
      expectedDigest: null,
      actualDigest: fingerprint.digest,
      verdict: "untrusted",
      detail: "never audited — trust must be granted explicitly after review",
    }
  }
  if (expectedDigest === fingerprint.digest) {
    return {
      name: fingerprint.name,
      kind: fingerprint.kind,
      expectedDigest,
      actualDigest: fingerprint.digest,
      verdict: "trusted",
      detail: "fingerprint matches the audited digest",
    }
  }
  return {
    name: fingerprint.name,
    kind: fingerprint.kind,
    expectedDigest,
    actualDigest: fingerprint.digest,
    verdict: "changed",
    detail: "fingerprint differs from the audited digest — re-audit required before use",
  }
}

export function isToolAllowed(audit: TrustAudit): boolean {
  return audit.verdict === "trusted"
}

// ---------------------------------------------------------------------------
// BW-079: causal debug hypothesis ledger
// ---------------------------------------------------------------------------

export type HypothesisStatus = "open" | "confirmed" | "refuted"

export interface Hypothesis {
  readonly id: string
  readonly claim: string
  readonly evidencePointers: readonly string[]
  readonly status: HypothesisStatus
  readonly distinguishingTest: string | null
  /** R4-019: run this hypothesis belongs to (evidence is run-scoped). */
  readonly runId?: string
  /** R4-019: workspace this hypothesis belongs to. */
  readonly workspace?: string
  /** R4-019: alternative hypothesis this observation distinguishes against. */
  readonly alternativeId?: string
}

export class HypothesisLedger {
  private readonly byId = new Map<string, Hypothesis>()

  add(input: {
    readonly id: string
    readonly claim: string
    readonly distinguishingTest?: string
    readonly runId?: string
    readonly workspace?: string
    readonly alternativeId?: string
  }): Hypothesis {
    if (this.byId.has(input.id)) throw new Error(`hypothesis '${input.id}' already exists`)
    const hypothesis: Hypothesis = {
      id: input.id,
      claim: input.claim,
      evidencePointers: [],
      status: "open",
      distinguishingTest: input.distinguishingTest ?? null,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      ...(input.alternativeId !== undefined ? { alternativeId: input.alternativeId } : {}),
    }
    this.byId.set(input.id, hypothesis)
    return hypothesis
  }

  attachEvidence(id: string, pointer: string): Hypothesis {
    const existing = this.byId.get(id)
    if (existing === undefined) throw new Error(`unknown hypothesis '${id}'`)
    const updated: Hypothesis = {
      ...existing,
      evidencePointers: [...existing.evidencePointers, pointer],
    }
    this.byId.set(id, updated)
    return updated
  }

  confirm(id: string): Hypothesis {
    const existing = this.byId.get(id)
    if (existing === undefined) throw new Error(`unknown hypothesis '${id}'`)
    // Confirmation requires evidence that distinguishes this claim from rivals: at least one
    // attached evidence pointer AND a named distinguishing test.
    if (existing.evidencePointers.length === 0)
      throw new Error(`cannot confirm '${id}' without attached evidence`)
    if (existing.distinguishingTest === null || existing.distinguishingTest.trim().length === 0)
      throw new Error(`cannot confirm '${id}' without a distinguishing test`)
    if (
      existing.alternativeId !== undefined &&
      this.byId.get(existing.alternativeId)?.status !== "refuted"
    )
      throw new Error(
        `cannot confirm '${id}': named alternative '${existing.alternativeId}' is not refuted (distinguish rivals first)`,
      )
    const updated: Hypothesis = { ...existing, status: "confirmed" }
    this.byId.set(id, updated)
    return updated
  }

  refute(id: string, reason: string): Hypothesis {
    const existing = this.byId.get(id)
    if (existing === undefined) throw new Error(`unknown hypothesis '${id}'`)
    if (reason.trim().length === 0) throw new Error("refutation requires a reason")
    const updated: Hypothesis = {
      ...existing,
      status: "refuted",
      evidencePointers: [...existing.evidencePointers, `refuted: ${reason}`],
    }
    this.byId.set(id, updated)
    return updated
  }

  /**
   * Root cause is declarable only when exactly one hypothesis is confirmed and every rival is
   * either refuted or still distinguishably open with the confirmed one's evidence separating
   * them. Returns the confirmed id or a reason it cannot be declared.
   */
  declareRootCause(): { readonly rootCauseId: string | null; readonly reason: string } {
    const all = [...this.byId.values()]
    const confirmed = all.filter((h) => h.status === "confirmed")
    if (confirmed.length === 0) return { rootCauseId: null, reason: "no hypothesis is confirmed" }
    if (confirmed.length > 1)
      return {
        rootCauseId: null,
        reason: `${confirmed.length} hypotheses are confirmed — rivals must be distinguished first`,
      }
    const open = all.filter((h) => h.status === "open")
    if (open.length > 0)
      return {
        rootCauseId: null,
        reason: `${open.length} rival hypothesis(es) still open: ${open.map((h) => h.id).join(", ")}`,
      }
    return {
      rootCauseId: confirmed[0]!.id,
      reason: "single confirmed hypothesis; all rivals refuted",
    }
  }

  all(): readonly Hypothesis[] {
    return [...this.byId.values()]
  }
}

// ---------------------------------------------------------------------------
// BW-101: live team console state + operator controls
// ---------------------------------------------------------------------------

export type ConsoleControl = "pause" | "resume" | "cancel"

export interface ConsoleState {
  readonly runId: string
  readonly runningChildren: readonly string[]
  readonly succeeded: number
  readonly failed: number
  readonly rejected: number
  readonly blocked: number
  readonly evidenceHead: string | null
  readonly boardPosts: number
  readonly budgetUsed: {
    readonly requests: number
    readonly tokens: number
    readonly costUsd: number
  }
  readonly paused: boolean
  readonly cancelled: boolean
}

export class TeamConsole {
  private paused = false
  private cancelled = false
  readonly runId: string
  /** BW-101: control listeners notified synchronously on every control change. */
  private readonly listeners = new Set<(state: { paused: boolean; cancelled: boolean }) => void>()

  constructor(runId: string) {
    this.runId = runId
  }

  /** Subscribe to control changes (pause/resume/cancel propagation). */
  onControl(listener: (state: { paused: boolean; cancelled: boolean }) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Read-only projection; never mutates run state. */
  snapshot(input: {
    readonly results: readonly ChildResult[]
    readonly evidenceHead: string | null
    readonly boardPosts: number
    readonly budgetUsed: {
      readonly requests: number
      readonly tokens: number
      readonly costUsd: number
    }
  }): ConsoleState {
    return {
      runId: this.runId,
      runningChildren: input.results
        .filter((r) => r.status === "running")
        .map((r) => r.envelope.id),
      succeeded: input.results.filter((r) => r.status === "succeeded").length,
      failed: input.results.filter((r) => r.status === "failed").length,
      rejected: input.results.filter((r) => r.status === "rejected").length,
      blocked: input.results.filter((r) => r.status === "blocked").length,
      evidenceHead: input.evidenceHead,
      boardPosts: input.boardPosts,
      budgetUsed: input.budgetUsed,
      paused: this.paused,
      cancelled: this.cancelled,
    }
  }

  /** Operator controls mutate only control state. */
  control(action: ConsoleControl): { readonly paused: boolean; readonly cancelled: boolean } {
    if (action === "pause") this.paused = true
    else if (action === "resume") this.paused = false
    else if (action === "cancel") this.cancelled = true
    const state = { paused: this.paused, cancelled: this.cancelled }
    const listeners = Array.from(this.listeners)
    for (const listener of listeners) listener(state)
    return state
  }

  shouldSchedule(): boolean {
    return !this.paused && !this.cancelled
  }

  /**
   * R4-013: re-read an external control source (cross-process file). The
   * in-process console is already current — no-op. File-backed subclasses
   * override to pull in another process's pause/cancel and notify listeners
   * on change (so in-flight abort propagation stays event-driven).
   */
  refresh(): void {}
}

// ---------------------------------------------------------------------------
// BW-102: generated-program-as-skill review
// ---------------------------------------------------------------------------

export interface SkillReviewCheck {
  readonly id: string
  readonly ok: boolean
  readonly observed: string
}

export interface SkillReview {
  readonly programId: string
  readonly checks: readonly SkillReviewCheck[]
  readonly candidate: boolean
}

const SKILL_FORBIDDEN_PATTERNS: readonly (readonly [string, RegExp])[] = [
  [
    "no-network-call",
    /\b(fetch\s*\(|https?\.request|net\.connect|dns\.lookup|child_process.*curl|curl\s|\bwget\b)/,
  ],
  ["no-secret-read", /(process\.env|readFileSync\s*\([^)]*\.env|credentials|password|secret)/i],
  ["no-host-write", /(writeFileSync\s*\(\s*['"`]\/|execSync\s*\(|spawn\s*\()/],
]

export function reviewGeneratedProgram(input: {
  readonly programId: string
  readonly programText: string
  readonly run: ProgramRunRecord
}): SkillReview {
  const checks: SkillReviewCheck[] = []
  const bytes = Buffer.byteLength(input.programText, "utf8")
  checks.push({
    id: "bounded-size",
    ok: bytes > 0 && bytes <= 256_000,
    observed: `${bytes} bytes`,
  })
  for (const [id, pattern] of SKILL_FORBIDDEN_PATTERNS) {
    const matched = pattern.test(input.programText)
    checks.push({
      id,
      ok: !matched,
      observed: matched ? "forbidden pattern present" : "pattern absent",
    })
  }
  checks.push({
    id: "run-identity-bound",
    ok: input.run.programId === input.programId,
    observed: `run programId=${input.run.programId} expected=${input.programId}`,
  })
  checks.push({
    id: "sandboxed-execution-evidence",
    ok:
      input.run.outcome === "completed" &&
      input.run.policyDigest !== null &&
      input.run.policyDigest.length > 0,
    observed: `outcome=${input.run.outcome} policyDigest=${input.run.policyDigest === null ? "none" : "present"}`,
  })
  checks.push({
    id: "clean-exit",
    ok: input.run.outcome === "completed" && input.run.exitCode === 0,
    observed: `exit=${String(input.run.exitCode)}`,
  })
  checks.push({
    id: "deterministic-output-recorded",
    ok: input.run.outputDigest !== null,
    observed:
      input.run.outputDigest === null
        ? "no output digest"
        : `digest ${input.run.outputDigest.slice(0, 12)}…`,
  })
  return {
    programId: input.programId,
    checks,
    candidate: checks.every((c) => c.ok),
  }
}
