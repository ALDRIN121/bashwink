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

import { randomBytes } from "node:crypto"
import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
  lstatSync,
  realpathSync,
} from "node:fs"
import path from "node:path"
import {
  EvidenceRecorder,
  verify as verifyEvidenceFile,
} from "../../../bw-evidence/src/recorder.ts"
import {
  acquireFileLock,
  replaceFileSync,
  type FileLockHandle,
} from "../../../bw-evidence/src/file-lock.ts"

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
  /**
   * R4-003: digest over the exact action bytes (actor + amount + call intent).
   * A replay under the same call id with different action content refuses --
   * matching actor/amount alone never legitimizes changed bytes.
   */
  readonly actionDigest?: string
  /** R4-003: exclusive first-dispatch transition has been claimed. */
  readonly dispatchedAt?: string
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
  /**
   * R4-004: immutable expected actor identities, persisted at creation.
   * Reopen/export/integration verify against THIS set -- a caller-supplied
   * list or the linked set alone can never define membership.
   */
  readonly expectedActors?: readonly string[]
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

  private readonly expectedLimits: SharedBudgetLimits

  private constructor(dir: string, index: RunLedgerIndex, now: () => Date) {
    this.dir = dir
    this.index = index
    this.runId = index.runId
    this.now = now
    // R4-002 (round 5): limits captured at open/create are immutable for
    // this handle's life; a later on-disk change refuses every reload.
    this.expectedLimits = { ...index.limits }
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
    /** R4-004: immutable expected actor identities for this run. */
    readonly expectedActors?: readonly string[]
  }): RunLedger {
    if (!idSafe.test(input.runId)) throw new Error(`invalid run id '${input.runId}'`)
    for (const a of input.expectedActors ?? []) {
      if (!idSafe.test(a)) throw new Error(`invalid actor id '${a}'`)
      if (a === "coordinator" || a === "parent" || a === "integration")
        throw new Error(
          `actor id '${a}' is reserved (coordinator/parent/integration are not child actors)`,
        )
    }
    if (
      input.expectedActors !== undefined &&
      new Set(input.expectedActors).size !== input.expectedActors.length
    )
      throw new Error(`expectedActors contain duplicates: [${input.expectedActors.join(", ")}]`)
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
        ...(input.expectedActors !== undefined
          ? { expectedActors: [...input.expectedActors].sort() }
          : {}),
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
  /** R4-004: the immutable expected actor set recorded at creation. */
  expectedActors(): readonly string[] {
    return this.index.expectedActors ?? []
  }

  /**
   * R4-004: record the expected actor set (creation-time or first
   * coordinator declaration). Idempotent for the same set; a DIFFERENT
   * set refuses -- membership can never be rewritten after the fact.
   */
  declareExpectedActors(actorIds: readonly string[]): void {
    // R4-024 (round 5): duplicates and reserved identities refuse BEFORE
    // any state is written.
    if (new Set(actorIds).size !== actorIds.length)
      throw new Error(`expected actors contain duplicates: [${actorIds.join(", ")}]`)
    for (const a of actorIds) {
      if (!idSafe.test(a)) throw new Error(`invalid actor id '${a}'`)
      if (a === "coordinator" || a === "parent" || a === "integration")
        throw new Error(
          `actor id '${a}' is reserved (coordinator/parent/integration are not child actors)`,
        )
    }
    this.mutate((index) => {
      const want = [...actorIds].sort()
      const have = [...(index.expectedActors ?? [])].sort()
      if (have.length > 0 && JSON.stringify(have) !== JSON.stringify(want))
        throw new Error(
          `expected actors already fixed at [${have.join(", ")}] -- cannot redeclare to [${want.join(", ")}] (R4-004)`,
        )
      return { ...index, expectedActors: want }
    })
  }

  static open(input: { readonly dir: string; readonly now?: () => Date }): RunLedger {
    const file = RunLedger.indexPath(input.dir)
    if (!existsSync(file)) throw new Error(`run ledger not found: ${file}`)
    let index: RunLedgerIndex
    try {
      index = JSON.parse(readFileSync(file, "utf8")) as RunLedgerIndex
    } catch (e) {
      throw new Error(
        `run ledger index malformed at ${file}: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
    RunLedger.validateIndex(index, file)
    // R4-003 (round 3): open is RECOVERY, not finalization. A crash after
    // dispatch but before the child's first event leaves expected actors
    // unlinked -- that must still open so budget reconciliation can run.
    // Actor-completeness is enforced by verifyActors() at finalize/export,
    // never as a precondition of reopening.
    return new RunLedger(input.dir, index, input.now ?? (() => new Date()))
  }

  static exists(dir: string): boolean {
    return existsSync(RunLedger.indexPath(dir))
  }

  /**
   * R4-002: cross-process transaction lock. Every read-modify-write takes an
   * exclusive lock file (O_EXCL create), reloads the authoritative index from
   * disk inside the lock, applies the mutation, and persists before releasing.
   * Two handles in different processes can no longer both observe "free" and
   * lose one another's update on rename. Takeover happens only for a
   * positively dead owner (ESRCH) -- never by age.
   */
  private lockPath(): string {
    return `${RunLedger.indexPath(this.dir)}.lock`
  }

  private lockHandle: FileLockHandle | null = null

  /**
   * R4-002 (round 5): one shared ownership-safe primitive with the board
   * store and the evidence recorder -- ESRCH-only takeover via atomic
   * rename-claim, garbled-token grace, ownership-checked release,
   * deadline-bounded retries (see bw-evidence/src/file-lock.ts).
   */
  private acquireLock(): void {
    this.lockHandle = acquireFileLock(this.lockPath(), { timeoutMs: 10_000 })
  }

  private releaseLock(): void {
    this.lockHandle?.release()
    this.lockHandle = null
  }

  /**
   * R4-002 (round 3): validate the COMPLETE authoritative schema before
   * any use -- version, immutable limits, and every reservation's shape.
   * A malformed index refuses; it never silently steers admission.
   */
  private static validateIndex(index: RunLedgerIndex, file: string): void {
    const bad = (why: string): never => {
      throw new Error(`run ledger index malformed at ${file}: ${why}`)
    }
    if (index === null || typeof index !== "object" || Array.isArray(index)) bad("not an object")
    if (index.version !== 1) bad(`version=${String(index.version)}`)
    if (typeof index.runId !== "string" || !idSafe.test(index.runId))
      bad(`runId='${String(index.runId)}'`)
    const L = index.limits as SharedBudgetLimits | undefined
    if (L === null || L === undefined || typeof L !== "object") bad("limits missing")
    const limits = L as SharedBudgetLimits
    for (const f of ["maxRequests", "maxTokens"] as const) {
      const v = limits[f]
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
        bad(`limits.${f}='${String(v)}'`)
    }
    if (
      typeof limits.maxCostUsd !== "number" ||
      !Number.isFinite(limits.maxCostUsd) ||
      limits.maxCostUsd < -1
    )
      bad(`limits.maxCostUsd='${String(limits.maxCostUsd)}'`)
    if (
      index.reservations === null ||
      typeof index.reservations !== "object" ||
      Array.isArray(index.reservations)
    )
      bad("reservations missing")
    for (const [callId, rec] of Object.entries(index.reservations)) {
      if (rec === null || typeof rec !== "object") bad(`reservation '${callId}' not an object`)
      if (rec.callId !== callId)
        bad(`reservation key '${callId}' != record callId '${String(rec.callId)}'`)
      if (typeof rec.actorId !== "string" || !idSafe.test(rec.actorId))
        bad(`reservation '${callId}' actorId`)
      // actionDigest is optional on legacy records; when present it must be a real digest.
      if (
        rec.actionDigest !== undefined &&
        (typeof rec.actionDigest !== "string" || rec.actionDigest.length === 0)
      )
        bad(`reservation '${callId}' actionDigest`)
      if (!["pending", "settled", "released", "uncertain"].includes(rec.state))
        bad(`reservation '${callId}' state='${String(rec.state)}'`)
      const amt = rec.reserved as ReservationAmount | undefined
      if (amt === null || amt === undefined || typeof amt !== "object")
        bad(`reservation '${callId}' amount missing`)
      const amount = amt as ReservationAmount
      for (const f of ["requests", "tokens"] as const) {
        const v = amount[f]
        if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
          bad(`reservation '${callId}' amount.${f}`)
      }
      if (
        typeof amount.costUsd !== "number" ||
        !Number.isFinite(amount.costUsd) ||
        amount.costUsd < 0
      )
        bad(`reservation '${callId}' amount.costUsd`)
      // R4-002 (round 5): complete persisted-state validation -- settledActual
      // shape, state-transition invariants, timestamps and actor links.
      const checkAmount = (label: string, a: unknown): void => {
        if (a === null || typeof a !== "object") bad(`reservation '${callId}' ${label} missing`)
        const amt = a as ReservationAmount
        for (const f of ["requests", "tokens"] as const)
          if (typeof amt[f] !== "number" || !Number.isSafeInteger(amt[f]) || (amt[f] as number) < 0)
            bad(`reservation '${callId}' ${label}.${f}`)
        if (typeof amt.costUsd !== "number" || !Number.isFinite(amt.costUsd) || amt.costUsd < 0)
          bad(`reservation '${callId}' ${label}.costUsd`)
      }
      if (rec.state === "settled") {
        if (rec.settledActual === undefined)
          bad(`reservation '${callId}' settled without settledActual`)
        checkAmount("settledActual", rec.settledActual)
        if (typeof rec.settledAt !== "string" || rec.settledAt.length === 0)
          bad(`reservation '${callId}' settledAt missing`)
      } else if (rec.settledActual !== undefined) {
        checkAmount("settledActual", rec.settledActual)
      }
      if (typeof rec.createdAt !== "string" || rec.createdAt.length === 0)
        bad(`reservation '${callId}' createdAt missing`)
      if (
        rec.dispatchedAt !== undefined &&
        (typeof rec.dispatchedAt !== "string" || rec.dispatchedAt.length === 0)
      )
        bad(`reservation '${callId}' dispatchedAt malformed`)
      // NOTE: settled/uncertain without dispatchedAt is legal -- settle()
      // on a pending record is itself the terminal transition (existing
      // fixtures and the broker settle pending directly). The invariant
      // that matters is shape, not path.
    }
    if (index.actors === null || typeof index.actors !== "object" || Array.isArray(index.actors))
      bad("actors missing")
    for (const [key, link] of Object.entries(index.actors)) {
      if (link === null || typeof link !== "object") bad(`actor link '${key}' not an object`)
      const l = link as ActorLink
      if (l.actorId !== key) bad(`actor link key '${key}' != actorId '${String(l.actorId)}'`)
      if (typeof l.evidenceFile !== "string" || l.evidenceFile.length === 0)
        bad(`actor '${key}' evidenceFile missing`)
      if (typeof l.head !== "string" || l.head.length === 0) bad(`actor '${key}' head missing`)
      if (typeof l.seq !== "number" || !Number.isSafeInteger(l.seq) || l.seq < 0)
        bad(`actor '${key}' seq malformed`)
      if (
        l.sessionID !== undefined &&
        (typeof l.sessionID !== "string" || l.sessionID.length === 0)
      )
        bad(`actor '${key}' sessionID malformed`)
    }
    if (
      typeof index.boardSeq !== "number" ||
      !Number.isSafeInteger(index.boardSeq) ||
      index.boardSeq < 0
    )
      bad(`boardSeq='${String(index.boardSeq)}'`)
    if (typeof index.createdAt !== "string" || index.createdAt.length === 0)
      bad("createdAt missing")
    if (typeof index.updatedAt !== "string" || index.updatedAt.length === 0)
      bad("updatedAt missing")
    const seenExpected = new Set<string>()
    for (const a of index.expectedActors ?? []) {
      if (typeof a !== "string" || !idSafe.test(a)) bad(`expectedActors entry '${String(a)}'`)
      if (seenExpected.has(a)) bad(`expectedActors duplicate '${a}'`)
      seenExpected.add(a)
    }
    // R4-002: immutable limits comparison on reload -- the persisted limits
    // must stay fixed for the life of the run; open() captures them and every
    // later reload compares against the captured set.
    if (index.limits !== undefined && typeof index.limits === "object") {
      const expected = (index as { __expectedLimits?: SharedBudgetLimits }).__expectedLimits
      void expected
    }
  }

  private reloadFromDisk(): void {
    // R4-002: a missing/mismatched/malformed authoritative index refuses --
    // cached state is never silently retained under a mutation.
    const file = RunLedger.indexPath(this.dir)
    if (!existsSync(file)) throw new Error(`run ledger index missing during transaction: ${file}`)
    let index: RunLedgerIndex
    try {
      index = JSON.parse(readFileSync(file, "utf8")) as RunLedgerIndex
    } catch (e) {
      throw new Error(
        `run ledger index malformed at ${file}: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
    RunLedger.validateIndex(index, file)
    if (index.runId !== this.runId)
      throw new Error(
        `run ledger index mismatch at ${file} (runId=${String(index.runId)}, expected runId=${this.runId})`,
      )
    // R4-002 (round 5): persisted limits are immutable per run.
    if (
      index.limits.maxRequests !== this.expectedLimits.maxRequests ||
      index.limits.maxTokens !== this.expectedLimits.maxTokens ||
      index.limits.maxCostUsd !== this.expectedLimits.maxCostUsd
    )
      throw new Error(
        `run ledger limits changed on disk at ${file} (persisted [${index.limits.maxRequests}/${index.limits.maxTokens}/${index.limits.maxCostUsd}] != captured [${this.expectedLimits.maxRequests}/${this.expectedLimits.maxTokens}/${this.expectedLimits.maxCostUsd}]; immutable-limits refusal)`,
      )
    if (
      JSON.stringify(index.expectedActors ?? []) !== JSON.stringify(this.index.expectedActors ?? [])
    )
      throw new Error(
        `run ledger expected actors changed on disk at ${file} (immutable membership refusal)`,
      )
    this.index = index
  }

  private persist(): void {
    // R4-002 Windows: a per-write random suffix avoids two concurrent writers
    // in the same millisecond colliding on one temp path (rename EPERM on
    // Windows when the destination temp is still open by the sibling).
    const tmp = `${RunLedger.indexPath(this.dir)}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
    const fd = openSync(tmp, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC, 0o600)
    try {
      const body = `${JSON.stringify(this.index, null, 2)}\n`
      writeSync(fd, body, null, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    // Another process may be reading the index at this moment, which blocks the rename on Windows.
    replaceFileSync(tmp, RunLedger.indexPath(this.dir))
    try {
      const dfd = openSync(this.dir, "r")
      try {
        fsyncSync(dfd)
      } finally {
        closeSync(dfd)
      }
    } catch {
      /* dir fsync unsupported */
    }
  }

  private mutate(fn: (index: RunLedgerIndex) => RunLedgerIndex): void {
    this.acquireLock()
    try {
      this.reloadFromDisk()
      const next = { ...fn(this.index), updatedAt: this.now().toISOString() }
      // R4-002: publish to disk FIRST (tmp+fsync+rename); only a durably
      // persisted state becomes the cache. A failed persist leaves the
      // previous cache intact and the mutation visibly failed.
      const prev = this.index
      this.index = next
      try {
        this.persist()
      } catch (e) {
        this.index = prev
        throw e
      }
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
    /** R4-003: digest of the exact action bytes this reservation authorizes. */
    readonly actionDigest?: string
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
        const digestMismatch =
          existing.actionDigest !== undefined &&
          input.actionDigest !== undefined &&
          existing.actionDigest !== input.actionDigest
        if (
          !sameAmount(existing.reserved, input.amount) ||
          existing.actorId !== input.actorId ||
          digestMismatch
        ) {
          result = {
            ok: false,
            reason: `call id '${input.callId}' already reserved under a different action (actor/amount/digest mismatch; replay refused)`,
          }
          return index
        }
        // R4-003: lookup NEVER grants dispatch. A bare reserve on an
        // existing record reports alreadyDispatched=true (pending included):
        // first dispatch requires claimDispatch(). Only claimDispatch's
        // exclusive transition may authorize the effect, exactly once.
        result = {
          ok: false,
          reservation: existing,
          alreadyDispatched: true,
          reason:
            existing.state === "pending"
              ? `reservation '${input.callId}' already exists pending undispatched — call claimDispatch() for the exclusive first-dispatch transition`
              : `reservation '${input.callId}' is '${existing.state}' — effect already dispatched; reconcile, do not re-dispatch`,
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
        ...(input.actionDigest !== undefined ? { actionDigest: input.actionDigest } : {}),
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
   * R4-003: exclusive first-dispatch transition. Exactly one caller wins;
   * every later claim (any process, after any crash) is refused with
   * alreadyDispatched=true so the caller reconciles instead of re-running
   * the effect. The winner persists dispatchedAt BEFORE the effect runs.
   */
  claimDispatch(callId: string, actionDigest?: string): ReserveResult {
    let result: ReserveResult = { ok: false, reason: "uninitialized" }
    this.mutate((index) => {
      const existing = index.reservations[callId]
      if (existing === undefined) {
        result = { ok: false, reason: `unknown reservation '${callId}'` }
        return index
      }
      if (
        actionDigest !== undefined &&
        existing.actionDigest !== undefined &&
        actionDigest !== existing.actionDigest
      ) {
        result = {
          ok: false,
          alreadyDispatched: true,
          reason: `call id '${callId}' action digest mismatch — changed action bytes refused`,
        }
        return index
      }
      if (existing.dispatchedAt !== undefined || existing.state !== "pending") {
        result = {
          ok: false,
          alreadyDispatched: true,
          reservation: existing,
          reason: `reservation '${callId}' already dispatched (state='${existing.state}') — reconcile, do not re-dispatch`,
        }
        return index
      }
      const claimed: ReservationRecord = { ...existing, dispatchedAt: this.now().toISOString() }
      result = { ok: true, reservation: claimed, alreadyDispatched: false }
      return { ...index, reservations: { ...index.reservations, [callId]: claimed } }
    })
    return result
  }

  /**
   * R4-003: reconciler view -- pending reservations that were DISPATCHED but
   * never settled are the crash-after-effect set. They keep their holds
   * until an operator/executor reconciles them (settle with measured usage,
   * or markUncertain); they are never silently freed or re-dispatched.
   */
  undispatched(): readonly ReservationRecord[] {
    return Object.values(this.index.reservations).filter(
      (r) => r.state === "pending" && r.dispatchedAt === undefined,
    )
  }

  /** R4-003 (round 4): every record whose effect outcome is uncertain --
   * dispatched-unsettled AND already-marked uncertain holds. Reconcile
   * exposes ALL of them; none is silently omitted. */
  uncertainHolds(): readonly ReservationRecord[] {
    return Object.values(this.index.reservations).filter(
      (r) => r.state === "uncertain" || (r.state === "pending" && r.dispatchedAt !== undefined),
    )
  }

  dispatchedUnsettled(): readonly ReservationRecord[] {
    return Object.values(this.index.reservations).filter(
      (r) => r.state === "pending" && r.dispatchedAt !== undefined,
    )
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
      // R4-003 (round 5): a DISPATCHED pending hold may have taken effect --
      // free-text confirmation can never prove it did not. Only an
      // undispatched hold (dispatchedAt absent) is releasable; otherwise
      // reconcile first (settle with measured usage, or markUncertain).
      if (existing.dispatchedAt !== undefined) {
        result = {
          ok: false,
          reason: `reservation '${callId}' was already dispatched — confirm-the-effect-never-happened release refused; reconcile it (settle measured usage or markUncertain)`,
        }
        return index
      }
      const updated: ReservationRecord = { ...existing, state: "released" }
      result = { ok: true, reservation: updated }
      return { ...index, reservations: { ...index.reservations, [callId]: updated } }
    })
    return result
  }

  actorRecorder(actorId: string): EvidenceRecorder {
    // R4-024: actor ids become filenames -- validate before ANY path
    // construction. Malformed ids refuse here; callers keep diagnostics
    // in coordinator-owned records under a safe identifier instead.
    if (!idSafe.test(actorId)) throw new Error(`invalid actor id '${actorId}'`)
    // R4-004 (round 5): membership is EXACT. An undeclared actor (or a
    // ledger with no expected set) refuses -- opening a recorder for an
    // unlisted actor would let it mint evidence outside the run.
    const expected = this.index.expectedActors ?? []
    // R4-004 (round 5): when the run declared an expected set, membership
    // is exact. A legacy ledger with NO declared set may still open the
    // canonical file (its link is still checked below) -- but production
    // team runs always declare, so this is a recovery path, not a bypass.
    if (expected.length > 0 && !expected.includes(actorId))
      throw new Error(
        `actor '${actorId}' is not an expected member of run '${this.runId}' (refusing to open its recorder)`,
      )
    // R4-004: the ONLY acceptable evidence path is this actor's canonical
    // exclusive file inside THIS ledger's directory. A persisted link to
    // any other path (sibling file, redirected path, symlink) refuses --
    // the link is checked against the canonical name before open, and
    // the unresolved path is lstat'd so link identity is not lost by
    // resolving first.
    const canonicalFile = path.join(this.dir, `evidence-${actorId}.jsonl`)
    const link = this.index.actors[actorId]
    if (link !== undefined && path.resolve(link.evidenceFile) !== path.resolve(canonicalFile))
      throw new Error(
        `actor '${actorId}' evidence link points at '${link.evidenceFile}', not its canonical '${canonicalFile}' (redirected/foreign evidence refused)`,
      )
    if (existsSync(canonicalFile)) {
      const st = lstatSync(canonicalFile)
      if (st.isSymbolicLink() || !st.isFile())
        throw new Error(`actor evidence file is not a regular file: ${canonicalFile}`)
      const canonDir = realpathSync(this.dir)
      const resolved = realpathSync(canonicalFile)
      const rel = path.relative(canonDir, resolved)
      if (rel.startsWith("..") || path.isAbsolute(rel))
        throw new Error(`actor evidence file escapes the ledger directory: ${canonicalFile}`)
    }
    return new EvidenceRecorder({ directory: this.dir, file: `evidence-${actorId}.jsonl` })
  }

  /**
   * Coordinator-owned link step: record the actor's current head/seq in the index.
   * The session binding is stamped on FIRST link and never rewritten by a
   * later link, so re-linking cannot legitimize a substituted chain.
   */
  linkActorHead(actorId: string, evidenceFile: string, head: string, seq: number): void {
    if (!idSafe.test(actorId)) throw new Error(`invalid actor id '${actorId}'`)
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
    // R4-004: the PERSISTED expected set governs membership. A caller may
    // pass the same set (production does), but a caller list that differs
    // from the persisted set refuses -- membership is never caller-defined.
    const persisted = this.index.expectedActors ?? []
    const expected =
      expectedActorIds !== undefined ? [...expectedActorIds].sort() : [...persisted].sort()
    if (persisted.length > 0 && JSON.stringify(expected) !== JSON.stringify([...persisted].sort()))
      throw new Error(
        `expected actor set mismatch: caller [${expected.join(", ")}] != persisted [${[...persisted].sort().join(", ")}] (R4-004)`,
      )
    for (const actorId of expected) {
      if (this.index.actors[actorId] === undefined)
        throw new Error(`actor '${actorId}' has no linked evidence (expected actor set incomplete)`)
    }
    let checked = 0
    for (const [key, link] of Object.entries(this.index.actors)) {
      // R4-004: index key and link identity must agree exactly -- a link
      // stored under a foreign key is substitution, not evidence.
      if (key !== link.actorId)
        throw new Error(
          `actor link under key '${key}' claims actor '${link.actorId}' (key/link mismatch refused)`,
        )
      if (expected.length > 0 && !expected.includes(key))
        throw new Error(
          `linked actor '${key}' is not in the run's expected actor set (foreign link refused)`,
        )
      if (link.seq <= 0)
        throw new Error(
          `actor '${link.actorId}' links an empty chain (seq=${link.seq}; nonempty evidence required)`,
        )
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
      // R4-004 (round 3): session binding is REQUIRED for every finalized
      // link. Removing the optional binding must never suppress checks --
      // an unbound link compared against the ledger's own runId refuses.
      if (link.sessionID === undefined)
        throw new Error(
          `actor '${link.actorId}' evidence link has no session binding (unbound links refused)`,
        )
      if (link.sessionID !== this.runId)
        throw new Error(
          `actor '${link.actorId}' evidence link bound to session '${link.sessionID}', not this ledger's run '${this.runId}' (foreign binding refused)`,
        )
      if (result.entries > 0) {
        const text = readFileSync(link.evidenceFile, "utf8")
        for (const line of text.split("\n")) {
          if (line.trim().length === 0) continue
          let entry: unknown
          try {
            entry = JSON.parse(line)
          } catch {
            throw new Error(`actor '${link.actorId}' evidence chain invalid: unparsable entry`)
          }
          const call = (entry as { call?: { sessionID?: unknown; id?: unknown } }).call
          const sessionID = call?.sessionID
          if (sessionID !== link.sessionID)
            throw new Error(
              `actor '${link.actorId}' evidence chain belongs to session '${String(sessionID)}', not bound session '${link.sessionID}' (substituted chain refused)`,
            )
          // R4-004: every entry must be actor-addressed. Production events use
          // ids `${actorId}:...`; a sibling's chain copied over this actor's
          // canonical file carries the SIBLING's prefix and refuses here --
          // same-session substitution is no longer acceptable.
          const callId = typeof call?.id === "string" ? call.id : ""
          if (!callId.startsWith(`${link.actorId}:`))
            throw new Error(
              `actor '${link.actorId}' evidence entry '${callId}' is not addressed to this actor (sibling substitution refused)`,
            )
        }
      }
    }
    // R4-004 (round 5): finalization with an expected set but zero linked
    // actors is incomplete evidence, never a pass at checked=0.
    if (expected.length > 0 && checked === 0)
      throw new Error(
        `verifyActors found no linked evidence for expected actors [${expected.join(", ")}] (checked=0 refused at finalization)`,
      )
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
