/**
 * Second-session memory benchmark (BW-028).
 *
 * Ten deterministic multi-session scenarios run against the REAL recall path
 * (`retrievableMemories` + source-freshness filter). Each scenario: session 1
 * records reviewed notes; the workspace then mutates (source edit, branch
 * switch, contradiction, supersession); session 2 retrieval is scored:
 *
 * - precision: every recalled note must be CURRENT for the mutated workspace
 *   (stale/contradicted/superseded notes recalled = false positives)
 * - prevented stale conflicts: mutations that a naive recall-all-reviewed
 *   baseline would serve stale, correctly excluded here.
 *
 * The benchmark is the tracked fixture the CSV evidence expectation names;
 * "baseline vs Bashwink" publishing is this report's format: naive baseline
 * counts are printed alongside guarded counts.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import {
  addMemory,
  emptyMemoryStore,
  resolveRepoScope,
  type MemoryRecord,
  type MemoryStore,
  type RepoIdentity,
} from "./memory.ts"
import { retrievableMemories } from "./memory-review.ts"
import { memorySourceFresh } from "./memory-search.ts"

export interface BenchmarkCase {
  readonly name: string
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

export function runMemoryBenchmark(
  workspace: string,
  cases: readonly BenchmarkCase[],
): BenchmarkReport {
  const results: BenchmarkCaseResult[] = []
  let totalPrevented = 0
  let allOk = true

  for (const benchCase of cases) {
    let store = emptyMemoryStore()
    let seq = 0
    const ctx: BenchmarkContext = {
      workspace,
      identity: (branch) =>
        resolveRepoScope({
          root: workspace,
          ...(branch !== undefined ? { branch } : {}),
        }),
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
          scope: resolveRepoScope({ root: workspace }).key,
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
    // Second session: reopen the store through a JSON round-trip (exactly
    // what a fresh process reads from disk) before recalling.
    const finalStore: MemoryStore = JSON.parse(JSON.stringify(ctx.store())) as MemoryStore
    const identity = ctx.identity()
    const guarded = retrievableMemories(finalStore, identity).filter((m) =>
      memorySourceFresh(workspace, m),
    )
    const naive = finalStore.memories.filter((m) => m.trust === "reviewed" || m.trust === "trusted")
    const guardedIds = guarded.map((m) => m.id)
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
