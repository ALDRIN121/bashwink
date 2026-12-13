/**
 * Second-session memory benchmark (BW-028, R3-007 rebuild).
 *
 * Ten deterministic scenarios. Session 1 records reviewed notes and PERSISTS
 * the store to disk; the workspace then mutates (source edit, contradiction,
 * supersession, expiry). Session 2 recalls through a FRESH memory context
 * provider reading the persisted store (the active ranked retrieval path:
 * keyword + semantic ranker; the benchmark passes an identity ranker as the
 * documented matched configuration for both arms).
 *
 * - precision: every expected-current note recalled; every forbidden
 *   (stale/contradicted/superseded/expired) note excluded.
 * - prevented: forbidden ids the naive flat baseline (all reviewed/trusted
 *   records, no guards) WOULD have served that guarded recall excluded.
 *
 * Matched configuration: same persisted store, same workspace, same prompt
 * (case name); the only difference is the recall guard stack. Expected
 * answers are defined per case independently of the implementation.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  addMemory,
  emptyMemoryStore,
  memoryStorePath,
  resolveProjectIdentity,
  writeMemoryStore,
  type MemoryRecord,
  type MemoryStore,
  type RepoIdentity,
} from "./memory.ts"
import { createMemoryContextProvider } from "./memory-search.ts"

export interface BenchmarkCase {
  readonly name: string
  /** Session-2 prompt, written as an independent user would ask (shares
   * vocabulary with the notes the way real recall queries do). */
  readonly query: string
  readonly run: (ctx: BenchmarkContext) => {
    readonly expectedRecalledIds: readonly string[]
    readonly forbiddenIds: readonly string[]
  }
}

export interface BenchmarkContext {
  readonly workspace: string
  readonly identity: (branch?: string) => RepoIdentity
  readonly add: (input: {
    subject: string
    content: string
    trust?: "reviewed" | "unverified"
    branch?: string | null
    sourceFiles?: readonly string[]
    now?: string
  }) => string
  readonly store: () => MemoryStore
}

export interface BenchmarkCaseResult {
  readonly name: string
  readonly recalled: readonly string[]
  readonly naiveRecalled: readonly string[]
  readonly precisionOk: boolean
  readonly preventedStale: number
}

export interface BenchmarkReport {
  readonly cases: readonly BenchmarkCaseResult[]
  readonly totalPrevented: number
  readonly allPrecisionOk: boolean
}

function hashFile(workspace: string, rel: string): string {
  return createHash("sha256")
    .update(readFileSync(path.join(workspace, rel)))
    .digest("hex")
}

export async function runMemoryBenchmark(
  workspace: string,
  cases: readonly BenchmarkCase[],
): Promise<BenchmarkReport> {
  const results: BenchmarkCaseResult[] = []
  let totalPrevented = 0
  let allOk = true
  const benchRoot = mkdtempSync(path.join(tmpdir(), "bw-bench-"))
  try {
    for (const benchCase of cases) {
      let store = emptyMemoryStore()
      let seq = 0
      const ctx: BenchmarkContext = {
        workspace,
        identity: (branch) => {
          const base = resolveProjectIdentity(workspace)
          return branch !== undefined ? { ...base, branch } : base
        },
        add: (input) => {
          seq += 1
          const now = input.now ?? `2026-12-14T00:00:${String(seq).padStart(2, "0")}.000Z`
          const hashes: Record<string, string> = {}
          const sourceFiles = input.sourceFiles ?? []
          for (const f of sourceFiles) {
            if (existsSync(path.join(workspace, f))) hashes[f] = hashFile(workspace, f)
          }
          const added = addMemory(store, {
            kind: "convention",
            scope: resolveProjectIdentity(workspace).key,
            subject: input.subject,
            content: input.content,
            provenance: {
              branch: input.branch ?? null,
              commit: null,
              capturedAt: now,
              sourceFiles: [...sourceFiles],
              hashes,
            },
            now,
          })
          store = {
            version: added.store.version,
            memories: added.store.memories.map((m) =>
              m.id === added.record.id ? { ...m, trust: input.trust ?? "reviewed" } : m,
            ),
          }
          return added.record.id
        },
        store: () => store,
      }

      const expectation = benchCase.run(ctx)
      // R3-007/BW-028 second session: PERSIST the store to disk, then recall
      // through a fresh provider instance (the active ranked retrieval path)
      // reading from disk — exactly what a new process/session would see.
      const finalStore = ctx.store()
      const caseDataDir = path.join(benchRoot, benchCase.name)
      mkdirSync(caseDataDir, { recursive: true })
      writeMemoryStore(memoryStorePath(caseDataDir), finalStore)
      const provider = createMemoryContextProvider(
        caseDataDir,
        async (_prompt, eligible) => eligible,
      )
      const chunks = await provider.getWorkspaceContext(workspace, benchCase.query)
      const guardedIds = chunks
        .map((c) => /project memory (\S+)/.exec(c.source)?.[1])
        .filter((id): id is string => id !== undefined)
      const naive = finalStore.memories.filter(
        (m) => m.trust === "reviewed" || m.trust === "trusted",
      )
      const naiveIds = naive.map((m) => m.id)
      const precisionOk =
        expectation.expectedRecalledIds.every((id) => guardedIds.includes(id)) &&
        expectation.forbiddenIds.every((id) => !guardedIds.includes(id))
      // Prevented = forbidden ids the naive baseline WOULD have served that
      // guarded recall correctly excluded.
      const prevented = expectation.forbiddenIds.filter(
        (id) => naiveIds.includes(id) && !guardedIds.includes(id),
      ).length
      totalPrevented += prevented
      if (!precisionOk) allOk = false
      results.push({
        name: benchCase.name,
        recalled: guardedIds,
        naiveRecalled: naiveIds,
        precisionOk,
        preventedStale: prevented,
      })
    }
  } finally {
    rmSync(benchRoot, { recursive: true, force: true })
  }
  return { cases: results, totalPrevented, allPrecisionOk: allOk }
}

export function renderBenchmarkReport(report: BenchmarkReport): string {
  const lines = [
    `Memory benchmark: ${report.cases.filter((c) => c.precisionOk).length}/${report.cases.length} precision-ok, ${report.totalPrevented} stale recalls prevented vs naive baseline`,
  ]
  for (const c of report.cases) {
    lines.push(
      `  [${c.precisionOk ? "ok" : "FAIL"}] ${c.name}: recalled=${c.recalled.length} naive=${c.naiveRecalled.length} prevented=${c.preventedStale}`,
    )
  }
  return lines.join("\n")
}

export type { MemoryRecord }
