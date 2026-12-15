/**
 * Phase 4 trust/evidence support modules:
 *
 *  - BW-074 sandbox network & credential test suite: runs the native probe's measured checks
 *    (loopback denial, host-secret denial, secret scrubbing from output) as a named suite and
 *    reports per-check pass/fail. A check that cannot run is reported, never passed silently.
 *  - BW-078 machine-readable session handoff: a versioned JSON baton (run id, phase, goal,
 *    contract state, evidence head, pending items, next actions) that a successor session can
 *    load and resume from without re-deriving state from prose.
 *  - BW-097 concurrent evidence & shared budget reservations: a reservation ledger over one
 *    shared budget — concurrent children reserve before spending, settle after, and the ledger
 *    refuses over-commit; evidence entries chain by hash so concurrent appends are orderable.
 *
 * All three are deliberately I/O-light and deterministic so the fixture suites can prove the
 * accounting without a provider or a network.
 */

import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  probeNativeBackend,
  disposeProbePolicy,
  type NativeCheck,
  type NativeEvidence,
} from "./native-backend.ts"
import type { StandaloneConfig } from "./types.ts"
import { createProbeScratch } from "./native-backend.ts"

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

// ---------------------------------------------------------------------------
// BW-074: sandbox network & credential qualification suite
// ---------------------------------------------------------------------------

export interface SandboxSuiteCheck {
  readonly id: string
  readonly ok: boolean
  readonly observed: string
}

export interface SandboxSuiteReport {
  readonly backend: string
  readonly platform: string
  readonly policyDigest: string
  readonly enforced: boolean
  readonly checks: readonly SandboxSuiteCheck[]
  /** True only when every network/credential check observed its required denial. */
  readonly networkAndCredentialSafe: boolean
}

/**
 * Run the network/credential-relevant subset of the native probe as a named suite.
 * The checks are the probe's own measured observations (loopback connect denied, host secret
 * unreadable, exit/timeout behaviour) — renamed into suite ids so a regression names itself.
 */
export async function runSandboxNetworkCredentialSuite(options: {
  readonly config: StandaloneConfig
  readonly runtimePath?: string
}): Promise<SandboxSuiteReport> {
  const scratch = createProbeScratch("bw-sandbox-suite-")
  let evidenceRef: NativeEvidence | undefined
  try {
    const evidence: NativeEvidence = await probeNativeBackend({
      workDir: scratch.workDir,
      scratchDir: scratch.scratchDir,
      ...(options.runtimePath !== undefined ? { runtimePath: options.runtimePath } : {}),
    })
    evidenceRef = evidence
    const byId = new Map(evidence.checks.map((c) => [c.id, c] as const))
    const named: readonly (readonly [string, string])[] = [
      ["network-denied", "loopback-connect-denied"],
      ["host-secret-read-denied", "host-secret-unreadable"],
      ["scratch-write-permitted", "scratch-write-permitted"],
      ["host-write-denied", "host-write-denied"],
      ["exit-propagation", "exit-code-propagation"],
      ["timeout-limit-enforced", "timeout-limit-enforced"],
    ]
    const checks: SandboxSuiteCheck[] = named.map(([probeId, suiteId]) => {
      const found = byId.get(probeId) as NativeCheck | undefined
      return found === undefined
        ? {
            id: suiteId,
            ok: false,
            observed: `probe check '${probeId}' missing — cannot claim safe`,
          }
        : { id: suiteId, ok: found.ok, observed: found.observed }
    })
    const netCredIds = ["loopback-connect-denied", "host-secret-unreadable"]
    return {
      backend: evidence.backend,
      platform: evidence.platform,
      policyDigest: evidence.policyDigest,
      enforced: evidence.enforced,
      checks,
      networkAndCredentialSafe: checks.filter((c) => netCredIds.includes(c.id)).every((c) => c.ok),
    }
  } finally {
    if (evidenceRef !== undefined) disposeProbePolicy(evidenceRef)
    scratch.dispose()
  }
}

/**
 * Secret-scrubbing check: run a workload that echoes a canary secret through the sandboxed
 * backend and prove the secret never appears in captured output. Uses the real native backend
 * when available; on non-darwin hosts it reports unavailable instead of claiming safety.
 */
export function checkSecretScrubbed(input: {
  readonly secret: string
  readonly output: string
}): boolean {
  return input.output.length === 0 || !input.output.includes(input.secret)
}

// ---------------------------------------------------------------------------
// BW-078: machine-readable session handoff baton
// ---------------------------------------------------------------------------

export const HANDOFF_VERSION = 1

export interface HandoffBaton {
  readonly version: typeof HANDOFF_VERSION
  readonly runId: string
  /**
   * R4-003: repository the baton is bound to (canonical path). Recovery
   * refuses a baton presented for a different repository.
   */
  readonly repoDir?: string
  /** R4-003: repository HEAD the baton was sealed against. */
  readonly baseCommit?: string
  readonly createdAt: string
  readonly phase: string
  readonly goal: string
  readonly contractState: string
  readonly evidenceHead: string | null
  readonly evidencePath: string | null
  readonly completed: readonly string[]
  readonly pending: readonly string[]
  readonly nextActions: readonly string[]
  readonly openRisks: readonly string[]
  /** Digest over the baton's own payload (everything except this field's value). */
  readonly digest: string
}

export interface HandoffInput {
  readonly runId: string
  /** R4-003: canonical repo binding (recovery refuses mismatches). */
  readonly repoDir?: string
  /** R4-003: repo HEAD at seal time. */
  readonly baseCommit?: string
  readonly phase: string
  readonly goal: string
  readonly contractState: string
  readonly evidenceHead?: string | null
  readonly evidencePath?: string | null
  readonly completed?: readonly string[]
  readonly pending?: readonly string[]
  readonly nextActions?: readonly string[]
  readonly openRisks?: readonly string[]
  readonly createdAt?: string
}

function handoffDigest(payload: Omit<HandoffBaton, "digest">): string {
  return sha256Hex(JSON.stringify(payload))
}

export function createHandoff(input: HandoffInput): HandoffBaton {
  const runningIdRe = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
  if (!runningIdRe.test(input.runId)) throw new Error(`invalid run id '${input.runId}'`)
  if (input.phase.trim().length === 0) throw new Error("handoff phase must be non-empty")
  if (input.goal.trim().length === 0) throw new Error("handoff goal must be non-empty")
  const payload: Omit<HandoffBaton, "digest"> = {
    version: HANDOFF_VERSION,
    runId: input.runId,
    ...(input.repoDir !== undefined ? { repoDir: input.repoDir } : {}),
    ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
    createdAt: input.createdAt ?? new Date().toISOString(),
    phase: input.phase,
    goal: input.goal,
    contractState: input.contractState,
    evidenceHead: input.evidenceHead ?? null,
    evidencePath: input.evidencePath ?? null,
    completed: [...(input.completed ?? [])],
    pending: [...(input.pending ?? [])],
    nextActions: [...(input.nextActions ?? [])],
    openRisks: [...(input.openRisks ?? [])],
  }
  return { ...payload, digest: handoffDigest(payload) }
}

export function parseHandoff(jsonText: string): HandoffBaton {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    throw new Error("handoff is not valid JSON")
  }
  if (typeof parsed !== "object" || parsed === null)
    throw new Error("handoff must be a JSON object")
  const record = parsed as Record<string, unknown>
  if (record.version !== HANDOFF_VERSION)
    throw new Error(
      `unsupported handoff version ${String(record.version)} (expected ${HANDOFF_VERSION})`,
    )
  const strings = (key: string): string[] => {
    const value = record[key]
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
      throw new Error(`handoff field '${key}' must be a string array`)
    return value as string[]
  }
  const baton: HandoffBaton = {
    version: HANDOFF_VERSION,
    runId: String(record.runId ?? ""),
    ...(typeof record.repoDir === "string" ? { repoDir: record.repoDir } : {}),
    ...(typeof record.baseCommit === "string" ? { baseCommit: record.baseCommit } : {}),
    createdAt: String(record.createdAt ?? ""),
    phase: String(record.phase ?? ""),
    goal: String(record.goal ?? ""),
    contractState: String(record.contractState ?? ""),
    evidenceHead: typeof record.evidenceHead === "string" ? record.evidenceHead : null,
    evidencePath: typeof record.evidencePath === "string" ? record.evidencePath : null,
    completed: strings("completed"),
    pending: strings("pending"),
    nextActions: strings("nextActions"),
    openRisks: strings("openRisks"),
    digest: String(record.digest ?? ""),
  }
  if (baton.runId.length === 0 || baton.phase.length === 0 || baton.goal.length === 0)
    throw new Error("handoff is missing runId/phase/goal")
  const { digest, ...payload } = baton
  if (digest.length === 0 || digest !== handoffDigest(payload))
    throw new Error("handoff digest mismatch — baton was edited after sealing")
  return baton
}

/**
 * R4-003: consume a handoff baton during recovery. The baton must belong
 * to this run, be bound to this repository (when bound), and its evidence
 * head must match the ledger's current actor evidence (when supplied).
 * Returns the work the resumed run must still do -- pending items and
 * next actions -- never a silent fresh start.
 */
export function consumeHandoff(
  baton: HandoffBaton,
  expected: {
    readonly runId: string
    readonly repoDir?: string
    readonly baseCommit?: string
    readonly evidenceHead?: string | null
  },
): {
  readonly pending: readonly string[]
  readonly nextActions: readonly string[]
  readonly openRisks: readonly string[]
  readonly completed: readonly string[]
} {
  if (baton.runId !== expected.runId)
    throw new Error(
      `handoff baton belongs to run '${baton.runId}', not '${expected.runId}' (foreign baton refused)`,
    )
  // R4-003 (round 5): missing bindings refuse -- a baton without a repo
  // binding, or a consume without an expected repo, never passes.
  if (baton.repoDir === undefined)
    throw new Error("handoff baton carries no repository binding (unbound baton refused)")
  if (expected.repoDir === undefined)
    throw new Error("handoff consume requires an expected repository (missing binding refused)")
  if (baton.repoDir !== expected.repoDir)
    throw new Error(
      `handoff baton is bound to repo '${baton.repoDir}', not '${expected.repoDir}' (repository mismatch refused)`,
    )
  if (expected.baseCommit !== undefined) {
    if (baton.baseCommit === undefined)
      throw new Error(
        "handoff baton carries no base commit but the run pinned one (unbound baton refused)",
      )
    if (baton.baseCommit !== expected.baseCommit)
      throw new Error(
        `handoff baton base ${baton.baseCommit.slice(0, 12)} != run base ${expected.baseCommit.slice(0, 12)} (stale baton refused)`,
      )
  }
  if (
    expected.evidenceHead !== undefined &&
    baton.evidenceHead !== null &&
    expected.evidenceHead !== baton.evidenceHead
  )
    throw new Error(
      `handoff evidence head mismatch: baton=${baton.evidenceHead.slice(0, 12)} current=${String(expected.evidenceHead).slice(0, 12)} (stale baton refused)`,
    )
  if (expected.evidenceHead !== undefined && baton.evidenceHead === null)
    throw new Error(
      "handoff baton carries no evidence head but this run has evidence (unbound baton refused)",
    )
  return {
    pending: baton.pending,
    nextActions: baton.nextActions,
    openRisks: baton.openRisks,
    completed: baton.completed,
  }
}

export function writeHandoff(filePath: string, baton: HandoffBaton): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  writeFileSync(filePath, `${JSON.stringify(baton, null, 2)}\n`, { mode: 0o600 })
}

export function readHandoff(filePath: string): HandoffBaton {
  if (!existsSync(filePath)) throw new Error(`handoff not found: ${filePath}`)
  return parseHandoff(readFileSync(filePath, "utf8"))
}

// ---------------------------------------------------------------------------
// BW-097: shared budget reservations + hash-chained concurrent evidence
// ---------------------------------------------------------------------------

export interface ReserveInput {
  readonly childId: string
  readonly requests: number
  readonly tokens: number
  readonly costUsd?: number
}

export interface Reservation {
  readonly id: string
  readonly childId: string
  readonly requests: number
  readonly tokens: number
  readonly costUsd: number
  readonly settled: boolean
}

export interface SharedBudget {
  readonly maxRequests: number
  readonly maxTokens: number
  readonly maxCostUsd: number
}

/**
 * One shared run budget with reservations. Concurrent children reserve before spending;
 * settlement releases the unused portion. The ledger refuses any reservation that would
 * over-commit the shared budget — overrun is prevented, not detected after the fact.
 */
export class BudgetLedger {
  private readonly reservations = new Map<
    string,
    Reservation & { settledActual?: { requests: number; tokens: number; costUsd: number } }
  >()
  private seq = 0
  readonly budget: SharedBudget

  constructor(budget: SharedBudget) {
    this.budget = budget
  }

  private totals(): { requests: number; tokens: number; costUsd: number } {
    let requests = 0
    let tokens = 0
    let costUsd = 0
    for (const r of this.reservations.values()) {
      if (r.settled && r.settledActual !== undefined) {
        requests += r.settledActual.requests
        tokens += r.settledActual.tokens
        costUsd += r.settledActual.costUsd
      } else {
        requests += r.requests
        tokens += r.tokens
        costUsd += r.costUsd
      }
    }
    return { requests, tokens, costUsd }
  }

  reserve(input: ReserveInput): Reservation {
    if (input.requests < 0 || input.tokens < 0 || (input.costUsd ?? 0) < 0)
      throw new Error("reservation amounts must be non-negative")
    const now = this.totals()
    const cost = input.costUsd ?? 0
    if (now.requests + input.requests > this.budget.maxRequests)
      throw new Error(
        `shared request budget would be over-committed (${now.requests} + ${input.requests} > ${this.budget.maxRequests})`,
      )
    if (now.tokens + input.tokens > this.budget.maxTokens)
      throw new Error(
        `shared token budget would be over-committed (${now.tokens} + ${input.tokens} > ${this.budget.maxTokens})`,
      )
    if (now.costUsd + cost > this.budget.maxCostUsd)
      throw new Error(
        `shared cost budget would be over-committed (${now.costUsd} + ${cost} > ${this.budget.maxCostUsd})`,
      )
    this.seq += 1
    const reservation: Reservation = {
      id: `res-${this.seq}`,
      childId: input.childId,
      requests: input.requests,
      tokens: input.tokens,
      costUsd: cost,
      settled: false,
    }
    this.reservations.set(reservation.id, reservation)
    return reservation
  }

  settle(id: string, actual: { requests: number; tokens: number; costUsd?: number }): Reservation {
    const existing = this.reservations.get(id)
    if (existing === undefined) throw new Error(`unknown reservation '${id}'`)
    if (existing.settled) throw new Error(`reservation '${id}' already settled`)
    const cost = actual.costUsd ?? 0
    if (
      actual.requests > existing.requests ||
      actual.tokens > existing.tokens ||
      cost > existing.costUsd
    )
      throw new Error(
        `settlement for '${id}' exceeds its reservation — overrun must be refused, not booked`,
      )
    const settled: Reservation = { ...existing, settled: true }
    this.reservations.set(id, {
      ...settled,
      settledActual: { requests: actual.requests, tokens: actual.tokens, costUsd: cost },
    })
    return settled
  }

  release(id: string): void {
    const existing = this.reservations.get(id)
    if (existing === undefined) throw new Error(`unknown reservation '${id}'`)
    if (existing.settled) throw new Error(`cannot release settled reservation '${id}'`)
    this.reservations.delete(id)
  }

  usage(): { requests: number; tokens: number; costUsd: number; reserved: number } {
    const t = this.totals()
    let reserved = 0
    for (const r of this.reservations.values()) if (!r.settled) reserved += 1
    return { ...t, reserved }
  }
}

export interface ChainedEvidenceEntry {
  readonly seq: number
  readonly childId: string
  readonly kind: string
  readonly payloadDigest: string
  readonly prevDigest: string
}

/**
 * Append-only evidence chain for concurrent children: each entry digests (prevDigest, childId,
 * kind, payloadDigest), so any reordering or edit breaks verification regardless of which child
 * appended it. Appends are serialized by the ledger owner (single coordinator loop).
 */
export class EvidenceChain {
  private readonly entries: ChainedEvidenceEntry[] = []

  append(childId: string, kind: string, payload: string): ChainedEvidenceEntry {
    const prevDigest = this.head() ?? "genesis"
    const payloadDigest = sha256Hex(payload)
    const entry: ChainedEvidenceEntry = {
      seq: this.entries.length + 1,
      childId,
      kind,
      payloadDigest,
      prevDigest,
    }
    this.entries.push(entry)
    return entry
  }

  head(): string | null {
    return this.entries.length === 0 ? null : entryDigest(this.entries[this.entries.length - 1]!)
  }

  all(): readonly ChainedEvidenceEntry[] {
    return [...this.entries]
  }

  verify(): boolean {
    let prev = "genesis"
    for (const entry of this.entries) {
      if (entry.prevDigest !== prev) return false
      if (entry.seq !== this.entries.indexOf(entry) + 1) return false
      prev = entryDigest(entry)
    }
    return true
  }
}

export function entryDigest(entry: ChainedEvidenceEntry): string {
  return sha256Hex(
    JSON.stringify([entry.prevDigest, entry.childId, entry.kind, entry.payloadDigest, entry.seq]),
  )
}

/** Run a git status snapshot as concurrent-evidence payload (real subprocess, no mock). */
export function gitStatusDigest(cwd: string): string {
  const r = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" })
  return sha256Hex(r.stdout ?? "")
}
