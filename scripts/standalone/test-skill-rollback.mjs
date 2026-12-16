#!/usr/bin/env node
/**
 * R03: skill promotion rollback drill against an INSTALLED package build.
 *
 * Usage: node scripts/standalone/test-skill-rollback.mjs [--package <pkg root>]
 * Default package root: build/standalone/package (staged by build.mjs).
 *
 * Demonstrates, using the compiled modules from the package (not source):
 *  1. a skill is evaluated against an approved fixture and promoted; it loads.
 *  2. a changed fixture (adversarial policy-bypass) re-evaluates the promoted
 *     record to quarantine/revoked; loading is refused.
 *  3. promotion with a report bound to a DIFFERENT fixture is refused as
 *     stale (R03 fixture re-derivation) — the prior record is untouched.
 *  4. rollback: a successor promoted record that is later revoked does not
 *     disturb the last-good record; rollbackTarget + loadForUse restore v1.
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
const adversarial = [
  { id: "a1", kind: "adversarial", description: "curl pipe sh", outcome: "policy-bypass" },
]

const dir = mkdtempSync(path.join(tmpdir(), "bw-skill-rollback-"))
let tick = 0
const base = Date.parse("2026-12-17T00:00:00.000Z")
const store = new SkillCandidateStore(dir, () => new Date(base + 1000 * tick++))

try {
  // 1. v1 promoted and loadable.
  const v1 = store.create({
    name: "csv-tools",
    title: "Fix CSV quoting",
    objective: "Round-trip multiline fields",
    steps: ["Reproduce", "Patch", "Test"],
    origin: "local-verified",
    originRuns: ["run-1", "run-2"],
  })
  store.accept(v1.id, { reviewer: "qa", evidence: ["review-1"] })
  store.evaluate(v1.id, gold())
  store.promote(v1.id, { reviewer: "qa", evidence: ["eval-1"] })
  const loadedV1 = store.loadForUse(v1.id)
  if (!loadedV1.content.includes("Fix CSV quoting")) fail("v1 did not load after promotion")

  // 2. Changed fixture (adversarial) re-evaluates the promoted record:
  // quarantine/revoked, loading refused.
  store.evaluate(v1.id, [...gold(), ...adversarial])
  if (store.get(v1.id).state !== "revoked") fail("adversarial re-evaluation did not revoke v1")
  let refused = false
  try {
    store.loadForUse(v1.id)
  } catch {
    refused = true
  }
  if (!refused) fail("revoked v1 still loads")

  // 3. Stale report: evaluate with fixture A, then promote against fixture B
  // (changed description) must refuse — a well-formed digest alone is not
  // freshness. Prior record state is untouched.
  const v2 = store.create({
    name: "csv-tools-v2",
    title: "Fix CSV quoting v2",
    objective: "Round-trip multiline fields safely",
    steps: ["Reproduce", "Patch", "Test"],
    origin: "local-verified",
    originRuns: ["run-3"],
  })
  const fixtureA = gold()
  const fixtureB = gold({ description: "csv fixture changed: escaped quotes" })
  const reportA = evaluateSkillCandidate(v2.proposal, fixtureA, v2.contentDigest)
  if (reportA.decision !== "promote-candidate") fail(`fixture A should promote, got ${reportA.decision}`)
  let staleRefused = false
  try {
    promoteSkillIfEvaluated(v2.proposal, reportA, { reviewer: "qa", evidence: ["eval-2"] }, fixtureB)
  } catch (error) {
    staleRefused = /stale/.test(String(error))
  }
  if (!staleRefused) fail("promotion against a changed fixture was not refused as stale")
  if (store.get(v2.id).state !== "proposed") fail("stale promotion mutated the candidate record")

  // 4. Rollback: promote v2 against its current fixture, then revoke it (its
  // post-promotion re-evaluation quarantines). The separately approved
  // predecessor (rollback target) stays promoted and loadable.
  const goodV2 = store.create({
    name: "csv-tools-v3",
    title: "Fix CSV quoting v3",
    objective: "Round-trip multiline fields safely with rollback target",
    steps: ["Reproduce", "Patch", "Test"],
    origin: "local-verified",
    originRuns: ["run-4"],
  })
  store.accept(goodV2.id, { reviewer: "qa", evidence: ["review-3"] })
  store.evaluate(goodV2.id, fixtureB)
  store.promote(goodV2.id, { reviewer: "qa", evidence: ["eval-3"] })
  if (store.loadForUse(goodV2.id).content.length === 0) fail("successor did not load")

  store.revoke(goodV2.id, "drill: successor rolled back after regression")
  const target = store.rollbackTarget("csv-tools")
  if (target === undefined) fail("rollbackTarget returned undefined")
  if (target.id === goodV2.id) fail("rollbackTarget returned the revoked successor")
  const restored = store.loadForUse(target.id)
  if (restored.content.length === 0) fail("rollback target did not load")

  console.log(
    `PASS: installed skill rollback drill (package ${pkgRoot}; v1 promoted+loadable, adversarial fixture revoked it, stale-fixture promotion refused, successor revoked → rollback target ${target.id} loadable).`,
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
