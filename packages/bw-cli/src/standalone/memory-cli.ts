/**
 * `bashwink memory …` — the review CLI for project memory (BW-023).
 *
 * The commands operate on the candidate queue and the durable store. `accept` is the only path
 * from a candidate to durable memory and it requires `--by` and `--evidence`, mirroring the review
 * gate in the library. Nothing here bypasses it.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { redact } from "./security.ts"

/**
 * BW-029 export scrubbing: the evidence redactor catches structured secrets;
 * memory content is free text, so additionally mask long key-like tokens
 * (canaries, hex/base64 blobs) that free-text notes often embed.
 */
function scrubForExport(text: string): string {
  let out = String(redact(text))
  out = out.replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[REDACTED]")
  out = out.replace(/\b(?:[0-9a-fA-F]{32,}|[A-Za-z0-9+/]{32,}={0,2})\b/g, "[REDACTED]")
  // Hyphenated key-like tokens (canaries, prefixed keys): mixed case + digits.
  out = out.replace(/\b[A-Za-z0-9]+(?:-[A-Za-z0-9]+){1,}\b/g, (token) =>
    /\d/.test(token) && /[A-Z]/.test(token) && token.length >= 12 ? "[REDACTED]" : token,
  )
  return out
}
import {
  applyDecision,
  deleteMemory,
  editCandidate,
  queuePath,
  readQueue,
  retrievableMemories,
  reviewBatch,
  updateQueue,
  type QueuedCandidate,
} from "./memory-review.ts"
import {
  memoryStorePath,
  readMemoryStore,
  resolveProjectIdentity,
  scopeMatches,
  setMemoryTrust,
  writeMemoryStore,
  type MemoryProvenance,
  type MemoryRecord,
  type MemoryStore,
  type RepoIdentity,
} from "./memory.ts"

export interface MemoryCliIo {
  readonly write: (text: string) => void
  readonly writeError: (text: string) => void
}

export interface MemoryCliDeps {
  readonly dataDir: string
  readonly cwd: string
  readonly io: MemoryCliIo
  readonly env?: NodeJS.ProcessEnv
}

function git(args: readonly string[], cwd: string): string | undefined {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) return undefined
  const value = result.stdout.trim()
  return value === "" ? undefined : value
}

function identityFor(cwd: string): RepoIdentity {
  return resolveProjectIdentity(cwd)
}

function provenanceFor(cwd: string, contentHint?: string): MemoryProvenance {
  const sourceFiles: string[] = []
  const hashes: Record<string, string> = {}
  if (contentHint !== undefined) {
    // Real provenance at acceptance (recheck2 BW-029/070): hash workspace files
    // the content actually references, so freshness checks have teeth on the
    // active path instead of accepting hash-less records forever.
    const seen = new Set<string>()
    for (const match of contentHint.matchAll(
      /[\w./-]+\.[cm]?[jt]sx?|[\w./-]+\.(?:md|json|toml|yaml|yml)\b/g,
    )) {
      const rel = match[0].replace(/^\.\//, "")
      if (seen.size >= 8 || seen.has(rel) || rel.includes("..")) continue
      const full = path.join(cwd, rel)
      try {
        const bytes = readFileSync(full)
        if (bytes.length > 256 * 1024) continue
        seen.add(rel)
        sourceFiles.push(rel)
        hashes[rel] = createHash("sha256").update(bytes).digest("hex")
      } catch {
        // Referenced path does not exist in this workspace; not provenance.
      }
    }
  }
  return {
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"], cwd) ?? null,
    commit: git(["rev-parse", "HEAD"], cwd) ?? null,
    capturedAt: new Date().toISOString(),
    sourceFiles,
    hashes,
  }
}

function loadStore(file: string): { ok: true; store: MemoryStore } | { ok: false; reason: string } {
  const parsed = readMemoryStore(file)
  if (!parsed.ok) return { ok: false, reason: parsed.reason }
  return { ok: true, store: parsed.store }
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === flag) return args[index + 1]
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
  }
  return undefined
}

function flagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === flag && args[index + 1] !== undefined) values.push(args[index + 1]!)
    if (arg.startsWith(`${flag}=`)) values.push(arg.slice(flag.length + 1))
  }
  return values
}

function positional(args: readonly string[]): string[] {
  const out: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg.startsWith("-")) {
      if (
        !arg.includes("=") &&
        args[index + 1] !== undefined &&
        !args[index + 1]!.startsWith("-")
      ) {
        index += 1
      }
      continue
    }
    out.push(arg)
  }
  return out
}

function describe(store: MemoryStore, identity: RepoIdentity): string[] {
  const lines = [
    `Memory Engine · Memory store v${store.version} · scope ${identity.key} · ${store.memories.length} record(s)`,
  ]
  const retrievable = new Set(retrievableMemories(store, identity).map((memory) => memory.id))
  for (const memory of store.memories) {
    if (!ownsRecord(memory, identity)) continue
    const state = memory.superseded
      ? "superseded"
      : memory.conflict
        ? "conflict"
        : retrievable.has(memory.id)
          ? memory.trust
          : "unreviewed"
    lines.push(`  ${memory.id}  ${memory.kind}  ${memory.subject}  [${state}]  ${memory.content}`)
  }
  return lines
}

/** Project-boundary ownership (recheck c0551da BW-023/029/071). */
function ownsRecord(memory: MemoryRecord, identity: RepoIdentity): boolean {
  return scopeMatches(memory.scope, identity)
}

function ownsCandidate(candidate: QueuedCandidate, identity: RepoIdentity): boolean {
  if (candidate.projectKey === undefined) return false // legacy/ambiguous: quarantined
  return (
    candidate.projectKey === identity.key ||
    identity.aliases.some((alias) => candidate.projectKey === `repo:${alias}`)
  )
}

export function runMemoryCommand(argv: readonly string[], deps: MemoryCliDeps): number {
  const { io, dataDir, cwd } = deps
  const storeFile = memoryStorePath(dataDir)
  const qFile = queuePath(dataDir)
  const identity = identityFor(cwd)
  const command = argv[0] ?? "list"

  const storeResult = loadStore(storeFile)
  if (!storeResult.ok) {
    io.writeError(`bashwink memory: ${storeResult.reason}\n`)
    return 2
  }
  let store = storeResult.store
  const queue = readQueue(qFile)

  switch (command) {
    case "list": {
      io.write(`${describe(store, identity).join("\n")}\n`)
      const owned = queue.candidates.filter((c) => ownsCandidate(c, identity))
      if (owned.length > 0) {
        io.write(`Candidates (${owned.length}):\n`)
        for (const candidate of owned) {
          io.write(
            `  ${candidate.id}  ${candidate.kind}  ${candidate.subject}  ${candidate.content}\n`,
          )
        }
      } else {
        io.write("Candidates (0)\n")
      }
      const quarantined = queue.candidates.length - owned.length
      if (quarantined > 0) {
        io.write(
          `(${quarantined} candidate(s) from other projects or without a stamped project are quarantined and not actionable here.)\n`,
        )
      }
      return 0
    }
    case "show": {
      const [id] = positional(argv.slice(1))
      if (id === undefined) {
        io.writeError("usage: bashwink memory show <id>\n")
        return 2
      }
      const record = store.memories.find((m) => m.id === id)
      if (record === undefined || !ownsRecord(record, identity)) {
        io.writeError(`bashwink memory: no memory '${id}' in this project\n`)
        return 2
      }
      io.write(
        `${record.id}  ${record.kind}  ${record.subject}  [trust=${record.trust}${record.superseded ? ", superseded" : ""}${record.conflict ? ", conflict" : ""}]\n` +
          `  scope: ${record.scope}\n  content: ${record.content}\n` +
          `  provenance: branch=${record.provenance.branch ?? "unknown"} commit=${record.provenance.commit ?? "unknown"} captured=${record.provenance.capturedAt}\n` +
          `  sources: ${(record.provenance.sourceFiles ?? []).join(", ") || "(none recorded)"}\n`,
      )
      return 0
    }
    case "edit": {
      const [id, content] = positional(argv.slice(1))
      if (id === undefined || content === undefined) {
        io.writeError("usage: bashwink memory edit <id> <content>\n")
        return 2
      }
      const target = queue.candidates.find((c) => c.id === id)
      if (target === undefined || !ownsCandidate(target, identity)) {
        io.writeError(`bashwink memory: no candidate '${id}' in this project\n`)
        return 2
      }
      try {
        updateQueue(qFile, (current) => {
          const fresh = current.candidates.find((c) => c.id === id)
          if (fresh === undefined || !ownsCandidate(fresh, identity)) {
            throw new Error(`no candidate '${id}' in this project`)
          }
          return editCandidate(current, id, { content }, { projectKey: identity.key })
        })
      } catch (error) {
        io.writeError(
          `bashwink memory: ${error instanceof Error ? error.message : String(error)}\n`,
        )
        return 2
      }
      io.write(`Edited candidate ${id}.\n`)
      return 0
    }
    case "reject": {
      const [id] = positional(argv.slice(1))
      if (id === undefined) {
        io.writeError("usage: bashwink memory reject <id>\n")
        return 2
      }
      const target = queue.candidates.find((c) => c.id === id)
      if (target === undefined || !ownsCandidate(target, identity)) {
        io.writeError(`bashwink memory: no candidate '${id}' in this project\n`)
        return 2
      }
      let rejected = false
      let rejectionReason: string | undefined
      try {
        updateQueue(qFile, (current) => {
          const fresh = current.candidates.find((c) => c.id === id)
          if (fresh === undefined || !ownsCandidate(fresh, identity)) {
            rejectionReason = `no candidate '${id}' in this project`
            return current
          }
          const outcome = applyDecision(
            current,
            store,
            { id, action: "reject" },
            {
              scope: identity.key,
              provenance: provenanceFor(cwd),
              approvedBy: "cli",
              evidence: [],
              projectKey: identity.key,
            },
          )
          if (outcome.reason !== undefined) {
            rejectionReason = outcome.reason
            return current
          }
          rejected = true
          return outcome.queue
        })
      } catch (error) {
        io.writeError(
          `bashwink memory: ${error instanceof Error ? error.message : String(error)}\n`,
        )
        return 2
      }
      if (!rejected) {
        io.writeError(`bashwink memory: ${rejectionReason ?? "reject failed"}\n`)
        return 2
      }
      io.write(`Rejected ${id}; it is not retrievable.\n`)
      return 0
    }
    case "delete": {
      const [id] = positional(argv.slice(1))
      if (id === undefined) {
        io.writeError("usage: bashwink memory delete <id>\n")
        return 2
      }
      const record = store.memories.find((memory) => memory.id === id)
      const candidate = queue.candidates.find((c) => c.id === id)
      const recordOwned = record !== undefined && ownsRecord(record, identity)
      const candidateOwned = candidate !== undefined && ownsCandidate(candidate, identity)
      if ((record !== undefined && !recordOwned) || (candidate !== undefined && !candidateOwned)) {
        io.writeError(`bashwink memory: '${id}' belongs to another project; refusing to delete\n`)
        return 2
      }
      const inStore = recordOwned
      const inQueue = candidateOwned
      if (!inStore && !inQueue) {
        io.writeError(`bashwink memory: no memory '${id}'\n`)
        return 2
      }
      // BW-029: deletion is total — store record AND any queued candidate copy.
      store = deleteMemory(store, id)
      writeMemoryStore(storeFile, store)
      if (inQueue) {
        updateQueue(qFile, (current) => ({
          version: current.version,
          candidates: current.candidates.filter((candidate) => candidate.id !== id),
        }))
      }
      io.write(`Deleted ${id}; it is not retrievable.\n`)
      return 0
    }
    case "export": {
      // BW-029 recheck2: export is scope-filtered by default. Exporting
      // other projects' notes requires explicit --all. All exported fields
      // (content AND subject/provenance strings) go through scrubbing.
      const outPath = flagValue(argv, "--out")
      const all = argv.includes("--all")
      const scopeFilter = all ? undefined : identity.key
      const selected = store.memories.filter(
        (memory) =>
          scopeFilter === undefined ||
          memory.scope === scopeFilter ||
          identity.aliases.some((alias) => memory.scope === `repo:${alias}`),
      )
      const scrubbed = {
        exportedAt: new Date().toISOString(),
        scope: scopeFilter ?? "all-projects",
        memories: selected.map((memory) => ({
          ...memory,
          content: scrubForExport(memory.content),
          subject: scrubForExport(memory.subject),
          provenance: {
            ...memory.provenance,
            branch:
              memory.provenance.branch !== null && memory.provenance.branch !== undefined
                ? scrubForExport(memory.provenance.branch)
                : memory.provenance.branch,
            commit: memory.provenance.commit,
            sourceFiles: (memory.provenance.sourceFiles ?? []).map((f) => scrubForExport(f)),
            // Hash KEYS are filenames too — scrub keys as well as values.
            hashes: Object.fromEntries(
              Object.entries(memory.provenance.hashes ?? {}).map(([k, v]) => [
                scrubForExport(k),
                v,
              ]),
            ),
          },
        })),
      }
      const text = `${JSON.stringify(scrubbed, null, 2)}\n`
      if (outPath !== undefined && outPath !== "") {
        writeFileSync(path.resolve(cwd, outPath), text, { encoding: "utf8", mode: 0o600 })
        io.write(
          `Exported ${scrubbed.memories.length} memories (scope ${scrubbed.scope}) to ${outPath} (scrubbed).\n`,
        )
      } else {
        io.write(text)
      }
      return 0
    }
    case "accept":
    case "accept-all": {
      const by = flagValue(argv, "--by")?.trim()
      const evidence = flagValues(argv, "--evidence")
      if (by === undefined || by === "") {
        io.writeError("bashwink memory accept requires --by <name>\n")
        return 2
      }
      if (evidence.length === 0) {
        io.writeError("bashwink memory accept requires --evidence <ref> (repeatable)\n")
        return 2
      }
      const ids =
        command === "accept"
          ? positional(argv.slice(1)).slice(0, 1)
          : queue.candidates.map((candidate) => candidate.id)
      if (ids.length === 0) {
        io.write("No candidates to accept.\n")
        return 0
      }
      // Project boundary: only this project's stamped candidates are decidable
      // here. Foreign and unstamped legacy candidates are skipped by name and
      // stay queued (quarantined, never adopted, never deleted).
      const decidable = ids.filter((id) => {
        const c = queue.candidates.find((entry) => entry.id === id)
        return c !== undefined && ownsCandidate(c, identity)
      })
      const skippedForeign = ids.filter((id) => !decidable.includes(id))
      for (const id of skippedForeign) {
        io.writeError(
          `skipped ${id}: candidate belongs to another project or has no stamped project identity\n`,
        )
      }
      if (decidable.length === 0) return skippedForeign.length > 0 ? 1 : 0
      // R3-006: provenance is computed independently per candidate from its
      // OWN sources and origin workspace — never one combined hint shared
      // across the batch (editing alpha must never drop beta).
      let currentQueue = queue
      let currentStore = store
      const acceptedAll: MemoryRecord[] = []
      const skippedAll: { id: string; reason: string }[] = []
      const removedIds = new Set<string>()
      const auditAll: import("./memory.ts").MemoryAuditEvent[] = []
      for (const id of decidable) {
        const candidate = currentQueue.candidates.find((c) => c.id === id)!
        const sourceHint = [
          candidate.content,
          ...(candidate.sources ?? [])
            .filter((s) => typeof s === "object" && s !== null && "ref" in s)
            .map((s) => String((s as { ref: unknown }).ref)),
        ].join("\n")
        const beforeIds = new Set(currentQueue.candidates.map((c) => c.id))
        const batch = reviewBatch(currentQueue, currentStore, [{ id, action: "accept" }], {
          scope: candidate.projectKey ?? identity.key,
          projectKey: identity.key,
          provenance: provenanceFor(candidate.workspace ?? cwd, sourceHint),
          approvedBy: by,
          evidence,
        })
        currentQueue = batch.queue
        for (const beforeId of beforeIds) {
          if (!batch.queue.candidates.some((c) => c.id === beforeId)) removedIds.add(beforeId)
        }
        currentStore = batch.store
        acceptedAll.push(...batch.accepted)
        skippedAll.push(...batch.skipped)
        auditAll.push(...batch.auditEvents)
      }
      store = currentStore
      writeMemoryStore(storeFile, store)
      // T13: queue removal runs under the shared cross-process lock and removes
      // only the accepted ids, so a concurrent queue writer's other changes are
      // never overwritten by this command's earlier snapshot.
      updateQueue(qFile, (latest) => ({
        version: latest.version,
        candidates: latest.candidates.filter((c) => !removedIds.has(c.id)),
      }))
      // BW-025: persist the supersession/conflict audit trail durably.
      if (auditAll.length > 0) {
        appendFileSync(
          path.join(dataDir, "memory-audit.jsonl"),
          auditAll.map((e) => JSON.stringify(e)).join("\n") + "\n",
          { encoding: "utf8" },
        )
      }
      for (const record of acceptedAll) {
        io.write(`Accepted ${record.id}  ${record.kind}  ${record.subject}\n`)
      }
      for (const skip of skippedAll) io.writeError(`skipped ${skip.id}: ${skip.reason}\n`)
      return skippedAll.length === 0 && skippedForeign.length === 0 ? 0 : 1
    }
    case "trust": {
      // Trusting a record is a separate, evidence-bearing action; it is never implied by accept.
      const [id] = positional(argv.slice(1))
      const evidence = flagValues(argv, "--evidence")
      if (id === undefined) {
        io.writeError("usage: bashwink memory trust <id> --evidence <ref> [--evidence <ref>]\n")
        return 2
      }
      try {
        const record = store.memories.find((m) => m.id === id)
        if (record === undefined || !ownsRecord(record, identity)) {
          io.writeError(`bashwink memory: no memory '${id}' in this project\n`)
          return 2
        }
        store = setMemoryTrust(store, id, "trusted", evidence)
      } catch (error) {
        io.writeError(`bashwink memory: ${(error as Error).message}\n`)
        return 2
      }
      writeMemoryStore(storeFile, store)
      io.write(`Trusted ${id}.\n`)
      return 0
    }
    default:
      io.writeError(
        `bashwink memory: unknown command '${command}' (list, show, accept, accept-all, edit, reject, delete, trust, export)\n`,
      )
      return 2
  }
}
