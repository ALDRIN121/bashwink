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
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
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
      // R4-016 (round 4): bind the LINK ITSELF (its target path + mode),
      // never the target's contents -- retargeting a link to same-bytes
      // content elsewhere must change the fingerprint.
      const linkTarget = readlinkSync(abs)
      return `${rel}:symlink:${linkTarget}:${(lst.mode & 0o777).toString(8)}`
    }
    const size = statSync(abs).size
    // Unreadable entries REFUSE the fingerprint rather than vanishing
    // from it (a skipped file would silently shrink the approved set).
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

  /**
   * R4-019 (round 3): the operator names the distinguishing test for the
   * hypothesis the loop opened (the auto-opened record carries none).
   * Empty tests refuse.
   */
  setDistinguishingTest(id: string, test: string): Hypothesis {
    const existing = this.byId.get(id)
    if (existing === undefined) throw new Error(`unknown hypothesis '${id}'`)
    if (test.trim().length === 0) throw new Error("distinguishing test must be non-empty")
    const updated: Hypothesis = { ...existing, distinguishingTest: test }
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
  declareRootCause(scope?: { readonly runId?: string; readonly workspace?: string }): {
    readonly rootCauseId: string | null
    readonly reason: string
  } {
    // R4-019 (round 6): optional run/workspace scope -- when given, only
    // hypotheses inside that scope can be confirmed, rival or root cause.
    const allInScope = [...this.byId.values()]
    const all =
      scope === undefined
        ? allInScope
        : allInScope.filter(
            (h) =>
              (scope.runId === undefined || h.runId === scope.runId) &&
              (scope.workspace === undefined || h.workspace === scope.workspace),
          )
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

/**
 * R4-019: persistent run/workspace-scoped debug ledger. The manual CLI
 * (`bashwink debug ledger --run <id> ...`) and the task loop share ONE
 * file per (run, workspace) pair. Workspace identity is the canonical
 * workspace path -- the same string the task loop stamps on hypotheses
 * -- so a CLI-authored diagnosis and a loop-recorded open hypothesis
 * meet in one scope. (The phase4 CLI previously hashed the workspace
 * while the loop compared raw paths; the scopes could never match.)
 */
export interface PersistentDebugLedgerOptions {
  readonly file: string
  /**
   * Observation resolver: a `probe:<ref>` pointer is evidence only when
   * it resolves to an attribution record written by THIS run's tool
   * execution (recorded probe observations). Bare strings never qualify.
   */
  readonly resolveProbe?: (ref: string) => string | null
}

export class PersistentDebugLedger extends HypothesisLedger {
  private readonly file: string
  private readonly resolveProbe: ((ref: string) => string | null) | undefined
  /** Probe observations recorded by the run itself, keyed by pointer. */
  private readonly observations = new Map<string, string>()

  constructor(options: PersistentDebugLedgerOptions) {
    super()
    this.file = options.file
    this.resolveProbe = options.resolveProbe as ((ref: string) => string | null) | undefined
    this.load()
  }

  /**
   * Record an observation produced by this run's own probe execution.
   * Empty/whitespace details refuse -- stored presence alone is not
   * evidence (R4-019 round 3).
   */
  recordObservation(pointer: string, detail: string): void {
    if (typeof detail !== "string" || detail.trim().length === 0)
      throw new Error(`refusing to record empty probe observation for '${pointer}'`)
    this.observations.set(pointer, detail)
    this.persist()
  }

  /** Evidence qualifies only if it resolves to a recorded observation. */
  probeQualifies(pointer: string): boolean {
    if (!pointer.startsWith("probe:")) return false
    const recorded = this.observations.get(pointer)
    if (recorded !== undefined) return recorded.trim().length > 0
    if (this.resolveProbe === undefined) return false
    const resolved = this.resolveProbe(pointer)
    // R4-019: only a non-empty observation string qualifies -- null,
    // undefined and "" are all non-evidence.
    return typeof resolved === "string" && resolved.trim().length > 0
  }

  override add(input: {
    readonly id: string
    readonly claim: string
    readonly distinguishingTest?: string
    readonly runId?: string
    readonly workspace?: string
    readonly alternativeId?: string
  }): Hypothesis {
    const h = super.add(input)
    this.persist()
    return h
  }

  override attachEvidence(id: string, pointer: string): Hypothesis {
    const h = super.attachEvidence(id, pointer)
    this.persist()
    return h
  }

  override setDistinguishingTest(id: string, test: string): Hypothesis {
    const h = super.setDistinguishingTest(id, test)
    this.persist()
    return h
  }

  override confirm(id: string): Hypothesis {
    const h = super.confirm(id)
    this.persist()
    return h
  }

  override refute(id: string, reason: string): Hypothesis {
    const h = super.refute(id, reason)
    this.persist()
    return h
  }

  private load(): void {
    try {
      const raw = readFileSync(this.file, "utf8")
      const data = JSON.parse(raw) as {
        hypotheses?: readonly Record<string, unknown>[]
        observations?: Readonly<Record<string, string>>
      }
      for (const [pointer, detail] of Object.entries(data.observations ?? {})) {
        this.observations.set(pointer, detail)
      }
      for (const entry of data.hypotheses ?? []) {
        const id = String(entry["id"] ?? "")
        if (id === "") continue
        try {
          super.add({
            id,
            claim: String(entry["claim"] ?? ""),
            ...(typeof entry["distinguishingTest"] === "string"
              ? { distinguishingTest: entry["distinguishingTest"] }
              : {}),
            ...(typeof entry["runId"] === "string" ? { runId: entry["runId"] } : {}),
            ...(typeof entry["workspace"] === "string" ? { workspace: entry["workspace"] } : {}),
            ...(typeof entry["alternativeId"] === "string"
              ? { alternativeId: entry["alternativeId"] }
              : {}),
          })
        } catch {
          continue
        }
        const pointers = Array.isArray(entry["evidencePointers"])
          ? (entry["evidencePointers"] as unknown[]).filter(
              (x): x is string => typeof x === "string",
            )
          : []
        for (const pointer of pointers) {
          if (pointer.startsWith("refuted:")) continue
          try {
            super.attachEvidence(id, pointer)
          } catch {
            /* stale entry */
          }
        }
        const status = String(entry["status"] ?? "open")
        if (status === "refuted") {
          const reason =
            pointers.find((x) => x.startsWith("refuted:"))?.slice("refuted: ".length) ??
            "refuted on reload"
          try {
            super.refute(id, reason)
          } catch {
            /* keep open */
          }
        } else if (status === "confirmed") {
          try {
            super.confirm(id)
          } catch {
            /* rival state may have changed; stays open */
          }
        }
      }
    } catch {
      // No file (fresh ledger) or unreadable -- start empty; mutations persist.
    }
  }

  private persist(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const body = {
        hypotheses: super.all(),
        observations: Object.fromEntries(this.observations),
      }
      const tmp = `${this.file}.tmp-${process.pid}`
      writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, this.file)
    } catch {
      // Persistence failure must not break the run; the in-memory ledger
      // remains authoritative for this process.
    }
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
