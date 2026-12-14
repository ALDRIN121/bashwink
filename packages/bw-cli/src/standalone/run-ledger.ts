/**
 * BW-097 durable shared run ledger: coordinator-owned transactional state over
 * per-actor hash-chained evidence.
 *
 * Design (from the Phase 4 plan):
 *  - Each actor (parent run or child) has an EXCLUSIVE evidence file and its own
 *    hash chain (`EvidenceRecorder` from bw-evidence). No parallel appends to a
 *    shared JSONL — interleaving is structurally impossible.
 *  - The coordinator alone writes the parent index: a JSON document that links
 *    child heads, assigns monotonic parent sequence numbers, and holds the
 *    shared budget reservations. Every mutation is a transactional
 *    write-to-temp + fsync + rename, so a crash can never leave a torn index.
 *  - Reservations are durable BEFORE dispatch: `reserve` persists an
 *    upper-bound hold keyed by a globally unique call id. `settle` is
 *    idempotent (same call id + same usage = no-op success; same id +
 *    different usage = refusal). An uncertain effect keeps its reservation;
 *    only a confirmed-unused reservation may be reclaimed.
 *  - Crash recovery: `reopen` reloads the index, re-verifies every actor chain
 *    against linked heads, and leaves unsettled reservations visible as
 *    `pending` — nothing already spent is silently freed.
 *
 * The CLI `team budget` and the task loop's evidence recorder both route
 * through this module, so the accounting is the same object the tests prove.
 */

import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import {
  EvidenceRecorder,
  verify as verifyEvidenceFile,
} from "../../../bw-evidence/src/recorder.ts"

export interface ReservationAmount {
  readonly requests: number
  readonly tokens: number
  readonly costUsd: number
}

export interface SharedBudgetLimits {
  readonly maxRequests: number
  readonly maxTokens: number
  readonly maxCostUsd: number
}

export type ReservationState = "pending" | "settled" | "uncertain" | "released"

export interface ReservationRecord {
  readonly callId: string
  readonly actorId: string
  readonly reserved: ReservationAmount
  readonly state: ReservationState
  readonly settledActual?: ReservationAmount
  readonly createdAt: string
  readonly settledAt?: string
}

export interface ActorLink {
  readonly actorId: string
  readonly evidenceFile: string
  readonly head: string
  readonly seq: number
  /**
   * Run the chain entries belong to (`sessionID` stamped by recorders created
   * through this ledger). Set when the link is first created; verification
   * requires EVERY entry in the linked file to carry this session, so a valid
   * chain from another run — or another actor's chain — cannot be substituted
   * by copying its head into the index.
   */
  readonly sessionID?: string
}

export interface RunLedgerIndex {
  readonly version: 1
  readonly runId: string
  readonly limits: SharedBudgetLimits
  readonly reservations: Readonly<Record<string, ReservationRecord>>
  readonly actors: Readonly<Record<string, ActorLink>>
  readonly boardSeq: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ReserveResult {
  readonly ok: boolean
  readonly reservation?: ReservationRecord
  readonly reason?: string
  /**
   * R4-003: true when this call id was already dispatched (terminal state) —
   * the caller must reconcile the existing effect, never re-dispatch it.
   */
  readonly alreadyDispatched?: boolean
}

function usageOf(
  index: RunLedgerIndex,
): ReservationAmount & { readonly reserved: number; readonly pending: number } {
  let total = zeroAmount()
  let reserved = 0
  let pending = 0
  for (const record of Object.values(index.reservations)) {
    if (record.state === "released") continue
    if (record.state === "settled" && record.settledActual !== undefined) {
      total = addAmount(total, record.settledActual)
    } else {
      total = addAmount(total, record.reserved)
      reserved += 1
      if (record.state === "pending") pending += 1
    }
  }
  return { ...total, reserved, pending }
}

function zeroAmount(): ReservationAmount {
  return { requests: 0, tokens: 0, costUsd: 0 }
}

function validateAmount(amount: ReservationAmount): string | null {
  if (
    !Number.isFinite(amount.requests) ||
    !Number.isFinite(amount.tokens) ||
    !Number.isFinite(amount.costUsd)
  )
    return "reservation amounts must be finite"
  if (amount.requests < 0 || amount.tokens < 0 || amount.costUsd < 0)
    return "reservation amounts must be non-negative"
  if (!Number.isInteger(amount.requests) || !Number.isInteger(amount.tokens))
    return "request/token reservations must be integers"
  return null
}

function addAmount(a: ReservationAmount, b: ReservationAmount): ReservationAmount {
  return {
    requests: a.requests + b.requests,
    tokens: a.tokens + b.tokens,
    costUsd: Number((a.costUsd + b.costUsd).toFixed(9)),
  }
}

function sameAmount(a: ReservationAmount, b: ReservationAmount): boolean {
  return a.requests === b.requests && a.tokens === b.tokens && a.costUsd === b.costUsd
}

const idSafe = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export class RunLedger {
  readonly runId: string
  readonly dir: string
  private readonly now: () => Date
  private index: RunLedgerIndex

  private constructor(dir: string, index: RunLedgerIndex, now: () => Date) {
    this.dir = dir
    this.index = index
    this.runId = index.runId
    this.now = now
  }

  static indexPath(dir: string): string {
    return path.join(dir, "ledger-index.json")
  }

  /** Create a fresh ledger (fails if one exists — use `open` to resume). */
  static create(input: {
    readonly dir: string
    readonly runId: string
    readonly limits: SharedBudgetLimits
    readonly now?: () => Date
  }): RunLedger {
    if (!idSafe.test(input.runId)) throw new Error(`invalid run id '${input.runId}'`)
    mkdirSync(input.dir, { recursive: true, mode: 0o700 })
    const ledger = new RunLedger(
      input.dir,
      {
        version: 1,
        runId: input.runId,
        limits: input.limits,
        reservations: {},
        actors: {},
        boardSeq: 0,
        createdAt: (input.now ?? (() => new Date()))().toISOString(),
        updatedAt: (input.now ?? (() => new Date()))().toISOString(),
      },
      input.now ?? (() => new Date()),
    )
    // R4-002: creation is a locked transaction too — two racing creators
    // cannot both "succeed" and clobber each other.
    ledger.acquireLock()
    try {
      if (existsSync(RunLedger.indexPath(input.dir)))
        throw new Error(
          `run ledger already exists at ${RunLedger.indexPath(input.dir)} — use open() to resume`,
        )
      ledger.persist()
    } finally {
      ledger.releaseLock()
    }
    return ledger
  }

  /** Resume a ledger from disk, verifying every linked actor chain first. */
  static open(input: { readonly dir: string; readonly now?: () => Date }): RunLedger {
    const file = RunLedger.indexPath(input.dir)
    if (!existsSync(file)) throw new Error(`run ledger not found: ${file}`)
    const index = JSON.parse(readFileSync(file, "utf8")) as RunLedgerIndex
    if (index.version !== 1)
      throw new Error(`unsupported run-ledger version ${String(index.version)}`)
    const ledger = new RunLedger(input.dir, index, input.now ?? (() => new Date()))
    ledger.verifyActors()
    return ledger
  }

  static exists(dir: string): boolean {
    return existsSync(RunLedger.indexPath(dir))
  }

  /**
   * R4-002: cross-process transaction lock. Every read-modify-write takes an
   * exclusive lock file (O_EXCL create), reloads the authoritative index from
   * disk inside the lock, applies the mutation, and persists before releasing.
   * Two handles in different processes can no longer both observe "free" and
   * lose one another's update on rename. A lock older than 30s is stale
   * (holder crashed mid-transaction) and is taken over.
   */
  private lockPath(): string {
    return `${RunLedger.indexPath(this.dir)}.lock`
  }

  private acquireLock(): void {
    const lock = this.lockPath()
    const deadline = Date.now() + 10_000
    for (;;) {
      try {
        const fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
        try {
          writeSync(fd, `${process.pid}\n`, null, "utf8")
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        // Stale takeover ONLY on a positively observed old lock. A stat error
        // (lock vanished mid-check) must never delete a live holder's lock —
        // that would let two transactions interleave.
        let stale = false
        try {
          stale = Date.now() - statSync(lock).mtimeMs > 30_000
        } catch {
          stale = false
        }
        if (stale) {
          rmSync(lock, { force: true })
          continue
        }
        if (Date.now() > deadline) throw new Error(`run ledger lock timeout: ${lock}`)
        const end = Date.now() + 5
        while (Date.now() < end) {
          /* spin-wait 5ms slices; the holder's transaction is short */
        }
      }
    }
  }

  private releaseLock(): void {
    try {
      rmSync(this.lockPath(), { force: true })
    } catch {
      /* lock already gone */
    }
  }

  private reloadFromDisk(): void {
    const file = RunLedger.indexPath(this.dir)
    if (!existsSync(file)) return
    const index = JSON.parse(readFileSync(file, "utf8")) as RunLedgerIndex
    if (index.version !== 1)
      throw new Error(`unsupported run-ledger version ${String(index.version)}`)
    this.index = index
  }

  private persist(): void {
    const tmp = `${RunLedger.indexPath(this.dir)}.tmp-${process.pid}-${Date.now()}`
    const fd = openSync(tmp, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC, 0o600)
    try {
      const body = `${JSON.stringify(this.index, null, 2)}\n`
      writeSync(fd, body, null, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, RunLedger.indexPath(this.dir))
  }

  private mutate(fn: (index: RunLedgerIndex) => RunLedgerIndex): void {
    this.acquireLock()
    try {
      this.reloadFromDisk()
      const next = fn(this.index)
      this.index = { ...next, updatedAt: this.now().toISOString() }
      this.persist()
    } finally {
      this.releaseLock()
    }
  }

  snapshot(): RunLedgerIndex {
    return JSON.parse(JSON.stringify(this.index)) as RunLedgerIndex
  }

  /** Totals counting settled actuals, live reservations (upper bounds), and uncertain holds. */
  usage(): ReservationAmount & { readonly reserved: number; readonly pending: number } {
    return usageOf(this.index)
  }

  /**
   * Durable admission: refuse anything that would over-commit the shared
   * budget. The reservation is on disk BEFORE the caller dispatches work.
   *
   * R4-002/R4-003: the admission check and the write happen inside ONE locked
   * transaction against freshly reloaded state — two processes cannot both
   * win the last unit. A replayed reserve for an already-terminal call
   * (settled/released/uncertain) is NEVER reported as fresh admission:
   * `alreadyDispatched` is set so the scheduler can reconcile instead of
   * re-dispatching the effect.
   */
  reserve(input: {
    readonly actorId: string
    readonly callId: string
    readonly amount: ReservationAmount
  }): ReserveResult {
    if (!idSafe.test(input.actorId))
      return { ok: false, reason: `invalid actor id '${input.actorId}'` }
    if (input.callId.trim().length === 0) return { ok: false, reason: "call id must be non-empty" }
    const invalid = validateAmount(input.amount)
    if (invalid !== null) return { ok: false, reason: invalid }

    let result: ReserveResult = { ok: false, reason: "uninitialized" }
    this.mutate((index) => {
      const existing = index.reservations[input.callId]
      if (existing !== undefined) {
        if (!sameAmount(existing.reserved, input.amount) || existing.actorId !== input.actorId) {
          result = {
            ok: false,
            reason: `call id '${input.callId}' already reserved under a different amount or actor (replay refused)`,
          }
          return index
        }
        // Idempotent lookup — state decides dispatchability. Only a still-
        // pending reservation may be (re)dispatched by this caller; terminal
        // states mean the effect already happened (or was released).
        result = {
          ok: existing.state === "pending",
          reservation: existing,
          alreadyDispatched: existing.state !== "pending",
          ...(existing.state !== "pending"
            ? {
                reason: `reservation '${input.callId}' is '${existing.state}' — effect already dispatched; reconcile, do not re-dispatch`,
              }
            : {}),
        }
        return index
      }
      const now = usageOf(index)
      const candidate = addAmount(now, input.amount)
      const limits = index.limits
      if (limits.maxRequests >= 0 && candidate.requests > limits.maxRequests) {
        result = {
          ok: false,
          reason: `shared request budget would be over-committed (${now.requests} + ${input.amount.requests} > ${limits.maxRequests})`,
        }
        return index
      }
      if (limits.maxTokens >= 0 && candidate.tokens > limits.maxTokens) {
        result = {
          ok: false,
          reason: `shared token budget would be over-committed (${now.tokens} + ${input.amount.tokens} > ${limits.maxTokens})`,
        }
        return index
      }
      if (limits.maxCostUsd >= 0 && candidate.costUsd > limits.maxCostUsd) {
        result = {
          ok: false,
          reason: `shared cost budget would be over-committed (${now.costUsd} + ${input.amount.costUsd} > ${limits.maxCostUsd})`,
        }
        return index
      }
      const record: ReservationRecord = {
        callId: input.callId,
        actorId: input.actorId,
        reserved: { ...input.amount },
        state: "pending",
        createdAt: this.now().toISOString(),
      }
      result = { ok: true, reservation: record, alreadyDispatched: false }
      return { ...index, reservations: { ...index.reservations, [input.callId]: record } }
    })
    return result
  }

  /**
   * Idempotent settlement. Settling the same call id with the same actuals is
   * a no-op success; settling with different actuals is refused — money spent
   * once is never double-counted or silently re-written.
   */
  settle(callId: string, actual: ReservationAmount): ReserveResult {
    const invalid = validateAmount(actual)
    if (invalid !== null) return { ok: false, reason: invalid }
    let result: ReserveResult = { ok: false, reason: "uninitialized" }
    this.mutate((index) => {
      const existing = index.reservations[callId]
      if (existing === undefined) {
        result = { ok: false, reason: `unknown reservation '${callId}'` }
        return index
      }
      if (existing.state === "settled") {
        result =
          existing.settledActual !== undefined && sameAmount(existing.settledActual, actual)
            ? { ok: true, reservation: existing }
            : {
                ok: false,
                reason: `reservation '${callId}' already settled with different usage (replay refused)`,
              }
        return index
      }
      if (existing.state === "released") {
        result = { ok: false, reason: `reservation '${callId}' was already released` }
        return index
      }
      if (
        actual.requests > existing.reserved.requests ||
        actual.tokens > existing.reserved.tokens ||
        actual.costUsd > existing.reserved.costUsd
      ) {
        result = {
          ok: false,
          reason: `settlement for '${callId}' exceeds its reservation — overrun must be refused, not booked`,
        }
        return index
      }
      const settled: ReservationRecord = {
        ...existing,
        state: "settled",
        settledActual: { ...actual },
        settledAt: this.now().toISOString(),
      }
      result = { ok: true, reservation: settled }
      return { ...index, reservations: { ...index.reservations, [callId]: settled } }
    })
    return result
  }

  /** Mark a reservation whose effect outcome is unknown. It keeps its hold. */
  markUncertain(callId: string, reason: string): ReserveResult {
    let result: ReserveResult = { ok: false, reason: "uninitialized" }
    this.mutate((index) => {
      const existing = index.reservations[callId]
      if (existing === undefined) {
        result = { ok: false, reason: `unknown reservation '${callId}'` }
        return index
      }
      if (existing.state === "settled") {
        result = { ok: true, reservation: existing }
        return index
      }
      if (existing.state !== "pending") {
        result = {
          ok: false,
          reason: `reservation '${callId}' is '${existing.state}', cannot mark uncertain`,
        }
        return index
      }
      const updated: ReservationRecord = {
        ...existing,
        state: "uncertain",
        settledActual: { ...existing.reserved },
      }
      void reason
      result = { ok: true, reservation: updated }
      return { ...index, reservations: { ...index.reservations, [callId]: updated } }
    })
    return result
  }

  /**
   * Reclaim a reservation — only when the caller confirms the effect never
   * happened (confirmed-unused). Uncertain reservations can never be freed by
   * this path, so a lost settlement can never double-spend the budget.
   */
  release(callId: string, confirmation: string): ReserveResult {
    if (confirmation.trim().length === 0)
      return { ok: false, reason: "release requires a confirmation that the effect never happened" }
    let result: ReserveResult = { ok: false, reason: "uninitialized" }
    this.mutate((index) => {
      const existing = index.reservations[callId]
      if (existing === undefined) {
        result = { ok: false, reason: `unknown reservation '${callId}'` }
        return index
      }
      if (existing.state === "settled") {
        result = { ok: false, reason: `cannot release settled reservation '${callId}'` }
        return index
      }
      if (existing.state === "uncertain") {
        result = {
          ok: false,
          reason: `reservation '${callId}' is uncertain — its effect is unknown and its hold must stay`,
        }
        return index
      }
      if (existing.state === "released") {
        result = { ok: true, reservation: existing }
        return index
      }
      const updated: ReservationRecord = { ...existing, state: "released" }
      result = { ok: true, reservation: updated }
      return { ...index, reservations: { ...index.reservations, [callId]: updated } }
    })
    return result
  }

  actorRecorder(actorId: string): EvidenceRecorder {
    const link = this.index.actors[actorId]
    const file = link?.evidenceFile ?? path.join(this.dir, `evidence-${actorId}.jsonl`)
    return new EvidenceRecorder({ directory: path.dirname(file), file: path.basename(file) })
  }

  /**
   * Coordinator-owned link step: record the actor's current head/seq in the index.
   * The session binding is stamped on FIRST link and never rewritten by a
   * later link, so re-linking cannot legitimize a substituted chain.
   */
  linkActorHead(actorId: string, evidenceFile: string, head: string, seq: number): void {
    this.mutate((index) => {
      const existing = index.actors[actorId]
      const link: ActorLink = {
        actorId,
        evidenceFile,
        head,
        seq,
        ...(existing?.sessionID !== undefined ? { sessionID: existing.sessionID } : {}),
      }
      return {
        ...index,
        actors: { ...index.actors, [actorId]: link },
      }
    })
  }

  /**
   * Stamp the run an actor's chain belongs to. Callers pass the session id
   * their recorders use (the ledger's own run id for ledger-created
   * recorders). Verification then requires every entry in the linked file to
   * carry that session.
   */
  bindActorSession(actorId: string, sessionID: string): void {
    this.mutate((index) => {
      const existing = index.actors[actorId]
      if (existing === undefined)
        throw new Error(`cannot bind session for unlinked actor '${actorId}'`)
      if (existing.sessionID !== undefined && existing.sessionID !== sessionID)
        throw new Error(
          `actor '${actorId}' is already bound to session '${existing.sessionID}' — rebinding to '${sessionID}' refused`,
        )
      return {
        ...index,
        actors: { ...index.actors, [actorId]: { ...existing, sessionID } },
      }
    })
  }

  nextBoardSeq(): number {
    let assigned = 0
    this.mutate((index) => {
      assigned = index.boardSeq + 1
      return { ...index, boardSeq: assigned }
    })
    return assigned
  }

  /** Verify every linked actor chain against its linked head. Throws on mismatch. */
  verifyActors(expectedActorIds?: readonly string[]): {
    readonly ok: boolean
    readonly checked: number
    readonly reason?: string
  } {
    // R4-004: when the caller knows the run's actor set (production runs do),
    // every expected actor must have a link — zero links is not "verified".
    if (expectedActorIds !== undefined) {
      for (const actorId of expectedActorIds) {
        if (this.index.actors[actorId] === undefined)
          throw new Error(
            `actor '${actorId}' has no linked evidence (expected actor set incomplete)`,
          )
      }
    }
    let checked = 0
    for (const link of Object.values(this.index.actors)) {
      checked += 1
      // R4-004: each actor's evidence must live at its canonical exclusive
      // path. A same-run sibling's file (valid chain, valid head/seq when
      // copied) is NOT this actor's evidence — substitution refused here.
      const canonical = path.join(this.dir, `evidence-${link.actorId}.jsonl`)
      if (path.resolve(link.evidenceFile) !== path.resolve(canonical))
        throw new Error(
          `actor '${link.actorId}' evidence link points at '${link.evidenceFile}', not its canonical '${canonical}' (sibling/foreign substitution refused)`,
        )
      const result = verifyEvidenceFile(link.evidenceFile)
      if (!result.ok)
        throw new Error(`actor '${link.actorId}' evidence chain invalid: ${result.reason}`)
      if (result.head !== link.head || result.entries !== link.seq)
        throw new Error(
          `actor '${link.actorId}' evidence head mismatch: index links head=${link.head.slice(0, 12)}… seq=${link.seq}, file has head=${result.head.slice(0, 12)}… seq=${result.entries}`,
        )
      if (link.sessionID !== undefined && result.entries > 0) {
        const text = readFileSync(link.evidenceFile, "utf8")
        for (const line of text.split("\n")) {
          if (line.trim().length === 0) continue
          let entry: unknown
          try {
            entry = JSON.parse(line)
          } catch {
            throw new Error(`actor '${link.actorId}' evidence chain invalid: unparsable entry`)
          }
          const sessionID = (entry as { call?: { sessionID?: unknown } }).call?.sessionID
          if (sessionID !== link.sessionID)
            throw new Error(
              `actor '${link.actorId}' evidence chain belongs to session '${String(sessionID)}', not bound session '${link.sessionID}' (substituted chain refused)`,
            )
        }
      }
    }
    return { ok: true, checked }
  }

  reservations(): readonly ReservationRecord[] {
    return Object.values(this.index.reservations).sort((a, b) =>
      a.createdAt < b.createdAt
        ? -1
        : a.createdAt > b.createdAt
          ? 1
          : a.callId.localeCompare(b.callId),
    )
  }
}
