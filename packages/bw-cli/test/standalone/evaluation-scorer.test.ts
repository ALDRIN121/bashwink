import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import test from "node:test"

const ROOT = path.resolve(import.meta.dirname, "../../../..")
const SCRIPT = path.join(ROOT, "scripts/standalone/evaluate.mjs")

test("T23: mock evaluation validates scorer and repeated-task isolation offline", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--mock"], { encoding: "utf8", timeout: 60_000 })
  assert.equal(run.status, 0, run.stderr)
  const report = JSON.parse(run.stdout) as {
    note: string
    tasks: number
    paired: {
      wins: number
      ties: number
      losses: number
      bootstrap: { resamples: number; tasks: number; observedMeanDelta: number; ci95: number[] }
    }
    agents: Record<string, { runs: number; costUsd: unknown }>
  }
  assert.match(report.note, /offline mock harness validation only; not live evidence/)
  assert.equal(report.tasks, 30)
  assert.equal(report.paired.wins + report.paired.ties + report.paired.losses, 30)
  assert.equal(report.agents["bashwink"]?.runs, 90)
  assert.equal(report.agents["baseline"]?.runs, 90)
  assert.equal(report.agents["bashwink"]?.costUsd, "unavailable")
  assert.equal(report.paired.bootstrap.tasks, 30)
  assert.equal(report.paired.bootstrap.resamples, 2000)
  const [low, high] = report.paired.bootstrap.ci95
  assert.equal(typeof low, "number")
  assert.equal(typeof high, "number")
  assert.ok(
    low! <= report.paired.bootstrap.observedMeanDelta &&
      report.paired.bootstrap.observedMeanDelta <= high!,
  )
  const second = spawnSync(process.execPath, [SCRIPT, "--mock"], {
    encoding: "utf8",
    timeout: 60_000,
  })
  assert.equal(second.status, 0, second.stderr)
  assert.equal(second.stdout, run.stdout, "mock bootstrap output must be deterministic")
  assert.match(run.stderr, /scorer and isolation checks passed/)
})

test("T23: live evaluation is never auto-started", () => {
  const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", timeout: 30_000 })
  assert.equal(run.status, 2)
  assert.match(run.stderr, /Live runs|live comparison requires separate authorization/i)
})
