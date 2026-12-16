import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import {
  memoryStorePath,
  readMemoryStore,
  resolveProjectIdentity,
  resolveRepoScope,
  type MemoryRecord,
  type RepoIdentity,
} from "./memory.ts"
import { retrievableMemories, enqueue, queuePath, updateQueue } from "./memory-review.ts"
import { extractMemoryCandidates } from "./memory-candidates.ts"
import { detectGitBranch } from "./session.ts"
import { createSemanticRankerCache, rankSemanticMemories } from "./memory-semantic.ts"
import type { ContextProvider } from "./types.ts"

/** Search a fresh, in-memory index so deleted and unapproved records cannot persist in it. */
export function searchMemories(
  records: readonly MemoryRecord[],
  identity: RepoIdentity,
  query: string,
  limit = 5,
  eligibleSubset?: readonly MemoryRecord[],
): readonly MemoryRecord[] {
  const terms = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 32)
  if (terms.length === 0 || limit <= 0) return []
  const eligible = retrievableMemories(
    { version: 1, memories: eligibleSubset ?? records },
    identity,
  )
  const database = new DatabaseSync(":memory:")
  try {
    try {
      database.exec("CREATE VIRTUAL TABLE memory USING fts5(id UNINDEXED, subject, content)")
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("no such module: fts5")) throw error
      const wanted = new Set(terms.map((term) => term.toLocaleLowerCase("en")))
      return eligible
        .map((entry) => {
          const words = new Set(
            (`${entry.subject} ${entry.content}`.match(/[\p{L}\p{N}_]+/gu) ?? []).map((word) =>
              word.toLocaleLowerCase("en"),
            ),
          )
          const score = [...wanted].filter((word) => words.has(word)).length
          return { entry, score }
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
        .slice(0, Math.min(Math.floor(limit), 20))
        .map((item) => item.entry)
    }
    const insert = database.prepare("INSERT INTO memory (id, subject, content) VALUES (?, ?, ?)")
    for (const entry of eligible) insert.run(entry.id, entry.subject, entry.content)
    const match = terms.map((term) => `"${term}"`).join(" OR ")
    const rows = database
      .prepare("SELECT id FROM memory WHERE memory MATCH ? ORDER BY bm25(memory), id LIMIT ?")
      .all(match, Math.min(Math.floor(limit), 20))
    const byId = new Map(eligible.map((entry) => [entry.id, entry]))
    return rows.flatMap((row) => {
      const entry = byId.get(String(row.id))
      return entry === undefined ? [] : [entry]
    })
  } finally {
    database.close()
  }
}

/**
 * Audit BW-025/070: a memory is fresh only while every provenance source file it
 * recorded still hashes to the recorded value. Moved or vanished sources make the
 * note stale — it is excluded from recall rather than served as current truth.
 * Notes with no recorded source hashes cannot be freshness-checked and are kept
 * (their lack of provenance is unchanged behavior, not silently upgraded).
 */
export function memorySourceFresh(workspace: string, memory: MemoryRecord): boolean {
  const hashes = memory.provenance.hashes ?? {}
  const files = Object.keys(hashes)
  if (files.length === 0) return true
  for (const rel of files) {
    const absolute = path.resolve(workspace, rel)
    const relative = path.relative(path.resolve(workspace), absolute)
    if (relative.startsWith("..") || path.isAbsolute(relative)) return false
    let digest: string
    try {
      digest = createHash("sha256").update(readFileSync(absolute)).digest("hex")
    } catch {
      return false
    }
    if (digest !== hashes[rel]) return false
  }
  return true
}

/** Supply reviewed project memories to the existing untrusted-context boundary. */
export function createMemoryContextProvider(
  dataDir: string,
  semanticRanker: typeof rankSemanticMemories = rankSemanticMemories,
): ContextProvider {
  // T20: one cache per provider instance, keyed by query + eligible signatures.
  const rankedSemantic = createSemanticRankerCache(semanticRanker)
  return {
    async getWorkspaceContext(workspace, prompt) {
      const remote = spawnSync("git", ["remote", "get-url", "origin"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 5000,
      })
      const branch = detectGitBranch(workspace)
      const identity = resolveRepoScope({
        root: workspace,
        ...(remote.status === 0 && remote.stdout.trim() ? { remote: remote.stdout.trim() } : {}),
        ...(branch !== undefined ? { branch } : {}),
      })
      const parsed = readMemoryStore(memoryStorePath(dataDir))
      if (!parsed.ok) return []
      const eligible = retrievableMemories(parsed.store, identity).filter((memory) =>
        memorySourceFresh(workspace, memory),
      )
      const keyword = searchMemories(parsed.store.memories, identity, prompt, 5, eligible).filter(
        (memory) => memorySourceFresh(workspace, memory),
      )
      let semantic: readonly MemoryRecord[] = []
      try {
        semantic = await rankedSemantic(prompt, eligible)
      } catch {
        // Keep keyword recall available if local inference cannot start.
      }
      // R03/C09: ranking is async — the store may have changed underneath it
      // (withdrawal, edit, expiry). Re-read and intersect by id+revision:
      // a note deleted or changed during ranking is suppressed, and the
      // latest eligible revision wins. Keyword results get the same gate.
      const reparsed = readMemoryStore(memoryStorePath(dataDir))
      if (reparsed.ok) {
        const currentEligible = retrievableMemories(reparsed.store, identity).filter((memory) =>
          memorySourceFresh(workspace, memory),
        )
        const currentById = new Map(currentEligible.map((m) => [m.id, m]))
        semantic = semantic.flatMap((memory) => {
          const current = currentById.get(memory.id)
          return current === undefined || current.updatedAt !== memory.updatedAt ? [] : [current]
        })
      } else {
        semantic = []
      }
      // R03/C09: keyword recall was computed against the pre-rank snapshot
      // too — gate BOTH sources against the re-read store below.
      const combined: MemoryRecord[] = []
      for (let index = 0; index < Math.max(keyword.length, semantic.length); index += 1) {
        for (const memory of [keyword[index], semantic[index]]) {
          if (
            memory &&
            memorySourceFresh(workspace, memory) &&
            !combined.some((entry) => entry.id === memory.id)
          ) {
            combined.push(memory)
          }
        }
        if (combined.length >= 5) break
      }
      // Final gate: intersect with the store as it stands NOW (after the
      // async ranker returned). Deleted/revoked/changed ids are suppressed
      // and replaced by their latest eligible revision.
      const finalParsed = readMemoryStore(memoryStorePath(dataDir))
      const finalCombined: MemoryRecord[] = []
      if (finalParsed.ok) {
        const nowEligible = retrievableMemories(finalParsed.store, identity).filter((memory) =>
          memorySourceFresh(workspace, memory),
        )
        const nowById = new Map(nowEligible.map((m) => [m.id, m]))
        for (const memory of combined) {
          const current = nowById.get(memory.id)
          if (current !== undefined && current.updatedAt === memory.updatedAt) {
            finalCombined.push(current)
          }
        }
      }
      return finalCombined.slice(0, 5).map((memory) => ({
        workspace,
        source: `Memory Engine · project memory ${memory.id} (updated ${memory.updatedAt}, branch ${memory.provenance.branch ?? "unknown"})`,
        content: memory.content.slice(0, 4000),
        trustZone: "context_provider",
        untrusted: true,
      }))
    },
    // BW-022 production wiring: completed runs feed successful-work extraction.
    // Candidates land in the review queue stamped with the run's project
    // identity — never directly in the store, never cross-project.
    async recordCompletion(record) {
      try {
        const tools = (record.commands ?? []).map((c, i) => ({
          callId: `cmd-${i}`,
          name: "run_command",
          target: c.command,
          ok: c.exitCode === 0,
          output: "",
          ...(c.exitCode !== null && c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
        }))
        // R3-007/BW-022: successful-work extraction needs the completed
        // run's verified commands as evidence — a completed run whose every
        // command exited 0 yields one review-only procedure candidate.
        // Failures stay on the distinct verified-failure queue path.
        const completedCommands =
          record.outcome === "completed" &&
          (record.commands ?? []).length > 0 &&
          (record.commands ?? []).every((c) => c.exitCode === 0)
            ? (record.commands ?? []).map((c) => c.command)
            : undefined
        const candidates = extractMemoryCandidates({
          tools,
          ...(completedCommands !== undefined ? { completedCommands } : {}),
        })
        if (candidates.length === 0) return
        const qFile = queuePath(dataDir)
        const identity = resolveProjectIdentity(record.workspace)
        updateQueue(qFile, (queue) =>
          enqueue(queue, candidates, new Date().toISOString(), {
            projectKey: identity.key,
            workspace: record.workspace,
          }),
        )
      } catch {
        // Extraction is best-effort; it must never disturb a completed run.
      }
    },
  }
}
