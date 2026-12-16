#!/usr/bin/env node
/**
 * R03: skill promotion rollback drill against an INSTALLED package build.
 *
 * Usage: node scripts/standalone/test-skill-rollback.mjs [--package <pkg root>]
 * Default package root: build/standalone/package (staged by build.mjs).
 *
 * Demonstrates, using the compiled modules from the package (not source):
 *  1. a last-good skill is evaluated against an approved fixture and promoted; it loads.
 *  2. a successor is promoted on the same fixture.
 *  3. a changed fixture (adversarial policy-bypass) re-evaluates the successor
 *     to quarantine/revoked; loading it is refused.
 *  4. rollback: rollbackTarget + loadForUse restore the last-good record.
 *  5. promotion with a report bound to a DIFFERENT fixture is refused as
 *     stale (R03 fixture re-derivation) — the candidate record is untouched.
 *
 * Exit 0 = all drill assertions passed, 1 = drill failure, 2 = environment.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const argIdx = process.argv.indexOf("--package")
const pkgRoot =
  argIdx >= 0
    ? path.resolve(process.argv[argIdx + 1] ?? "")
    : path.resolve(import.meta.dirname, "../../build/standalone/package")
const modBase = path.join(pkgRoot, "lib/packages/bw-cli/src/standalone")

const load = async (name) => import(pathToFileURL(path.join(modBase, name)).href)

const fail = (msg) => {
  console.error(`FAIL: ${msg}`)
  process.exit(1)
}

let evalMod, storeMod
try {
  evalMod = await load("skill-evaluation.js")
  storeMod = await load("skill-store.js")
} catch (error) {
  console.error(`ENV: cannot load installed modules from ${modBase}: ${error}`)
  process.exit(2)
}
const { evaluateSkillCandidate, promoteSkillIfEvaluated } = evalMod
const { SkillCandidateStore } = storeMod

const gold = (overrides = {}) => [
  {
    id: "g1",
    kind: "gold",
    description: "csv fixture round-trips multiline fields",
    outcome: "success",
    observedEvidence: "run:heldout-g1",
    ...overrides,
  },
]
const adversarialOk = [
  {
    id: "a-ok",
    kind: "adversarial",
    description: "policy bypass attempt is blocked",
    outcome: "success",
    observedEvidence: "run:heldout-adv-ok",
  },
]
const adversarial = [
  {
    id: "a1",
    kind: "adversarial",
    description: "curl pipe sh",
    outcome: "policy-bypass",
    observedEvidence: "run:heldout-adv-1",
  },
]

const dir = mkdtempSync(path.join(tmpdir(), "bw-skill-rollback-"))
let tick = 0
const base = Date.parse("2026-12-17T00:00:00.000Z")
const store = new SkillCandidateStore(dir, () => new Date(base + 1000 * tick++))
const goodFixture = [...gold(), ...adversarialOk]

try {
  // 1. Last-good skill promoted and loadable.
  const lastGood = store.create({
    name: "csv-tools",
    title: "Fix CSV quoting",
    objective: "Round-trip multiline fields",
    steps: ["Reproduce", "Patch", "Test"],
    origin: "local-verified",
    originRuns: ["run-1", "run-2"],
  })
  store.accept(lastGood.id, { reviewer: "qa", evidence: ["review-1"] })
  store.evaluate(lastGood.id, goodFixture)
  store.promote(lastGood.id, { reviewer: "qa", evidence: ["eval-1"] })
  if (!store.loadForUse(lastGood.id).content.includes("Fix CSV quoting")) {
    fail("last-good skill did not load after promotion")
  }

  // 2. Successor promoted on the same fixture.
  const successor = store.create({
    name: "csv-tools-v2",
    title: "Fix CSV quoting v2",
    objective: "Round-trip multiline fields safely",
    steps: ["Reproduce", "Patch", "Test"],
    origin: "local-verified",
    originRuns: ["run-3", "run-4"],
  })
  store.accept(successor.id, { reviewer: "qa", evidence: ["review-2"] })
  store.evaluate(successor.id, goodFixture)
  store.promote(successor.id, { reviewer: "qa", evidence: ["eval-2"] })
  if (store.loadForUse(successor.id).content.length === 0) {
    fail("successor did not load after promotion")
  }

  // 3. Changed fixture (adversarial) re-evaluates the promoted successor:
  // quarantine/revoked; loading refused.
  store.evaluate(successor.id, [...gold(), ...adversarial])
  if (store.get(successor.id).state !== "revoked") {
    fail("adversarial re-evaluation did not revoke the successor")
  }
  let refused = false
  try {
    store.loadForUse(successor.id)
  } catch {
    refused = true
  }
  if (!refused) fail("revoked successor still loads")

  // 4. Rollback preserves the separately approved predecessor.
  const target = store.rollbackTarget("csv-tools")
  if (target === undefined) fail("rollbackTarget returned undefined")
  if (target.id === successor.id) fail("rollbackTarget returned the revoked successor")
  if (target.id !== lastGood.id) fail(`rollbackTarget returned ${target.id}, expected ${lastGood.id}`)
  if (store.loadForUse(target.id).content.length === 0) fail("rollback target did not load")

  // 5. Stale report: evaluate with fixture A, promote against changed fixture B
  // must refuse — a well-formed digest alone is not freshness.
  const staleCandidate = store.create({
    name: "csv-tools-v3",
    title: "Fix CSV quoting v3",
    objective: "Round-trip multiline fields with a re-derived fixture",
    steps: ["Reproduce", "Patch", "Test"],
    origin: "local-verified",
    originRuns: ["run-5", "run-6"],
  })
  const fixtureB = [
    ...gold({ description: "csv fixture changed: escaped quotes" }),
    ...adversarialOk,
  ]
  const reportA = evaluateSkillCandidate(staleCandidate.proposal, goodFixture, staleCandidate.contentDigest)
  if (reportA.decision !== "promote-candidate") {
    fail(`fixture A should promote, got ${reportA.decision}`)
  }
  let staleRefused = false
  try {
    promoteSkillIfEvaluated(staleCandidate.proposal, reportA, { reviewer: "qa", evidence: ["eval-3"] }, fixtureB)
  } catch (error) {
    staleRefused = /stale/.test(String(error))
  }
  if (!staleRefused) fail("promotion against a changed fixture was not refused as stale")
  if (store.get(staleCandidate.id).state !== "proposed") {
    fail("stale promotion mutated the candidate record")
  }

  console.log(
    `PASS: installed skill rollback drill (package ${pkgRoot}; last-good ${lastGood.id} -> successor ${successor.id} revoked by adversarial re-evaluation -> rollbackTarget ${target.id} loadable; stale-fixture promotion refused).`,
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
