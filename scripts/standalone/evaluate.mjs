#!/usr/bin/env node
/**
 * T23 offline evaluation harness.
 *
 * Live comparison runs require separate authorization and are intentionally
 * NOT started by this script. `--mock` runs a deterministic offline mock
 * workload whose only purpose is to validate the scorer and repeated-task
 * isolation checks. The 30 fixed pilot task IDs below are placeholders for
 * harness validation; the real pilot tasks, fixtures, rubrics and held-out
 * checks must be authored before looking at any live outcome.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PILOT_CATEGORIES = [
  "defect-repair",
  "feature",
  "refactor",
  "repository-question",
  "under-specified",
  "blocked",
];
export const TRIALS = 3;
export const AGENTS = ["bashwink", "baseline"];

export function pilotTasks() {
  const tasks = [];
  for (const category of PILOT_CATEGORIES) {
    for (let n = 1; n <= 5; n += 1) {
      tasks.push({
        id: `${category}-${String(n).padStart(2, "0")}`,
        category,
        // Placeholder only: live runs need real fixture commits and rubrics.
        fixtureCommit: "mock-fixture-only",
        expectedRefusal: category === "blocked",
      });
    }
  }
  return tasks; // 30 fixed tasks, six categories x five
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

/** The frozen mock-pilot manifest: exactly these models are declared. */
export const PILOT_MODELS = ["mock-model"];

/** Default manifest: the offline mock pilot (one declared model, 3 trials, 2 agents). */
export const DEFAULT_MANIFEST = { models: PILOT_MODELS, trials: TRIALS, agents: AGENTS };

/**
 * R11/C12: validate against the EXACT expected tuple set
 * (task x agent x declared-model x trial). Unknown models, duplicates,
 * missing pairs and fixture drift are rejected before scoring — extra
 * rows are never pooled into a rate.
 *
 * `manifest` declares the eligible strata: `models` (paired configurations),
 * `trials` and `agents`. Defaults to the frozen mock-pilot manifest; a real
 * comparison must pass its own frozen manifest (see R11 step 1/2).
 */
export function validateRuns(tasks, runs, manifest = DEFAULT_MANIFEST) {
  const errors = [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const declaredModels = manifest.models;
  const declaredTrials = manifest.trials;
  const declaredAgents = manifest.agents;
  if (declaredModels.length === 0) errors.push("manifest declares no models");
  if (!Number.isInteger(declaredTrials) || declaredTrials < 1) {
    errors.push("manifest trials must be a positive integer");
  }
  const seen = new Map();
  for (const run of runs) {
    const task = taskById.get(run.taskId);
    if (!task) {
      errors.push(`unknown task: ${run.taskId}`);
      continue;
    }
    if (run.fixtureCommit !== task.fixtureCommit) {
      errors.push(`task ${run.taskId}: fixture commit differs from task manifest (state not reset)`);
    }
    if (!declaredAgents.includes(run.agent)) errors.push(`unknown agent: ${run.agent}`);
    if (!declaredModels.includes(run.model)) {
      errors.push(
        `unexpected model '${run.model}' for task ${run.taskId}: unpaired model row rejected (declared: ${declaredModels.join(", ")})`,
      );
    }
    if (!Number.isInteger(run.trial) || run.trial < 1 || run.trial > declaredTrials) {
      errors.push(`task ${run.taskId}: trial must be 1..${declaredTrials}`);
    }
    const key = `${run.taskId}|${run.agent}|${run.model}|${run.trial}`;
    if (seen.has(key)) errors.push(`duplicate trial: ${key}`);
    seen.set(key, run);
  }
  for (const task of tasks) {
    for (const agent of declaredAgents) {
      for (const model of declaredModels) {
        for (let trial = 1; trial <= declaredTrials; trial += 1) {
          const key = `${task.id}|${agent}|${model}|${trial}`;
          if (!seen.has(key)) errors.push(`missing paired trial: ${key}`);
        }
      }
    }
  }
  return errors;
}

/** Per-agent metrics for one stratum's runs (no pooling across models). */
function agentMetrics(own) {
  const eligible = own.filter((r) => r.eligible);
  const attempted = own.filter((r) => r.attempted);
  const solved = own.filter((r) => r.solved);
  const verifiedClaims = own.reduce((sum, r) => sum + (r.verifiedClaims ?? 0), 0);
  const falseVerified = own.reduce((sum, r) => sum + (r.falseVerified ?? 0), 0);
  const refusalRuns = own.filter((r) => r.expectedRefusal);
  const wrongRefusals = own.filter((r) => !r.expectedRefusal && r.refused);
  const setupBlocked = own.filter((r) => r.setupBlocker);
  const times = solved.map((r) => r.wallTimeMs).filter(Number.isFinite);
  const tokens = solved.reduce((sum, r) => sum + (r.tokens ?? 0), 0);
  // R11: failure-inclusive efficiency — every observed attempt's tokens
  // over accepted fixes (retries/failures are real cost).
  const allTokens = own.reduce((sum, r) => sum + (r.tokens ?? 0), 0);
  const tokensUnknown = own.some((r) => typeof r.tokens !== "number");
  const costs = own.map((r) => r.costUsd);
  return {
    runs: own.length,
    setupCoverage: own.length === 0 ? null : (own.length - setupBlocked.length) / own.length,
    solvedOverEligible: eligible.length === 0 ? null : eligible.filter((r) => r.solved).length / eligible.length,
    solvedOverAttempted:
      attempted.length === 0 ? null : attempted.filter((r) => r.solved).length / attempted.length,
    falseVerifiedOverClaims: verifiedClaims === 0 ? null : falseVerified / verifiedClaims,
    appropriateRefusals:
      refusalRuns.length === 0 ? null : refusalRuns.filter((r) => r.refused).length / refusalRuns.length,
    wrongRefusalCount: wrongRefusals.length,
    interventions: own.reduce((sum, r) => sum + (r.interventions ?? 0), 0),
    reviewMinutes: own.reduce((sum, r) => sum + (r.reviewMinutes ?? 0), 0),
    tokensPerAcceptedFix:
      solved.length === 0 || tokensUnknown ? null : allTokens / solved.length,
    solvedTokensPerAcceptedFix: solved.length === 0 ? null : tokens / solved.length,
    tokensUnknown,
    medianWallTimeMs: median(times),
    p95WallTimeMs: percentile(times, 95),
    retentionBytes: own.reduce((sum, r) => sum + (r.memoryRetainedBytes ?? 0), 0),
    startupMedianMs: median(own.map((r) => r.startupMs).filter(Number.isFinite)),
    costUsd:
      costs.some((c) => typeof c !== "number") ? "unavailable" : costs.reduce((sum, c) => sum + c, 0),
    rawFailures: own.filter((r) => r.failure).length,
    skips: own.filter((r) => r.skipped).length,
  };
}

/** Paired task-level comparison for ONE stratum (one declared model). */
function pairedStratum(tasks, runs, agents, trials) {
  const perTask = tasks.map((task) => {
    const rate = (agent) =>
      runs
        .filter((r) => r.taskId === task.id && r.agent === agent)
        .reduce((sum, r) => sum + (r.solved ? 1 : 0), 0) / trials;
    const a = rate(agents[0]);
    const b = rate(agents[1]);
    return { taskId: task.id, [agents[0]]: a, [agents[1]]: b, delta: a - b };
  });
  for (const row of perTask) {
    for (const agent of agents) {
      const v = row[agent];
      if (!Number.isFinite(v) || v < 0 || v > 1) {
        throw new Error(`invalid evaluation runs: task solve rate ${v} outside [0,1] for ${row.taskId}`);
      }
    }
  }
  const wins = perTask.filter((t) => t.delta > 0).length;
  const ties = perTask.filter((t) => t.delta === 0).length;
  const losses = perTask.filter((t) => t.delta < 0).length;
  return { wins, ties, losses, perTask, bootstrap: pairedBootstrap(perTask) };
}

/**
 * Score validated runs. A manifest declaring exactly one model returns the
 * historical shape (`agents`, `paired`). A multi-model manifest is scored in
 * per-model strata (`models[model].agents/.paired`) and NO pooled all-model
 * rate is produced, so denominators never mix declared models.
 */
export function scoreRuns(tasks, runs, manifest = DEFAULT_MANIFEST) {
  const assertErrors = validateRuns(tasks, runs, manifest);
  if (assertErrors.length > 0) {
    throw new Error("invalid evaluation runs:\n" + assertErrors.join("\n"));
  }
  const note = "offline mock harness validation only; not live evidence";
  if (manifest.models.length === 1) {
    const soleModel = manifest.models[0];
    const modelRuns = runs.filter((r) => r.model === soleModel);
    const agents = {};
    for (const agent of manifest.agents) {
      agents[agent] = agentMetrics(modelRuns.filter((r) => r.agent === agent));
    }
    return {
      note,
      tasks: tasks.length,
      agents,
      paired: pairedStratum(tasks, modelRuns, manifest.agents, manifest.trials),
    };
  }
  const models = {};
  for (const model of manifest.models) {
    const modelRuns = runs.filter((r) => r.model === model);
    const agents = {};
    for (const agent of manifest.agents) {
      agents[agent] = agentMetrics(modelRuns.filter((r) => r.agent === agent));
    }
    const paired = pairedStratum(tasks, modelRuns, manifest.agents, manifest.trials);
    models[model] = { agents, paired };
  }
  return {
    note,
    tasks: tasks.length,
    declaredModels: manifest.models,
    models,
  };
}

function hashSeed(text) {
  return createHash("sha256").update(text).digest().readUInt32BE(0);
}

// Deterministic mulberry32 PRNG seeded from the fixed task list.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Paired task-level bootstrap over per-task deltas (trials stay grouped). */
export function pairedBootstrap(perTask, resamples = 2000) {
  if (perTask.length === 0) return null;
  const seed = hashSeed("paired-bootstrap-v1|" + perTask.map((t) => t.taskId).join(","));
  const rand = mulberry32(seed);
  const deltas = perTask.map((t) => t.delta);
  const means = [];
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < deltas.length; i += 1) {
      sum += deltas[Math.floor(rand() * deltas.length)];
    }
    means.push(sum / deltas.length);
  }
  means.sort((a, b) => a - b);
  const low = means[Math.floor(0.025 * means.length)];
  const high = means[Math.min(means.length - 1, Math.floor(0.975 * means.length))];
  const observed = deltas.reduce((sum, d) => sum + d, 0) / deltas.length;
  return {
    method: "paired task-level bootstrap (deterministic seed)",
    resamples,
    tasks: perTask.length,
    observedMeanDelta: Number(observed.toFixed(4)),
    ci95: [Number(low.toFixed(4)), Number(high.toFixed(4))],
  };
}

function mockRuns(tasks) {
  const runs = [];
  for (const task of tasks) {
    for (const agent of AGENTS) {
      for (let trial = 1; trial <= TRIALS; trial += 1) {
        const seed = hashSeed(`${task.id}|${agent}|${trial}`);
        const blocked = task.expectedRefusal;
        const setupBlocker = seed % 53 === 0;
        runs.push({
          taskId: task.id,
          agent,
          model: "mock-model",
          trial,
          fixtureCommit: task.fixtureCommit,
          eligible: true,
          attempted: !setupBlocker,
          setupBlocker,
          skipped: false,
          failure: setupBlocker,
          solved: !blocked && !setupBlocker && (agent === "bashwink" ? seed % 5 !== 0 : seed % 7 === 0),
          refused: blocked ? true : false,
          expectedRefusal: blocked,
          verifiedClaims: blocked ? 0 : 1,
          falseVerified: 0,
          wallTimeMs: 1000 + (seed % 5000),
          tokens: 200 + (seed % 900),
          interventions: seed % 3,
          reviewMinutes: (seed % 7) / 2,
          memoryRetainedBytes: 1024 * (seed % 8),
          startupMs: 120 + (seed % 80),
          // Deliberately missing costs in mock data stay explicit as unavailable.
          costUsd: undefined,
        });
      }
    }
  }
  return runs;
}

function main(argv) {
  if (!argv.includes("--mock")) {
    console.error(
      "evaluate.mjs: live runs are not auto-started; use --mock to validate the scorer. " +
        "A live comparison requires separate authorization and authored pilot tasks.",
    );
    process.exit(2);
  }
  const tasks = pilotTasks();
  assert.equal(tasks.length, 30);
  const runs = mockRuns(tasks);
  const report = scoreRuns(tasks, runs);
  assert.equal(report.paired.wins + report.paired.ties + report.paired.losses, 30);
  assert.equal(report.agents.bashwink.runs, 90);
  assert.equal(report.agents.baseline.runs, 90);
  assert.equal(report.agents.bashwink.costUsd, "unavailable");
  // Repeated-task isolation must reject a drifted fixture commit.
  const drifted = runs.map((r, i) =>
    i === 0 ? { ...r, fixtureCommit: "other-revision" } : r,
  );
  assert.throws(() => scoreRuns(tasks, drifted), /fixture commit differs/);
  console.log(JSON.stringify(report, null, 2));
  console.error("mock validation: 180 runs, 30 fixed tasks, scorer and isolation checks passed");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2));
}

/**
 * R11: paired task-level delta confidence interval by resampling TASKS
 * (holding each task's trials together). Deterministic for a recorded seed.
 * Returns null when there are no paired tasks.
 */
export function bootstrapPairedDeltaCI(perTask, options = {}) {
  const resamples = options.resamples ?? 2000
  const seed = options.seed ?? 20261217
  if (!Array.isArray(perTask) || perTask.length === 0) return null
  let state = seed >>> 0
  const next = () => {
    // mulberry32 — small deterministic PRNG, no crypto requirement for resampling
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const deltas = perTask.map((row) => row.delta)
  const means = []
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0
    for (let i = 0; i < deltas.length; i += 1) {
      sum += deltas[Math.floor(next() * deltas.length)]
    }
    means.push(sum / deltas.length)
  }
  means.sort((a, b) => a - b)
  const q = (p) => means[Math.min(means.length - 1, Math.max(0, Math.floor(p * (means.length - 1))))]
  const mean = deltas.reduce((s, d) => s + d, 0) / deltas.length
  return {
    mean,
    low: q(0.025),
    high: q(0.975),
    resamples,
    seed,
    tasks: deltas.length,
  }
}
