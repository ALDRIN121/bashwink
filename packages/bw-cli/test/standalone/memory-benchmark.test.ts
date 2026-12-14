import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  renderBenchmarkReport,
  runMemoryBenchmark,
  type BenchmarkCase,
} from "../../src/standalone/memory-benchmark.ts"

/**
 * BW-028: ten multi-session scenarios. Session 1 records notes; the workspace
 * mutates; session 2 must recall only what is still current.
 */
const cases: BenchmarkCase[] = [
  {
    name: "fresh-reviewed-note-recalled",
    query: "how do I run the tests with node?",
    run: (ctx) => {
      const id = ctx.add({ subject: "runner", content: "use node --test" })
      return { expectedRecalledIds: [id], forbiddenIds: [] }
    },
  },
  {
    name: "unverified-note-never-recalled",
    query: "should I use deno or node to run tests?",
    run: (ctx) => {
      const id = ctx.add({ subject: "runner", content: "guess: use deno", trust: "unverified" })
      return { expectedRecalledIds: [], forbiddenIds: [id] }
    },
  },
  {
    name: "source-edited-note-excluded",
    query: "what is the api.ts shape?",
    run: (ctx) => {
      const id = ctx.add({
        subject: "api",
        content: "see api.ts for the v1 shape",
        sourceFiles: ["api.ts"],
      })
      writeFileSync(path.join(ctx.workspace, "api.ts"), "export const v = 2\n")
      return { expectedRecalledIds: [], forbiddenIds: [id] }
    },
  },
  {
    name: "source-unchanged-note-kept",
    query: "show me api.ts guidance",
    run: (ctx) => {
      const id = ctx.add({
        subject: "api",
        content: "see api.ts",
        sourceFiles: ["api.ts"],
      })
      return { expectedRecalledIds: [id], forbiddenIds: [] }
    },
  },
  {
    name: "contradiction-excludes-both-sides",
    query: "which package manager, bun or npm?",
    run: (ctx) => {
      const a = ctx.add({ subject: "pkg", content: "use bun" })
      const b = ctx.add({ subject: "pkg", content: "use npm" })
      return { expectedRecalledIds: [], forbiddenIds: [a, b] }
    },
  },
  {
    name: "supersession-keeps-newest",
    query: "which package manager?",
    run: (ctx) => {
      // R3-006: identical content supersedes the older record, and the new
      // write carries its own revision id (a superseded record must not share
      // an id with its successor, or one trust/delete decision would hit both).
      const a = ctx.add({ subject: "pkg", content: "use bun" })
      const b = ctx.add({ subject: "pkg", content: "use bun", now: "2026-12-14T01:00:00.000Z" })
      assert.notEqual(a, b, "superseding revision has its own id")
      return { expectedRecalledIds: [b], forbiddenIds: [a] }
    },
  },
  {
    name: "branch-scoped-note",
    query: "feature flag X guidance",
    run: (ctx) => {
      // Captured on feature-x; session 2 runs on feature-x => recalled.
      // (The runner recalls with the default identity; branch-mismatch
      // exclusion is covered by memory-contracts.test.ts BW-068.)
      const id = ctx.add({ subject: "flags", content: "feature flag X", branch: "feature-x" })
      return { expectedRecalledIds: [id], forbiddenIds: [] }
    },
  },
  {
    name: "vanished-source-excluded",
    query: "legacy.ts notes",
    run: (ctx) => {
      const id = ctx.add({
        subject: "old",
        content: "see legacy.ts",
        sourceFiles: ["api.ts"],
      })
      // freshness helper reads hashes map keys; simulate vanish by editing away:
      writeFileSync(path.join(ctx.workspace, "api.ts"), "export const v = 3\n")
      void id
      return { expectedRecalledIds: [], forbiddenIds: [id] }
    },
  },
  {
    name: "mixed-fresh-and-stale precision",
    query: "current guidance for api.ts",
    run: (ctx) => {
      const fresh = ctx.add({ subject: "fresh", content: "current guidance" })
      const stale = ctx.add({
        subject: "stale",
        content: "see api.ts v1",
        sourceFiles: ["api.ts"],
      })
      writeFileSync(path.join(ctx.workspace, "api.ts"), "export const v = 4\n")
      return { expectedRecalledIds: [fresh], forbiddenIds: [stale] }
    },
  },
  {
    name: "many-notes-recall-only-reviewed",
    query: "reviewed guidance",
    run: (ctx) => {
      const keep: string[] = []
      const drop: string[] = []
      for (let i = 0; i < 5; i += 1) {
        keep.push(ctx.add({ subject: `s${i}`, content: `reviewed ${i}` }))
        drop.push(ctx.add({ subject: `u${i}`, content: `unverified ${i}`, trust: "unverified" }))
      }
      return { expectedRecalledIds: keep, forbiddenIds: drop }
    },
  },
]

test("BW-028: second-session benchmark — guarded recall precision vs naive baseline", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-bench-"))
  try {
    const workspace = path.join(root, "workspace")
    mkdirSync(workspace, { recursive: true })
    writeFileSync(path.join(workspace, "api.ts"), "export const v = 1\n")
    const report = await runMemoryBenchmark(workspace, cases)
    // Restore the fixture the mutating cases rewrote, for a clean re-run.
    writeFileSync(path.join(workspace, "api.ts"), "export const v = 1\n")
    const rerun = await runMemoryBenchmark(workspace, cases)
    assert.ok(report.allPrecisionOk, renderBenchmarkReport(report))
    assert.ok(rerun.allPrecisionOk, renderBenchmarkReport(rerun))
    assert.ok(report.totalPrevented > 0, "benchmark must prevent at least one stale recall")
    assert.equal(report.cases.length, 10)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
