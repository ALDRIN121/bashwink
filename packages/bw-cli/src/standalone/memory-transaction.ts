/**
 * R03/T13: one journaled transaction across the review queue, the accepted
 * memory store and the audit trail.
 *
 * Before this module, `memory-cli.ts` and the task retirement path wrote
 * queue/store/audit in separate steps: a crash between them could accept a
 * candidate into the store while leaving it queued, or retire a failure in
 * one file and not the other. Every multi-file mutation now runs under ONE
 * data-dir lock with a stable order (queue -> store -> audit):
 *
 *   1. acquire `memory-txn.lock`
 *   2. recover any leftover journal from a crashed writer (idempotent replay)
 *   3. read the LATEST queue + store from disk
 *   4. compute the next state (pure)
 *   5. write `memory-txn.journal.json` (intent, atomic rename) with complete
 *      next-state snapshots and the audit prefix length
 *   6. apply store (atomic rename), queue (atomic rename), audit append
 *   7. remove the journal
 *
 * Recovery replays step 6 from the journal. Re-writing full snapshots is
 * idempotent; the audit append is anchored to the byte prefix recorded in the
 * journal so a torn append is truncated and re-applied exactly once.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { acquireFileLock } from "../../../bw-evidence/src/file-lock.ts"
import {
  memoryStorePath,
  readMemoryStore,
  retireVerifiedFailures,
  writeMemoryStore,
  type MemoryAuditEvent,
  type MemoryStore,
  type RepoIdentity,
} from "./memory.ts"
import {
  queuePath,
  readQueue,
  retireQueuedVerifiedFailures,
  writeQueue,
  type MemoryQueue,
} from "./memory-review.ts"

export const MEMORY_TXN_JOURNAL_VERSION = 1

export interface MemoryTxnState {
  readonly queue: MemoryQueue
  readonly store: MemoryStore
}

export interface MemoryTxnOutcome extends MemoryTxnState {
  readonly auditEvents: readonly MemoryAuditEvent[]
  /** True when the mutation returned a state identical to the input. */
  readonly unchanged: boolean
  readonly recovered: boolean
}

interface MemoryTxnJournal {
  readonly version: number
  readonly id: string
  readonly queue: MemoryQueue
  readonly store: MemoryStore
  readonly auditEvents: readonly MemoryAuditEvent[]
  /** Byte length of memory-audit.jsonl before this transaction's append. */
  readonly auditBefore: number
}

export function memoryTxnLockPath(dataDir: string): string {
  return path.join(dataDir, "memory-txn.lock")
}

export function memoryTxnJournalPath(dataDir: string): string {
  return path.join(dataDir, "memory-txn.journal.json")
}

export function memoryAuditPath(dataDir: string): string {
  return path.join(dataDir, "memory-audit.jsonl")
}

function auditSize(file: string): number {
  if (!existsSync(file)) return 0
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

function applyJournal(dataDir: string, journal: MemoryTxnJournal): void {
  const storeFile = memoryStorePath(dataDir)
  const qFile = queuePath(dataDir)
  const auditFile = memoryAuditPath(dataDir)

  writeMemoryStore(storeFile, journal.store)
  writeQueue(qFile, journal.queue)

  if (journal.auditEvents.length > 0) {
    const current = auditSize(auditFile)
    // Idempotent replay anchor: if the file is longer than the pre-append
    // prefix, this transaction already appended (possibly torn); rewind to
    // the recorded prefix and append the exact lines once. Never truncate
    // below the prefix recorded at prepare time.
    if (current > journal.auditBefore) truncateSync(auditFile, journal.auditBefore)
    const lines = journal.auditEvents.map((event) => JSON.stringify(event)).join("\n") + "\n"
    mkdirSync(path.dirname(auditFile), { recursive: true })
    writeFileSync(auditFile, lines, { encoding: "utf8", mode: 0o600, flag: "a" })
  }
}

/** Complete a leftover journal from a crashed writer. Caller MUST hold the txn lock. */
function recoverLocked(dataDir: string): boolean {
  const file = memoryTxnJournalPath(dataDir)
  if (!existsSync(file)) return false
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    // A torn journal means the intent never completed its own atomic rename;
    // without a complete intent there is nothing safe to replay. Leave the
    // files as they are (atomic writes mean each file is whole) and clear it.
    unlinkSync(file)
    return false
  }
  const journal = raw as Partial<MemoryTxnJournal>
  if (
    journal.version !== MEMORY_TXN_JOURNAL_VERSION ||
    typeof journal.auditBefore !== "number" ||
    journal.queue === undefined ||
    journal.store === undefined ||
    !Array.isArray(journal.auditEvents)
  ) {
    unlinkSync(file)
    return false
  }
  applyJournal(dataDir, journal as MemoryTxnJournal)
  unlinkSync(file)
  return true
}

/** Public lock-held recovery entry (also called by GET-style readers). */
export function recoverMemoryTransaction(
  dataDir: string,
  options: { readonly timeoutMs?: number } = {},
): boolean {
  const lock = acquireFileLock(memoryTxnLockPath(dataDir), {
    timeoutMs: options.timeoutMs ?? 10_000,
  })
  try {
    return recoverLocked(dataDir)
  } finally {
    lock.release()
  }
}

/**
 * Run one multi-file memory mutation atomically. The callback receives the
 * LATEST queue and store read under the lock and returns the next state and
 * audit events (or `undefined` to leave everything untouched, e.g. when a
 * decision is refused as stale). Costly work (prompts, embeddings, model
 * calls) must stay OUTSIDE this function.
 */
export function runMemoryTransaction(
  dataDir: string,
  mutate: (state: MemoryTxnState) =>
    | {
        readonly queue: MemoryQueue
        readonly store: MemoryStore
        readonly auditEvents: readonly MemoryAuditEvent[]
      }
    | undefined,
  options: { readonly timeoutMs?: number } = {},
): MemoryTxnOutcome | { readonly error: string } {
  const lock = acquireFileLock(memoryTxnLockPath(dataDir), {
    timeoutMs: options.timeoutMs ?? 10_000,
  })
  try {
    const recovered = recoverLocked(dataDir)
    const queue = readQueue(queuePath(dataDir))
    const loaded = readMemoryStore(memoryStorePath(dataDir))
    if (!loaded.ok) return { error: loaded.reason }
    const current: MemoryTxnState = { queue, store: loaded.store }
    const next = mutate(current)
    if (next === undefined) {
      return { queue, store: loaded.store, auditEvents: [], unchanged: true, recovered }
    }
    const unchanged =
      JSON.stringify(next.queue) === JSON.stringify(queue) &&
      JSON.stringify(next.store) === JSON.stringify(loaded.store) &&
      next.auditEvents.length === 0
    if (unchanged) {
      return { queue, store: loaded.store, auditEvents: [], unchanged: true, recovered }
    }
    const journal: MemoryTxnJournal = {
      version: MEMORY_TXN_JOURNAL_VERSION,
      id: `${process.pid}-${Date.now()}`,
      queue: next.queue,
      store: next.store,
      auditEvents: next.auditEvents,
      auditBefore: auditSize(memoryAuditPath(dataDir)),
    }
    mkdirSync(dataDir, { recursive: true })
    const jFile = memoryTxnJournalPath(dataDir)
    const jTmp = `${jFile}.${process.pid}.tmp`
    writeFileSync(jTmp, `${JSON.stringify(journal, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
    renameSync(jTmp, jFile)
    applyJournal(dataDir, journal)
    unlinkSync(jFile)
    return {
      queue: next.queue,
      store: next.store,
      auditEvents: next.auditEvents,
      unchanged: false,
      recovered,
    }
  } finally {
    lock.release()
  }
}

/**
 * R03: retire a verified failure across BOTH the review queue and the
 * accepted store in one transaction, with the audit events written in the
 * same journal. Used by the task-loop repair path.
 */
export function retireVerifiedFailureEverywhere(
  dataDir: string,
  projectKey: string,
  identity: RepoIdentity,
  checkIdentity: string,
  now: string,
): {
  readonly retired: readonly string[]
  readonly removedCandidates: number
  readonly error?: string
} {
  let retired: string[] = []
  let removedCandidates = 0
  const outcome = runMemoryTransaction(dataDir, ({ queue, store }) => {
    const nextQueue = retireQueuedVerifiedFailures(queue, projectKey, checkIdentity)
    const nextStore = retireVerifiedFailures(store, identity, `failure:${checkIdentity}`, now)
    removedCandidates = queue.candidates.length - nextQueue.candidates.length
    retired = [...nextStore.retired]
    if (removedCandidates === 0 && nextStore.retired.length === 0) return undefined
    return { queue: nextQueue, store: nextStore.store, auditEvents: nextStore.auditEvents }
  })
  if ("error" in outcome) return { retired: [], removedCandidates: 0, error: outcome.error }
  return { retired, removedCandidates }
}
