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
import { rankSemanticMemories } from "./memory-semantic.ts"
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

/** Supply reviewed project memories to the existing untrusted-context boundary. */
export function createMemoryContextProvider(
  dataDir: string,
  semanticRanker: typeof rankSemanticMemories = rankSemanticMemories,
): ContextProvider {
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
      const eligible = retrievableMemories(parsed.store, identity)
      const keyword = searchMemories(parsed.store.memories, identity, prompt)
      let semantic: readonly MemoryRecord[] = []
      try {
        semantic = await semanticRanker(prompt, eligible)
      } catch {
        // Keep keyword recall available if local inference cannot start.
      }
      const combined: MemoryRecord[] = []
      for (let index = 0; index < Math.max(keyword.length, semantic.length); index += 1) {
        for (const memory of [keyword[index], semantic[index]]) {
          if (memory && !combined.some((entry) => entry.id === memory.id)) combined.push(memory)
        }
        if (combined.length >= 5) break
      }
      return combined.slice(0, 5).map((memory) => ({
        workspace,
        source: `Memory Engine · project memory ${memory.id} (updated ${memory.updatedAt}, branch ${memory.provenance.branch ?? "unknown"})`,
        content: memory.content.slice(0, 4000),
        trustZone: "context_provider",
        untrusted: true,
      }))
    },
  }
}
