/**
 * Repo-scoped project memory: taxonomy, versioned schema, and scope resolution (BW-021).
 *
 * Scope is the hard part. A repository is identified by its *remote*, not its path, so the same
 * clone at two locations shares one scope and a repository that moves on disk keeps its memory.
 * Remotes are normalised to `host/owner/repo` so `git@github.com:o/r.git` and
 * `https://github.com/o/r` resolve to the same scope, and credentials embedded in a URL are
 * dropped before the value is ever persisted.
 *
 * The store is versioned. Migration is explicit and one-way; a store written by a newer Bashwink
 * is refused rather than silently re-interpreted, because a schema that guesses is worse than one
 * that stops.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

/** Current on-disk schema version. Bump only with a migration below. */
export const MEMORY_SCHEMA_VERSION = 1

/** Closed taxonomy. An unknown kind is a schema error, never a silent pigeonhole. */
export const MEMORY_KINDS = [
  "architecture",
  "convention",
  "decision",
  "dependency",
  "gotcha",
  "command",
  "test",
  "verified-failure",
] as const

export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** Trust is earned, never inferred. New records start unverified. */
export type MemoryTrust = "unverified" | "reviewed" | "trusted"

const TRUST_LEVELS: readonly MemoryTrust[] = ["unverified", "reviewed", "trusted"]

/**
 * Provenance recorded with every memory.
 *
 * `branch`/`commit` answer "what did this describe?", and `hashes` answer "has the source moved
 * since?" — the pair that later lets a reader flag a stale note instead of trusting it.
 */
export interface MemoryProvenance {
  readonly branch: string | null
  readonly commit: string | null
  readonly capturedAt: string
  /** Repo-relative source paths the memory was derived from. */
  readonly sourceFiles: readonly string[]
  /** Repo-relative source path -> content hash at capture time. */
  readonly hashes: Readonly<Record<string, string>>
}

export interface MemoryRecord {
  readonly id: string
  readonly kind: MemoryKind
  /** Scope key from `resolveRepoScope`. */
  readonly scope: string
  /** Short, stable key within `kind`, e.g. "test-runner". */
  readonly subject: string
  readonly content: string
  readonly provenance: MemoryProvenance
  readonly trust: MemoryTrust
  readonly createdAt: string
  readonly updatedAt: string
  /** Set when a newer memory covers the same subject with identical content. */
  readonly superseded?: boolean
  /** Set on every record that disagrees with another live record of the same scope/kind/subject. */
  readonly conflict?: boolean
  /**
   * R3-006: revision of this record within its (scope, kind, subject) group.
   * Legacy records without the field are revision 1. Conflicting and
   * superseding writes get a fresh revision and a distinct id, so a trust,
   * delete or supersession decision can never mutate two records at once.
   */
  readonly revision?: number
  /** BW-025: optional expiry; expired records leave recall. Absent = no expiry. */
  readonly expiresAt?: string
}

export interface MemoryStore {
  readonly version: number
  readonly memories: readonly MemoryRecord[]
}

export interface RepoIdentity {
  readonly key: string
  readonly remote?: string
  readonly root: string
  readonly aliases: readonly string[]
  /**
   * Current branch of the workspace at retrieval time (BW-068). When known,
   * memories recorded on a different branch are not recalled as current code
   * facts; they remain browsable via `memory list`.
   */
  readonly branch?: string | null
}

export type MemoryParseResult =
  | { readonly ok: true; readonly store: MemoryStore; readonly migratedFrom?: number }
  | { readonly ok: false; readonly reason: string }

export interface NewMemoryInput {
  readonly kind: MemoryKind
  readonly scope: string
  readonly subject: string
  readonly content: string
  readonly provenance: MemoryProvenance
  readonly now?: string
  /**
   * R3-006: expiry survives creation. Accepted as any parseable instant and
   * normalised to canonical UTC; an unparseable value is refused (never
   * stored as indefinitely valid).
   */
  readonly expiresAt?: string
}

export interface AddMemoryResult {
  readonly store: MemoryStore
  readonly record: MemoryRecord
  /** True when this write revealed a disagreement; both records are marked. */
  readonly conflict: boolean
  /** BW-025: audit events describing supersession/conflict outcomes of this write. */
  readonly auditEvents: readonly MemoryAuditEvent[]
}

export interface MemoryAuditEvent {
  /** BW-025 audit trail: what happened to which record, and when. */
  readonly at: string
  readonly kind: "superseded" | "conflict" | "added" | "deleted"
  readonly subject: string
  readonly memoryId: string
  readonly detail?: string
}

// --- scope resolution -------------------------------------------------------------------------

/**
 * Normalise a git remote to `host/owner/repo`.
 *
 * Accepts `https://`, `ssh://`, and the scp-like `git@host:owner/repo.git`. Userinfo — which is
 * where tokens live — is discarded. Returns `undefined` for anything that is not a remote, so a
 * local-only repository falls back to a path-derived key instead of inventing a fake remote.
 */
export function normalizeRemoteUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined

  let host: string
  let repoPath: string
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(trimmed)
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    host = scp[1]!
    repoPath = scp[2]!
  } else {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return undefined
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:" && parsed.protocol !== "http:") {
      return undefined
    }
    host = parsed.hostname
    repoPath = parsed.pathname
  }

  const cleanPath = repoPath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase()
  if (cleanPath === "" || !cleanPath.includes("/")) return undefined
  return `${host.toLowerCase()}/${cleanPath}`
}

function pathKey(canonicalRoot: string): string {
  const digest = createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 16)
  return `path:${digest}`
}

/**
 * Resolve the scope a workspace belongs to.
 *
 * Duplicate clones of one remote collapse to a single key; a repository that has been renamed has
 * its old remote supplied in `aliases` and still resolves to the same identity.
 */
export function resolveRepoScope(input: {
  readonly root: string
  readonly remote?: string
  readonly aliases?: readonly string[]
  readonly branch?: string | null
}): RepoIdentity {
  const remote = normalizeRemoteUrl(input.remote)
  const aliases = (input.aliases ?? [])
    .map((alias) => normalizeRemoteUrl(alias))
    .filter((alias): alias is string => alias !== undefined && alias !== remote)
  const root = path.resolve(input.root)
  const key = remote === undefined ? pathKey(root) : `repo:${remote}`
  return {
    key,
    ...(remote === undefined ? {} : { remote }),
    root,
    aliases,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
  }
}

/** True when a record belongs to the identity, including through a recorded rename. */
export function scopeMatches(recordScope: string, identity: RepoIdentity): boolean {
  if (recordScope === identity.key) return true
  return identity.aliases.some((alias) => recordScope === `repo:${alias}`)
}

/**
 * R3-005: THE canonical project identity resolver. Every producer (task-loop
 * failure queueing, provider completion extraction) and consumer (CLI review,
 * recall, benchmark) MUST resolve identity through this one function so a
 * Git-origin repository stamps and reviews under the same remote key.
 * Plain directories fall back to the path key.
 */
export function resolveProjectIdentity(workspace: string): RepoIdentity {
  const remote = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 5000,
  })
  const value = remote.status === 0 && typeof remote.stdout === "string" ? remote.stdout.trim() : ""
  return resolveRepoScope({
    root: workspace,
    ...(value !== "" ? { remote: value } : {}),
  })
}

// --- store ------------------------------------------------------------------------------------

export function emptyMemoryStore(): MemoryStore {
  return { version: MEMORY_SCHEMA_VERSION, memories: [] }
}

export function memoryStorePath(dataDir: string): string {
  return path.join(dataDir, "memory.json")
}

function stableId(scope: string, kind: string, subject: string): string {
  return createHash("sha256")
    .update(`${scope}\u0000${kind}\u0000${subject}`)
    .digest("hex")
    .slice(0, 20)
}

function isKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value)
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : []
}

interface LegacyMemory {
  readonly kind?: unknown
  readonly subject?: unknown
  readonly key?: unknown
  readonly content?: unknown
  readonly text?: unknown
  readonly scope?: unknown
  readonly createdAt?: unknown
}

/**
 * v0 -> v1. v0 was an unversioned array of `{ kind, subject|key, text|content }` with no scope
 * stamp; those entries are adopted into one scope supplied by the caller.
 */
function migrateV0(
  entries: readonly LegacyMemory[],
  scope: string,
  now: string,
): { memories: MemoryRecord[]; rejected: string[] } {
  const memories: MemoryRecord[] = []
  const rejected: string[] = []
  for (const [index, entry] of entries.entries()) {
    const kind = entry.kind
    const subject = asString(entry.subject) || asString(entry.key)
    const content = asString(entry.content) || asString(entry.text)
    if (!isKind(kind) || subject === "" || content === "") {
      rejected.push(`entry ${index}: missing or invalid kind/subject/content`)
      continue
    }
    const createdAt = asString(entry.createdAt, now)
    memories.push({
      id: stableId(scope, kind, subject),
      kind,
      scope,
      subject,
      content,
      provenance: {
        branch: null,
        commit: null,
        capturedAt: createdAt,
        sourceFiles: [],
        hashes: {},
      },
      trust: "unverified",
      createdAt,
      updatedAt: createdAt,
    })
  }
  return { memories, rejected }
}

/**
 * Parse and validate a store file, migrating older versions.
 *
 * Fails closed: a future version, a malformed record, or an unreadable shape returns `ok: false`
 * with a reason. Callers must not write a store they could not read.
 */
export function parseMemoryStore(
  raw: unknown,
  options: { readonly scope?: string; readonly now?: string } = {},
): MemoryParseResult {
  const now = options.now ?? new Date().toISOString()

  if (Array.isArray(raw)) {
    const migrated = migrateV0(raw as LegacyMemory[], options.scope ?? "repo:unknown", now)
    if (migrated.rejected.length > 0) {
      return { ok: false, reason: `v0 memory rejected: ${migrated.rejected.join("; ")}` }
    }
    return {
      ok: true,
      store: { version: MEMORY_SCHEMA_VERSION, memories: migrated.memories },
      migratedFrom: 0,
    }
  }

  if (typeof raw !== "object" || raw === null) {
    return { ok: false, reason: "memory store is not an object or legacy array" }
  }

  const candidate = raw as { version?: unknown; memories?: unknown }
  const version = typeof candidate.version === "number" ? candidate.version : undefined
  if (version === undefined) {
    return { ok: false, reason: "memory store has no version" }
  }
  if (version > MEMORY_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `memory store version ${version} is newer than supported ${MEMORY_SCHEMA_VERSION}`,
    }
  }
  if (!Array.isArray(candidate.memories)) {
    return { ok: false, reason: "memory store has no memories array" }
  }

  const memories: MemoryRecord[] = []
  for (const [index, item] of candidate.memories.entries()) {
    if (typeof item !== "object" || item === null) {
      return { ok: false, reason: `memory ${index} is not an object` }
    }
    const record = item as Record<string, unknown>
    const kind = record["kind"]
    if (!isKind(kind)) {
      return { ok: false, reason: `memory ${index} has unknown kind '${String(kind)}'` }
    }
    const scope = asString(record["scope"])
    const subject = asString(record["subject"])
    const content = asString(record["content"])
    if (scope === "" || subject === "" || content === "") {
      return { ok: false, reason: `memory ${index} is missing scope, subject or content` }
    }
    const trust = asString(record["trust"], "unverified") as MemoryTrust
    if (!TRUST_LEVELS.includes(trust)) {
      return { ok: false, reason: `memory ${index} has unknown trust '${trust}'` }
    }
    const provenance = (record["provenance"] ?? {}) as Record<string, unknown>
    const hashes: Record<string, string> = {}
    for (const [file, hash] of Object.entries(
      (provenance["hashes"] ?? {}) as Record<string, unknown>,
    )) {
      if (typeof hash === "string") hashes[file] = hash
    }
    const createdAt = asString(record["createdAt"], now)
    memories.push({
      id: asString(record["id"]) || stableId(scope, kind, subject),
      kind,
      scope,
      subject,
      content,
      provenance: {
        branch: typeof provenance["branch"] === "string" ? provenance["branch"] : null,
        commit: typeof provenance["commit"] === "string" ? provenance["commit"] : null,
        capturedAt: asString(provenance["capturedAt"], createdAt),
        sourceFiles: asStringArray(provenance["sourceFiles"]),
        hashes,
      },
      trust,
      createdAt,
      updatedAt: asString(record["updatedAt"], createdAt),
      ...(record["superseded"] === true ? { superseded: true } : {}),
      ...(record["conflict"] === true ? { conflict: true } : {}),
      // R3-006: revision identity survives persistence. Legacy records are
      // revision 1; a malformed value is normalized to 1 rather than dropped.
      ...(typeof record["revision"] === "number" &&
      Number.isInteger(record["revision"]) &&
      record["revision"] > 0
        ? { revision: record["revision"] }
        : {}),
      // R3-006 (round-1): expiry must survive persistence AND compare
      // canonically. Valid expiries normalize to canonical UTC ISO; a
      // malformed expiry can never become indefinitely valid — it is
      // normalized to already-expired.
      ...(record["expiresAt"] !== undefined
        ? {
            expiresAt:
              typeof record["expiresAt"] === "string" &&
              !Number.isNaN(Date.parse(record["expiresAt"]))
                ? new Date(record["expiresAt"]).toISOString()
                : "1970-01-01T00:00:00.000Z",
          }
        : {}),
    })
  }

  return { ok: true, store: { version: MEMORY_SCHEMA_VERSION, memories } }
}

export function readMemoryStore(
  file: string,
  options: { readonly scope?: string; readonly now?: string } = {},
): MemoryParseResult {
  if (!existsSync(file)) return { ok: true, store: emptyMemoryStore() }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    return { ok: false, reason: `memory store is not valid JSON: ${(error as Error).message}` }
  }
  return parseMemoryStore(raw, options)
}

/** Atomic replace so a crash mid-write cannot leave a half-parsed store. */
export function writeMemoryStore(file: string, store: MemoryStore): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, file)
  chmodSync(file, 0o600)
}

// --- records ----------------------------------------------------------------------------------

function liveFor(store: MemoryStore, scope: string, kind: MemoryKind, subject: string) {
  return store.memories.filter(
    (memory) =>
      memory.scope === scope &&
      memory.kind === kind &&
      memory.subject === subject &&
      memory.superseded !== true,
  )
}

/**
 * Add a memory, flagging disagreement instead of overwriting it.
 *
 * Two live records for the same subject with identical content means the newer one supersedes the
 * older. Different content is a conflict: both stay, both are marked, and a reviewer decides.
 */
export function addMemory(store: MemoryStore, input: NewMemoryInput): AddMemoryResult {
  if (!isKind(input.kind)) throw new Error(`unknown memory kind '${String(input.kind)}'`)
  if (input.scope.trim() === "") throw new Error("memory scope is required")
  if (input.subject.trim() === "") throw new Error("memory subject is required")
  if (input.content.trim() === "") throw new Error("memory content is required")

  const now = input.now ?? new Date().toISOString()
  const existing = liveFor(store, input.scope, input.kind, input.subject)
  const conflicts = existing.filter((memory) => memory.content.trim() !== input.content.trim())
  const supersedable = existing.filter((memory) => memory.content.trim() === input.content.trim())
  // R3-006: a write that leaves a prior record in the store gets its own
  // revision identity. Reusing the subject's base id for both records made a
  // trust/delete decision mutate two records at once (independently
  // reproduced), so revision > 1 appends a stable suffix to the id.
  const revision =
    Math.max(
      0,
      ...store.memories
        .filter(
          (memory) =>
            memory.scope === input.scope &&
            memory.kind === input.kind &&
            memory.subject === input.subject,
        )
        .map((memory) => memory.revision ?? 1),
    ) + 1
  const baseId = stableId(input.scope, input.kind, input.subject)
  const record: MemoryRecord = {
    id: revision === 1 ? baseId : `${baseId}-r${revision}`,
    kind: input.kind,
    scope: input.scope,
    subject: input.subject,
    content: input.content,
    provenance: input.provenance,
    trust: "unverified",
    createdAt: now,
    updatedAt: now,
    ...(revision === 1 ? {} : { revision }),
    ...(conflicts.length > 0 ? { conflict: true } : {}),
    ...(input.expiresAt !== undefined
      ? {
          expiresAt: Number.isNaN(Date.parse(input.expiresAt))
            ? "1970-01-01T00:00:00.000Z"
            : new Date(input.expiresAt).toISOString(),
        }
      : {}),
  }

  const memories = store.memories.map((memory) =>
    supersedable.some((candidate) => candidate.id === memory.id)
      ? { ...memory, superseded: true, updatedAt: now }
      : conflicts.some((candidate) => candidate.id === memory.id)
        ? { ...memory, conflict: true, updatedAt: now }
        : memory,
  )

  // BW-025: record supersession/conflict decisions in an audit trail so a
  // reviewer can see why an entry stopped (or failed) to be preferred.
  const auditEvents: MemoryAuditEvent[] = [
    { at: now, kind: "added", subject: input.subject, memoryId: record.id },
    ...supersedable.map((candidate) => ({
      at: now,
      kind: "superseded" as const,
      subject: input.subject,
      memoryId: candidate.id,
      detail: `superseded by ${record.id} (identical content)`,
    })),
    ...conflicts.map((candidate) => ({
      at: now,
      kind: "conflict" as const,
      subject: input.subject,
      memoryId: candidate.id,
      detail: `contradicted by ${record.id} (different content); neither side is preferred`,
    })),
  ]

  return {
    store: { version: store.version, memories: [...memories, record] },
    record,
    conflict: conflicts.length > 0,
    auditEvents,
  }
}

/**
 * BW-071: promote an observed failure into retrievable memory ONLY when it is
 * verified — a sealed failing check on the run's final tree. Assistant guesses
 * about failures (unverified trust, no failing evidence) can never promote:
 * the gate requires an evidence reference and a failing-check digest, and the
 * resulting record enters the candidate flow as `unverified` trust like every
 * other memory; review still decides retrievability.
 */
export function verifiedFailureMemory(input: {
  readonly scope: string
  readonly subject: string
  readonly content: string
  readonly checkDigest: string
  readonly evidenceRef: string
  readonly provenance: MemoryProvenance
  readonly now?: string
}): NewMemoryInput {
  if (!/^[a-f0-9]{64}$/.test(input.checkDigest)) {
    throw new Error("verified-failure memory requires a 64-hex failing-check digest")
  }
  if (input.evidenceRef.trim() === "") {
    throw new Error("verified-failure memory requires an evidence reference")
  }
  return {
    kind: "verified-failure",
    scope: input.scope,
    subject: input.subject,
    content: `${input.content} [evidence: ${input.evidenceRef}, check: ${input.checkDigest.slice(0, 12)}]`,
    provenance: input.provenance,
    ...(input.now !== undefined ? { now: input.now } : {}),
  }
}

export function findConflicts(store: MemoryStore, identity: RepoIdentity): readonly MemoryRecord[] {
  return store.memories.filter(
    (memory) => memory.conflict === true && scopeMatches(memory.scope, identity),
  )
}

/**
 * T14: a verified passing check repairs the advice recorded by earlier failures
 * of the same check. Retire live verified-failure memories for that subject in
 * the same project by marking them superseded; other subjects and other
 * projects are untouched. Returns the retired ids for audit/notification.
 */
export function retireVerifiedFailures(
  store: MemoryStore,
  identity: RepoIdentity,
  subject: string,
  now: string,
): {
  readonly store: MemoryStore
  readonly retired: readonly string[]
  readonly auditEvents: readonly MemoryAuditEvent[]
} {
  const retired: string[] = []
  const auditEvents: MemoryAuditEvent[] = []
  const memories = store.memories.map((memory) => {
    if (
      memory.kind !== "verified-failure" ||
      memory.superseded === true ||
      memory.subject !== subject ||
      !scopeMatches(memory.scope, identity)
    ) {
      return memory
    }
    retired.push(memory.id)
    auditEvents.push({
      at: now,
      kind: "superseded",
      subject: memory.subject,
      memoryId: memory.id,
      detail: "retired by verified repair",
    })
    return { ...memory, superseded: true, updatedAt: now }
  })
  if (retired.length === 0) return { store, retired, auditEvents }
  return { store: { version: store.version, memories }, retired, auditEvents }
}

export function memoriesForScope(
  store: MemoryStore,
  identity: RepoIdentity,
): readonly MemoryRecord[] {
  return store.memories.filter((memory) => scopeMatches(memory.scope, identity))
}

/**
 * Trust can only rise with evidence. `trusted` without any recorded evidence is refused rather
 * than silently downgraded, so a caller that forgets the proof cannot mint a trusted memory.
 */
export function setMemoryTrust(
  store: MemoryStore,
  id: string,
  trust: MemoryTrust,
  evidence: readonly string[] = [],
): MemoryStore {
  if (trust === "trusted" && evidence.length === 0) {
    throw new Error("trusted memory requires evidence")
  }
  return {
    version: store.version,
    memories: store.memories.map((memory) =>
      memory.id === id ? { ...memory, trust, updatedAt: new Date().toISOString() } : memory,
    ),
  }
}
