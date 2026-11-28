import { spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import {
  memoryStorePath,
  readMemoryStore,
  resolveRepoScope,
  type MemoryRecord,
  type RepoIdentity,
} from "./memory.ts"
import { retrievableMemories } from "./memory-review.ts"
import type { ContextProvider } from "./types.ts"

/** Search a fresh, in-memory index so deleted and unapproved records cannot persist in it. */
export function searchMemories(
  records: readonly MemoryRecord[],
  identity: RepoIdentity,
  query: string,
  limit = 5,
): readonly MemoryRecord[] {
  const terms = (query.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 32)
  if (terms.length === 0 || limit <= 0) return []
  const eligible = retrievableMemories({ version: 1, memories: records }, identity)
  const database = new DatabaseSync(":memory:")
  try {
    database.exec("CREATE VIRTUAL TABLE memory USING fts5(id UNINDEXED, subject, content)")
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

/** Supply reviewed project memories to the existing untrusted-context boundary. */
export function createMemoryContextProvider(dataDir: string): ContextProvider {
  return {
    async getWorkspaceContext(workspace, prompt) {
      const remote = spawnSync("git", ["remote", "get-url", "origin"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 5000,
      })
      const identity = resolveRepoScope({
        root: workspace,
        ...(remote.status === 0 && remote.stdout.trim() ? { remote: remote.stdout.trim() } : {}),
      })
      const parsed = readMemoryStore(memoryStorePath(dataDir))
      if (!parsed.ok) return []
      return searchMemories(parsed.store.memories, identity, prompt).map((memory) => ({
        workspace,
        source: `project memory ${memory.id} (updated ${memory.updatedAt}, branch ${memory.provenance.branch ?? "unknown"})`,
        content: memory.content.slice(0, 4000),
        trustZone: "context_provider",
        untrusted: true,
      }))
    },
  }
}
