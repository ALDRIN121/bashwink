import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { MemoryRecord } from "./memory.ts"

function embeddingModule(): string {
  let current = path.dirname(fileURLToPath(import.meta.url))
  for (;;) {
    for (const relative of ["semantic/embed.mjs", "release/npm/semantic/embed.mjs"]) {
      const candidate = path.join(current, relative)
      if (existsSync(candidate)) return pathToFileURL(candidate).href
    }
    const parent = path.dirname(current)
    if (parent === current) throw new Error("Local semantic model is unavailable")
    current = parent
  }
}

export async function rankSemanticMemories(
  query: string,
  memories: readonly MemoryRecord[],
): Promise<readonly MemoryRecord[]> {
  if (!query.trim() || memories.length === 0) return []
  const modulePath = embeddingModule()
  const model = (await import(modulePath)) as {
    similarityScores(query: string, documents: readonly string[]): Promise<number[]>
  }
  const scores = await model.similarityScores(
    query,
    memories.map((memory) => `${memory.subject}: ${memory.content}`),
  )
  return memories
    .map((memory, index) => ({ memory, score: scores[index] ?? -1 }))
    .filter((item) => item.score >= 0.2)
    .sort((a, b) => b.score - a.score || a.memory.id.localeCompare(b.memory.id))
    .map((item) => item.memory)
}

type SemanticRanker = (
  query: string,
  memories: readonly MemoryRecord[],
) => Promise<readonly MemoryRecord[]>

/**
 * T20: cache semantic ranking work without changing recall results.
 *
 * - Key includes the normalized query and a digest of every eligible memory
 *   identity, timestamp and content, so a stale or changed candidate set can
 *   never reuse an older answer. Eligibility (T12) is applied by the caller
 *   before this layer runs.
 * - Bounded by total bytes and entry count with insertion-order eviction.
 * - Identical concurrent requests share one in-flight ranking call; a hit
 *   already cached is snapshotted before a miss is admitted.
 */
export function createSemanticRankerCache(
  inner: SemanticRanker = rankSemanticMemories,
  options: { readonly maxBytes?: number; readonly maxEntries?: number } = {},
): SemanticRanker {
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  const maxEntries = options.maxEntries ?? 1024
  const entries = new Map<string, { bytes: number; ids: readonly string[] }>()
  const inflight = new Map<string, Promise<readonly string[]>>()
  let totalBytes = 0

  const digestOf = (query: string, memories: readonly MemoryRecord[]): string => {
    const hash = createHash("sha256").update(query)
    for (const memory of memories) {
      // R03/C10: the embedding input is `${subject}: ${content}` — the key
      // must cover the complete input (subject included), plus scope so a
      // record re-scoped between projects can never hit another project's
      // cached ranking.
      hash.update(
        "\u0000" +
          memory.id +
          "\u0000" +
          memory.scope +
          "\u0000" +
          memory.subject +
          "\u0000" +
          memory.updatedAt +
          "\u0000" +
          memory.content,
      )
    }
    return hash.digest("hex")
  }

  const lookup = (
    key: string,
    memories: readonly MemoryRecord[],
  ): readonly MemoryRecord[] | undefined => {
    const hit = entries.get(key)
    if (hit === undefined) return undefined
    const byId = new Map(memories.map((memory) => [memory.id, memory]))
    const resolved: MemoryRecord[] = []
    for (const id of hit.ids) {
      const memory = byId.get(id)
      if (memory === undefined) return undefined
      resolved.push(memory)
    }
    return resolved
  }

  const store = (key: string, ids: readonly string[]): void => {
    const existing = entries.get(key)
    if (existing !== undefined) {
      totalBytes -= existing.bytes
      entries.delete(key)
    }
    const record = {
      bytes: Buffer.byteLength(key) + ids.reduce((sum, id) => sum + id.length * 2 + 8, 0),
      ids,
    }
    entries.set(key, record)
    totalBytes += record.bytes
    for (const [oldKey, old] of entries) {
      if (totalBytes <= maxBytes && entries.size <= maxEntries) break
      if (oldKey === key) break
      entries.delete(oldKey)
      totalBytes -= old.bytes
    }
  }

  return async (query, memories) => {
    if (!query.trim() || memories.length === 0) return inner(query, memories)
    const key = digestOf(query, memories)
    const cached = lookup(key, memories)
    if (cached !== undefined) return cached
    let pending = inflight.get(key)
    if (pending === undefined) {
      pending = Promise.resolve(inner(query, memories))
        .then((ranked) => {
          const ids = ranked.map((memory) => memory.id)
          if (ids.every((id) => memories.some((memory) => memory.id === id))) store(key, ids)
          return ids
        })
        .finally(() => {
          inflight.delete(key)
        })
      inflight.set(key, pending)
    }
    const ids = await pending
    const byId = new Map(memories.map((memory) => [memory.id, memory]))
    return ids.flatMap((id) => {
      const memory = byId.get(id)
      return memory === undefined ? [] : [memory]
    })
  }
}
