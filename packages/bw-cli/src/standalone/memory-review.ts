/**
 * Memory review queue (BW-023).
 *
 * Extracted candidates wait here until a person accepts, edits or rejects them. Nothing in this
 * module bypasses the review gate: `accept` goes through `commitCandidate`, and `reject` drops the
 * candidate without ever touching the store, so a rejected item cannot be retrieved afterwards.
 */

import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { acquireFileLock } from "../../../bw-evidence/src/file-lock.ts"
import { commitCandidate, type MemoryCandidate } from "./memory-candidates.ts"
import {
  scopeMatches,
  type MemoryProvenance,
  type MemoryRecord,
  type MemoryStore,
  type RepoIdentity,
} from "./memory.ts"

export const MEMORY_QUEUE_VERSION = 1

export interface QueuedCandidate extends MemoryCandidate {
  readonly id: string
  readonly queuedAt: string
  /**
   * Project identity stamped at creation (recheck c0551da BW-023/029/071).
   * Absent = legacy/ambiguous: quarantined from ordinary review and recall.
   */
  readonly projectKey?: string
  /** Canonical workspace path at creation, for audit display. */
  readonly workspace?: string
}

export interface MemoryQueue {
  readonly version: number
  readonly candidates: readonly QueuedCandidate[]
}

/** R03: content revision of a queued candidate. An approval bound to this
 * revision is refused if the candidate changed between review and apply. */
export function candidateRevision(candidate: QueuedCandidate): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        kind: candidate.kind,
        subject: candidate.subject,
        content: candidate.content,
        expiresAt: candidate.expiresAt ?? null,
        projectKey: candidate.projectKey ?? null,
      }),
    )
    .digest("hex")
    .slice(0, 16)
}

export type ReviewDecision =
  | { readonly id: string; readonly action: "accept"; readonly expectedRevision?: string }
  | { readonly id: string; readonly action: "reject"; readonly expectedRevision?: string }
  | {
      readonly id: string
      readonly action: "edit"
      readonly content?: string
      readonly subject?: string
      readonly expectedRevision?: string
    }

export interface ReviewContext {
  readonly scope: string
  readonly provenance: MemoryProvenance
  readonly approvedBy: string
  readonly evidence: readonly string[]
  readonly now?: string
  /**
   * R3-005 (round-1): project key the reviewer is acting for — MANDATORY.
   * An omitted context must never silently disable ownership checks:
   * candidates stamped with a different project (or unstamped legacy
   * candidates) are skipped, never adopted, for every action including
   * reject — batch review cannot reassign foreign failures.
   */
  readonly projectKey: string
}

export interface BatchResult {
  readonly queue: MemoryQueue
  readonly store: MemoryStore
  readonly accepted: readonly MemoryRecord[]
  readonly rejected: readonly string[]
  readonly skipped: readonly { readonly id: string; readonly reason: string }[]
  /** BW-025: supersession/conflict audit events from every committed record. */
  readonly auditEvents: readonly import("./memory.ts").MemoryAuditEvent[]
}

function candidateId(candidate: MemoryCandidate, projectKey?: string): string {
  // R3-005: deduplication is scoped by project — identical suggestions in two
  // projects are independent candidates, not duplicates.
  return createHash("sha256")
    .update(
      `${projectKey ?? ""}\u0000${candidate.kind}\u0000${candidate.subject}\u0000${candidate.content}`,
    )
    .digest("hex")
    .slice(0, 16)
}

export function emptyQueue(): MemoryQueue {
  return { version: MEMORY_QUEUE_VERSION, candidates: [] }
}

export function queuePath(dataDir: string): string {
  return path.join(dataDir, "memory-candidates.json")
}

export function readQueue(file: string): MemoryQueue {
  if (!existsSync(file)) return emptyQueue()
  const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; candidates?: unknown }
  if (raw.version !== MEMORY_QUEUE_VERSION || !Array.isArray(raw.candidates)) {
    throw new Error(`memory candidate queue is not version ${MEMORY_QUEUE_VERSION}`)
  }
  return { version: MEMORY_QUEUE_VERSION, candidates: raw.candidates as QueuedCandidate[] }
}

export function writeQueue(file: string, queue: MemoryQueue): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(queue, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, file)
  chmodSync(file, 0o600)
}

/**
 * T13: reread-mutate-replace the review queue under the shared cross-process
 * lock (the same audited primitive as the ledger and board locks). Only the
 * short read/mutate/write section runs while holding the lock — callers must
 * keep user prompts, model calls and embedding work outside it. Lock timeout
 * surfaces instead of silently writing over another writer's snapshot.
 */
export function updateQueue(
  file: string,
  mutate: (queue: MemoryQueue) => MemoryQueue,
  options: { readonly timeoutMs?: number } = {},
): MemoryQueue {
  const lock = acquireFileLock(`${file}.lock`, { timeoutMs: options.timeoutMs ?? 10_000 })
  try {
    const next = mutate(readQueue(file))
    writeQueue(file, next)
    return next
  } finally {
    lock.release()
  }
}

/**
 * T14: stable identity for a verified failure observation. The same failing
 * check digest observed again by a later run is the same piece of advice, so it
 * maps to one candidate id (scoped by project identity) instead of re-queueing
 * a new note for every run.
 */
export function verifiedFailureCandidateId(
  projectKey: string,
  subject: string,
  checkDigest: string,
): string {
  return `vf-${createHash("sha256")
    .update(`${projectKey}\u0000${subject}\u0000${checkDigest}`)
    .digest("hex")
    .slice(0, 16)}`
}

/**
 * R03/C08: the ONE stable identity of a check, shared by failure enqueue and
 * repair retirement. Built from project, criterion/scope, runner invocation
 * (exact argv), declared test files and executed case identities — never
 * from the run-local ordinal (`cmd-1`) that repeats every run. The failing
 * output digest is provenance, not identity: a repair changes output bytes
 * but must still match the same check.
 */
export interface StableCheckIdentityInput {
  readonly projectKey: string
  readonly criterionId?: string | undefined
  readonly command?: string | undefined
  readonly argv?: readonly string[] | undefined
  readonly testFiles?: readonly string[] | undefined
  readonly caseIds?: readonly string[] | undefined
  readonly failingCaseIds?: readonly string[] | undefined
}

export function stableCheckIdentity(input: StableCheckIdentityInput): string {
  const argv =
    input.argv !== undefined && input.argv.length > 0
      ? [...input.argv]
      : input.command !== undefined
        ? [input.command]
        : []
  const files = [...(input.testFiles ?? [])].sort()
  const cases = [...new Set([...(input.caseIds ?? []), ...(input.failingCaseIds ?? [])])].sort()
  return `chk-${createHash("sha256")
    .update(
      JSON.stringify({
        p: input.projectKey,
        c: input.criterionId ?? "",
        a: argv,
        f: files,
        k: cases,
      }),
    )
    .digest("hex")
    .slice(0, 24)}`
}

/** R03: subject carried by new verified-failure candidates (`failure:<chk-id>`). */
export function verifiedFailureSubjectForIdentity(identity: string): string {
  return `failure:${identity}`
}

/**
 * R03/C08: retire queued verified-failure candidates only for an exact
 * stable-check match. Legacy candidates (subject `failure-cmd-N`, no stable
 * identity in sources) are left untouched until reviewed — an unrelated
 * pass can never sweep them.
 */
export function retireQueuedVerifiedFailures(
  queue: MemoryQueue,
  projectKey: string,
  identity: string,
): MemoryQueue {
  const subject = verifiedFailureSubjectForIdentity(identity)
  const candidates = queue.candidates.filter(
    (c) => !(c.kind === "verified-failure" && c.projectKey === projectKey && c.subject === subject),
  )
  if (candidates.length === queue.candidates.length) return queue
  return { version: queue.version, candidates }
}

/** T14: upsert a verified-failure observation by stable id; newest evidence wins. */
export function recordVerifiedFailure(
  queue: MemoryQueue,
  observation: QueuedCandidate,
): MemoryQueue {
  return {
    version: queue.version,
    candidates: [...queue.candidates.filter((c) => c.id !== observation.id), observation],
  }
}

/** Add extracted candidates. An identical candidate already queued is not duplicated. */
export function enqueue(
  queue: MemoryQueue,
  candidates: readonly MemoryCandidate[],
  now: string,
  origin?: { readonly projectKey: string; readonly workspace: string },
): MemoryQueue {
  const seen = new Set(queue.candidates.map((candidate) => candidate.id))
  const added: QueuedCandidate[] = []
  for (const candidate of candidates) {
    const id = candidateId(candidate, origin?.projectKey)
    if (seen.has(id)) continue
    seen.add(id)
    added.push({
      ...candidate,
      id,
      queuedAt: now,
      ...(origin !== undefined
        ? { projectKey: origin.projectKey, workspace: origin.workspace }
        : {}),
    })
  }
  return { version: queue.version, candidates: [...queue.candidates, ...added] }
}

export function editCandidate(
  queue: MemoryQueue,
  id: string,
  update: { readonly content?: string; readonly subject?: string },
  ownership?: { readonly projectKey: string },
): MemoryQueue {
  const target = queue.candidates.find((candidate) => candidate.id === id)
  // R3-005: an edit mutates a project-owned record, so it passes the same
  // ownership boundary as accept/reject. A caller that supplies no project
  // identity is refused once the guard is requested; an absent stamp is
  // quarantined exactly as in the review core.
  if (ownership !== undefined) {
    const project = ownership.projectKey?.trim() ?? ""
    if (project === "" || target?.projectKey === undefined || target.projectKey !== project) {
      throw new Error(`candidate '${id}' is not owned by this project`)
    }
  }
  return {
    version: queue.version,
    candidates: queue.candidates.map((candidate) =>
      candidate.id === id
        ? {
            ...candidate,
            ...(update.content === undefined ? {} : { content: update.content }),
            ...(update.subject === undefined ? {} : { subject: update.subject }),
          }
        : candidate,
    ),
  }
}

/** Applying one decision. Acceptance needs the review context; rejection never touches the store. */
export function applyDecision(
  queue: MemoryQueue,
  store: MemoryStore,
  decision: ReviewDecision,
  context: ReviewContext,
): {
  queue: MemoryQueue
  store: MemoryStore
  record?: MemoryRecord
  reason?: string
  auditEvents?: readonly import("./memory.ts").MemoryAuditEvent[]
} {
  const candidate = queue.candidates.find((entry) => entry.id === decision.id)
  if (candidate === undefined) {
    return { queue, store, reason: `no candidate '${decision.id}' in the review queue` }
  }
  // R03: reject stale approvals — an approval/edit/reject bound to a candidate
  // revision that no longer matches the queued content is refused, never
  // silently applied to different content.
  if (
    decision.expectedRevision !== undefined &&
    decision.expectedRevision !== candidateRevision(candidate)
  ) {
    return {
      queue,
      store,
      reason: `candidate '${decision.id}' changed since it was reviewed (stale approval)`,
    }
  }
  // Project boundary (defense in depth at the review core): a candidate whose
  // stamped project differs from the review context — or with no stamp at
  // all — can never be decided here, including rejection (R3-005).
  // R3-005 (round-2): the check is RUNTIME, not just type-level. A context
  // with an absent/blank projectKey and an unstamped candidate both being
  // `undefined` must never compare equal and silently authorize a decision.
  const reviewProject = typeof context.projectKey === "string" ? context.projectKey.trim() : ""
  if (reviewProject === "") {
    return {
      queue,
      store,
      reason:
        "review context has no project identity; refusing to decide a project-owned candidate",
    }
  }
  if (candidate.projectKey === undefined || candidate.projectKey.trim() === "") {
    return {
      queue,
      store,
      reason: `candidate '${decision.id}' has no stamped project identity (quarantined)`,
    }
  }
  if (candidate.projectKey !== reviewProject) {
    return {
      queue,
      store,
      reason: `candidate '${decision.id}' belongs to another project (or has no stamped project identity)`,
    }
  }
  if (decision.action === "reject") {
    return {
      queue: {
        version: queue.version,
        candidates: queue.candidates.filter((e) => e.id !== decision.id),
      },
      store,
    }
  }

  const edited =
    decision.action === "edit"
      ? editCandidate(queue, decision.id, {
          ...(decision.content === undefined ? {} : { content: decision.content }),
          ...(decision.subject === undefined ? {} : { subject: decision.subject }),
        })
      : queue
  const effective = edited.candidates.find((entry) => entry.id === decision.id)!
  if (effective.content.trim() === "" || effective.subject.trim() === "") {
    return {
      queue: edited,
      store,
      reason: `candidate '${decision.id}' would be empty after editing`,
    }
  }

  let committed: ReturnType<typeof commitCandidate>
  try {
    committed = commitCandidate(store, effective, {
      // R3-005 (round-2): the destination scope is the CANDIDATE'S origin
      // project, never a caller-supplied scope. An inconsistent
      // projectKey/scope pair previously stored project A's candidate under
      // project B; the review context can now only act for its own project.
      scope: candidate.projectKey,
      provenance: context.provenance,
      approvedBy: context.approvedBy,
      evidence: context.evidence,
      ...(context.now === undefined ? {} : { now: context.now }),
      ...(effective.expiresAt === undefined ? {} : { expiresAt: effective.expiresAt }),
    })
  } catch (error) {
    // A review decision that cannot satisfy the commit gate is reported, not thrown: batch review
    // must be able to continue past one bad item.
    return { queue: edited, store, reason: error instanceof Error ? error.message : String(error) }
  }
  return {
    queue: {
      version: edited.version,
      candidates: edited.candidates.filter((e) => e.id !== decision.id),
    },
    store: committed.store,
    record: committed.record,
    auditEvents: committed.auditEvents,
  }
}

/** Batch review: apply every decision, reporting rather than throwing on the ones that cannot land. */
export function reviewBatch(
  queue: MemoryQueue,
  store: MemoryStore,
  decisions: readonly ReviewDecision[],
  context: ReviewContext,
): BatchResult {
  let currentQueue = queue
  let currentStore = store
  const accepted: MemoryRecord[] = []
  const rejected: string[] = []
  const skipped: { id: string; reason: string }[] = []
  const auditEvents: import("./memory.ts").MemoryAuditEvent[] = []

  for (const decision of decisions) {
    const outcome = applyDecision(currentQueue, currentStore, decision, context)
    currentQueue = outcome.queue
    currentStore = outcome.store
    if (outcome.auditEvents !== undefined) auditEvents.push(...outcome.auditEvents)
    if (outcome.record !== undefined) accepted.push(outcome.record)
    else if (decision.action === "reject" && outcome.reason === undefined)
      rejected.push(decision.id)
    else if (outcome.reason !== undefined) skipped.push({ id: decision.id, reason: outcome.reason })
  }

  return { queue: currentQueue, store: currentStore, accepted, rejected, skipped, auditEvents }
}

/** Remove a durable memory. It stops being retrievable immediately. */
export function deleteMemory(store: MemoryStore, id: string): MemoryStore {
  return { version: store.version, memories: store.memories.filter((memory) => memory.id !== id) }
}

/** R3-006: canonical UTC numeric expiry check. Unparseable expiries are expired. */
export function expiryInFuture(expiresAt: string): boolean {
  const t = Date.parse(expiresAt)
  return !Number.isNaN(t) && t > Date.now()
}

/**
 * What retrieval is allowed to see: reviewed or trusted records for this scope. Unverified
 * (never reviewed) records, superseded copies, and contradicted records (BW-025: both
 * sides of a live conflict) never enter a prompt. When the workspace branch is known
 * (BW-068), records captured on a different branch are not recalled as current facts.
 */
export function retrievableMemories(
  store: MemoryStore,
  identity: RepoIdentity,
): readonly MemoryRecord[] {
  return store.memories.filter(
    (memory) =>
      // BW-025 expiry on the active JSON recall path: expired records never
      // enter recall (enforced here, not assumed from the SQLite prototype).
      // R3-006 (round-1): numeric canonical-UTC expiry compare — string
      // comparison breaks on non-Z offsets. Unparseable = expired.
      (memory.expiresAt === undefined || expiryInFuture(memory.expiresAt)) &&
      scopeMatches(memory.scope, identity) &&
      memory.superseded !== true &&
      memory.conflict !== true &&
      (memory.trust === "reviewed" || memory.trust === "trusted") &&
      branchAllowsRecall(memory, identity.branch),
  )
}

function branchAllowsRecall(
  memory: MemoryRecord,
  currentBranch: string | null | undefined,
): boolean {
  if (currentBranch === undefined || currentBranch === null) return true
  const captured = memory.provenance.branch
  if (captured === null || captured === undefined) return true
  return captured === currentBranch
}
