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
