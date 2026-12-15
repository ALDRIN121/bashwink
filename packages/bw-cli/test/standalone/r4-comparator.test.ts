/**
 * R4-020 acceptance: truncation is uncertainty; bounded repeats run through
 * the production comparator; named case identities compared per repeat with
 * disagreements retained. Truncated output with a plausible summary,
 * alternating failed cases, and a later source change must never earn a
 * false fixed/preexisting. Genuine red-to-green control preserved.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { compareVerificationTrees } from "../../src/standalone/verification-plan.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-020-"))
  const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
  const env = { ...process.env, PATH: process.env.PATH ?? process.env.Path }
  return { root, dirs, env, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function tree(root: string, name: string, impl: string, testSource: string): string {
  const dir = path.join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "impl.cjs"), impl)
  writeFileSync(path.join(dir, "target.test.cjs"), testSource)
  return dir
}

const GOOD = "module.exports = { value: () => 42 }\n"
const BROKEN = "module.exports = { value: () => 0 }\n"

const SINGLE_TEST = `const test = require("node:test")
const assert = require("node:assert/strict")
const { value } = require("./impl.cjs")
test("value is 42", () => { assert.equal(value(), 42) })
`

test("R4-020: truncated output with plausible summary is inconclusive, never fixed", async () => {
  const f = fixture()
  try {
    // Candidate floods stdout (>32KiB capture) with a plausible TAP
    // summary buried in the retained head/tail windows. The runner exits
    // 0, but the backend capture truncates the middle — incomplete
    // observation must not earn `fixed`.
    const noisy = `const test = require("node:test")
const assert = require("node:assert/strict")
const { value } = require("./impl.cjs")
test("value is 42", () => { assert.equal(value(), 42) })
test("noisy output", () => {
  console.log("x".repeat(40000))
})
`
    const baseDir = tree(f.root, "base", BROKEN, SINGLE_TEST)
    const candidateDir = tree(f.root, "candidate", GOOD, noisy)
    // Identical bytes are required across trees, so use the noisy test in
    // both and vary only the implementation: base still exits non-zero.
    writeFileSync(path.join(baseDir, "target.test.cjs"), noisy)
    const cmp = await compareVerificationTrees({
      testPath: "target.test.cjs",
      command: ["node", "--test", "target.test.cjs"],
      baseDir,
      candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
      candidateRepeats: 2,
    })
    assert.equal(cmp.classification, "inconclusive", JSON.stringify(cmp.reasons))
    assert.match(cmp.reasons.join(" "), /truncated/)
    assert.equal(cmp.candidateRepeats, 2)
  } finally {
    f.cleanup()
  }
})

test("R4-020: alternating failed cases across repeats are retained, never preexisting", async () => {
  const f = fixture()
  try {
    // Both trees fail, but the candidate alternates WHICH case fails per
    // run (state file flips). First-run-only comparison used to call this
    // preexisting; per-repeat named identities must refuse.
    const flaky = `const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const statePath = require("path").join(__dirname, "state.json")
const data = JSON.parse(fs.readFileSync(statePath, "utf8"))
test("case alpha", () => { assert.equal(data.flip, true) })
test("case beta", () => { assert.equal(data.flip, false) })
test.after(() => {
  fs.writeFileSync(statePath, JSON.stringify({ flip: !data.flip }))
})
`
    const baseDir = tree(f.root, "base", BROKEN, flaky)
    const candidateDir = tree(f.root, "candidate", BROKEN, flaky)
    writeFileSync(path.join(baseDir, "state.json"), JSON.stringify({ flip: false }))
    writeFileSync(path.join(candidateDir, "state.json"), JSON.stringify({ flip: false }))
    // The repeat counter must ADVANCE between candidate runs: the test
    // itself flips state.json after each execution, so run 1 fails
    // "case alpha" and run 2 fails "case beta" instead.
    const cmp = await compareVerificationTrees({
      testPath: "target.test.cjs",
      command: ["node", "--test", "target.test.cjs"],
      baseDir,
      candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
      candidateRepeats: 3,
    })
    assert.notEqual(cmp.classification, "preexisting", JSON.stringify(cmp.reasons))
    assert.equal(cmp.candidateRepeats, 3)
    assert.ok((cmp.candidateRunLabels?.length ?? 0) >= 2)
  } finally {
    f.cleanup()
  }
})

test("R4-020: genuine identical-test red-to-green control still earns fixed (bounded repeats default)", async () => {
  const f = fixture()
  try {
    const baseDir = tree(f.root, "base", BROKEN, SINGLE_TEST)
    const candidateDir = tree(f.root, "candidate", GOOD, SINGLE_TEST)
    const cmp = await compareVerificationTrees({
      testPath: "target.test.cjs",
      command: ["node", "--test", "target.test.cjs"],
      baseDir,
      candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
    assert.deepEqual(cmp.base.failingCases, ["value is 42#1:value is 42"])
    assert.deepEqual(cmp.candidate.failingCases, [])
    assert.equal(cmp.candidateRepeats, 2, "production default is bounded repeats")
  } finally {
    f.cleanup()
  }
})

test("R4-020: a later source change invalidates via digest (fresh evidence required)", async () => {
  const f = fixture()
  try {
    const baseDir = tree(f.root, "base", BROKEN, SINGLE_TEST)
    const candidateDir = tree(f.root, "candidate", GOOD, SINGLE_TEST)
    const before = await compareVerificationTrees({
      testPath: "target.test.cjs",
      command: ["node", "--test", "target.test.cjs"],
      baseDir,
      candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(before.classification, "fixed")
    // Candidate source changes after the comparison: a fresh comparison
    // must re-observe (new test bytes digest / new outcome), never reuse
    // the stale fixed verdict.
    writeFileSync(path.join(candidateDir, "impl.cjs"), BROKEN)
    const after = await compareVerificationTrees({
      testPath: "target.test.cjs",
      command: ["node", "--test", "target.test.cjs"],
      baseDir,
      candidateDir,
      env: f.env,
      paths: f.dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(after.classification, "preexisting", JSON.stringify(after.reasons))
    assert.notEqual(after.candidate.outputDigest, before.candidate.outputDigest)
  } finally {
    f.cleanup()
  }
})
