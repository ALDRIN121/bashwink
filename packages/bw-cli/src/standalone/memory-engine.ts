import { createMemoryContextProvider } from "./memory-search.ts"
import type { MemoryRecord } from "./memory.ts"
import type { ContextProvider } from "./types.ts"

/** Configure a Memory Engine for a Bashwink data directory. */
export interface MemoryEngineOptions {
  readonly dataDir: string
  /** Optional semantic ranker for another local model or a test implementation. */
  readonly semanticRanker?: (
    query: string,
    memories: readonly MemoryRecord[],
  ) => Promise<readonly MemoryRecord[]>
}

/** The returned provider can be connected to any task loop accepting ContextProvider. */
export function createMemoryEngine(options: MemoryEngineOptions): ContextProvider {
  return createMemoryContextProvider(options.dataDir, options.semanticRanker)
}
