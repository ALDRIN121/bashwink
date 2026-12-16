import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"

const ROOT = path.resolve(import.meta.dirname, "../../../..")
const SCRIPT = path.join(ROOT, "scripts/standalone/evaluate.mjs")

// R11/C12: scorer unit checks run the real evaluate.mjs module in-process
// via a data-URL import (no type declarations exist for the .mjs script).
async function loadScorer() {
  const { pathToFileURL } = await import("node:url")
  return (await import(pathToFileURL(SCRIPT).href)) as {
    pilotTasks: () => Array<{ id: string; fixtureCommit: string }>
    scoreRuns: (
      tasks: unknown[],
      runs: unknown[],
      manifest?: { models: string[]; trials: number; agents: string[] },
    ) => {
      agents?: Record<string, Record<string, unknown>>
      paired?: { perTask: Array<{ bashwink: number; baseline: number; delta: number }> }
      declaredModels?: string[]
      models?: Record<
        string,
        {
          agents: Record<string, Record<string, unknown>>
          paired: { perTask: Array<{ bashwink: number; baseline: number; delta: number }> }
        }
      >
    }
    validateRuns: (
      tasks: unknown[],
      runs: unknown[],
      manifest?: { models: string[]; trials: number; agents: string[] },
    ) => string[]
    bootstrapPairedDeltaCI: (
      perTask: unknown[],
      options?: Record<string, unknown>,
    ) => { mean: number; low: number; high: number; tasks: number } | null
  }
}

function pairedRuns(task: { id: string; fixtureCommit: string }) {
  const runs: Array<Record<string, unknown>> = []
  for (const agent of ["bashwink", "baseline"]) {
    for (let trial = 1; trial <= 3; trial += 1) {
      runs.push({
        taskId: task.id,
        fixtureCommit: task.fixtureCommit,
        agent,
        model: "mock-model",
        trial,
        solved: true,
        attempted: true,
        eligible: true,
        tokens: 10,
        wallTimeMs: 1,
      })
    }
  }
  return runs
}

test("R11/C12: an extra unpaired model is rejected, never pooled into a >100% rate", async () => {
  const { pilotTasks, scoreRuns, validateRuns } = await loadScorer()
  const task = pilotTasks()[0]!
  const runs = pairedRuns(task)
  assert.equal(scoreRuns([task], runs).paired!.perTask[0]!.bashwink, 1)
  const extra = [...runs, { ...runs[0], model: "second-model" }]
  assert.throws(() => scoreRuns([task], extra), /unexpected model|unpaired|invalid/i)
  assert.ok(validateRuns([task], extra).some((e: string) => /model/i.test(e)))
})

test("R11: missing and duplicate trials are rejected", async () => {
  const { pilotTasks, validateRuns } = await loadScorer()
  const task = pilotTasks()[0]!
  const runs = pairedRuns(task)
  assert.ok(validateRuns([task], runs.slice(1)).length > 0)
  assert.ok(validateRuns([task], [...runs, runs[0]]).some((e: string) => /duplicate/i.test(e)))
})

test("R11: failure-inclusive token efficiency counts every attempt", async () => {
  const { pilotTasks, scoreRuns } = await loadScorer()
  const task = pilotTasks()[0]!
  const runs = pairedRuns(task).map((r, i) => (i === 0 ? { ...r, solved: false } : r))
  const report = scoreRuns([task], runs)
  const bw = report.agents!["bashwink"]!
  // 3 attempts x 10 tokens over 2 accepted fixes = 15 (failures included).
  assert.equal(bw["tokensPerAcceptedFix"], 15)
  assert.equal(bw["solvedTokensPerAcceptedFix"], 10)
  for (const key of ["solvedOverEligible", "solvedOverAttempted"]) {
    const rate = bw[key] as number
    assert.ok(rate !== null && rate >= 0 && rate <= 1, `${key}=${String(rate)}`)
  }
})

test("R11: zero denominators report null, never NaN", async () => {
  const { pilotTasks, scoreRuns } = await loadScorer()
  const task = pilotTasks()[0]!
  const runs = pairedRuns(task).map((r) => ({
    ...r,
    solved: false,
    eligible: false,
    attempted: false,
  }))
  const report = scoreRuns([task], runs)
  assert.equal(report.agents!["bashwink"]!["solvedOverEligible"], null)
  assert.equal(report.agents!["bashwink"]!["tokensPerAcceptedFix"], null)
  assert.equal(report.paired!.perTask[0]!.bashwink, 0)
})

test("R11: paired delta confidence interval is deterministic for a recorded seed and brackets the mean", async () => {
  const { pilotTasks, scoreRuns, bootstrapPairedDeltaCI } = await loadScorer()
  const task = pilotTasks()[0]!
  const runs = pairedRuns(task)
  const report = scoreRuns([task], runs)
  const perTask = report.paired!.perTask
  const a = bootstrapPairedDeltaCI(perTask, { seed: 7, resamples: 200 })
  const b = bootstrapPairedDeltaCI(perTask, { seed: 7, resamples: 200 })
  assert.deepEqual(a, b)
  assert.ok(a !== null)
  if (a !== null) {
    assert.ok(a.low <= a.mean + 1e-12 && a.mean <= a.high + 1e-12)
    assert.equal(a.tasks, 1)
  }
  // Two-task corpus: resampling holds trials per task together.
  const second = pilotTasks()[1]
  if (second !== undefined) {
    const two = scoreRuns([task, second], [...runs, ...pairedRuns(second)])
    const ci = bootstrapPairedDeltaCI(two.paired!.perTask, { seed: 7, resamples: 100 })
    assert.equal(ci?.tasks, 2)
  }
})

function twoModelRuns(task: { id: string; fixtureCommit: string }) {
  const runs: Array<Record<string, unknown>> = []
  for (const model of ["model-a", "model-b"]) {
    for (const agent of ["bashwink", "baseline"]) {
      for (let trial = 1; trial <= 3; trial += 1) {
        // model-a: bashwink always solves, baseline never; model-b: both never.
        const solved = model === "model-a" && agent === "bashwink"
        runs.push({
          taskId: task.id,
          fixtureCommit: task.fixtureCommit,
          agent,
          model,
          trial,
          solved,
          attempted: true,
          eligible: true,
          tokens: 10,
          wallTimeMs: 1,
          costUsd: undefined,
        })
      }
    }
  }
  return runs
}

test("R11 acceptance: a two-model corpus is scored in per-model strata, never pooled", async () => {
  const { pilotTasks, scoreRuns, validateRuns } = await loadScorer()
  const task = pilotTasks()[0]!
  const manifest = { models: ["model-a", "model-b"], trials: 3, agents: ["bashwink", "baseline"] }
  const runs = twoModelRuns(task)
  assert.deepEqual(validateRuns([task], runs, manifest), [])
  const report = scoreRuns([task], runs, manifest)
  // No pooled all-model rate exists: denominators are per declared model.
  assert.equal(report.agents, undefined)
  assert.deepEqual(report.declaredModels, ["model-a", "model-b"])
  const a = report.models!["model-a"]!
  const b = report.models!["model-b"]!
  assert.equal(a.agents["bashwink"]!["solvedOverEligible"], 1)
  assert.equal(a.agents["baseline"]!["solvedOverEligible"], 0)
  assert.equal(b.agents["bashwink"]!["solvedOverEligible"], 0)
  assert.equal(a.agents["bashwink"]!["runs"], 3)
  assert.equal(a.paired.perTask[0]!.delta, 1)
  assert.equal(b.paired.perTask[0]!.delta, 0)
  // Unknown monetary cost stays "unavailable" per stratum (never 0).
  assert.equal(a.agents["bashwink"]!["costUsd"], "unavailable")
  // Under the default mock manifest the same rows are rejected (undeclared model).
  assert.ok(validateRuns([task], runs).some((e: string) => /unexpected model/.test(e)))
  // A declared model missing any paired trial is named, not silently dropped.
  const missing = runs.filter(
    (r) => !(r.model === "model-b" && r.agent === "baseline" && r.trial === 2),
  )
  assert.ok(
    validateRuns([task], missing, manifest).some((e: string) =>
      /missing paired trial:.*baseline\|model-b\|2/.test(e),
    ),
  )
})

test("R11 acceptance: unknown cost stays unavailable and is distinct from zero", async () => {
  const { pilotTasks, scoreRuns } = await loadScorer()
  const task = pilotTasks()[0]!
  const runs = pairedRuns(task)
  const unknown = scoreRuns([task], runs)
  assert.equal(unknown.agents!["bashwink"]!["costUsd"], "unavailable")
  const zeroPriced = runs.map((r) => ({ ...r, costUsd: 0 }))
  const zero = scoreRuns([task], zeroPriced)
  assert.equal(zero.agents!["bashwink"]!["costUsd"], 0)
})
