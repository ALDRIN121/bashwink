import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { compareVerificationTrees } from "../../src/standalone/verification-plan.ts"

function tree(testBody: string, extra: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-verify-plan-"))
  const dir = path.join(root, "tree")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "a.test.cjs"), testBody)
  for (const [rel, content] of Object.entries(extra)) {
    writeFileSync(path.join(dir, rel), content)
  }
  return { root, dir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const cmd = ["node", "--test", "a.test.cjs"]
const env = { ...process.env, PATH: process.env.PATH ?? process.env.Path }

const passing = 'require("node:test")("ok", async () => {})\n'
const failing =
  'require("node:assert").equal(1, 2)\n' +
  'require("node:test")("bad", async () => { require("node:assert").equal(1, 2) })\n'
const skippedOnly = 'require("node:test").skip("skip", async () => {})\n'
// Reads a marker file so base/candidate can differ in behavior with identical test bytes.
const markerTest =
  'const fs = require("node:fs");\n' +
  'require("node:test")("marker", async () => {' +
  ' require("node:assert").equal(fs.existsSync("FIXED"), true) })\n'

test("BW-095: same test bytes fail on base, pass on candidate → fixed", async () => {
  const base = tree(markerTest)
  const cand = tree(markerTest, { FIXED: "" })
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
    assert.equal(cmp.base.testBytesDigest, cmp.candidate.testBytesDigest)
    assert.ok(cmp.testBytesDigest.length === 64)
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: identical failure in both trees → preexisting, never a pass", async () => {
  const base = tree(failing)
  const cand = tree(failing)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "preexisting")
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: base passes, candidate fails → regression", async () => {
  const base = tree(markerTest, { FIXED: "" })
  const cand = tree(markerTest)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "regression", JSON.stringify(cmp.reasons))
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: byte drift between trees → inconclusive", async () => {
  const base = tree(passing)
  const cand = tree(failing)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "inconclusive")
    assert.match(cmp.reasons.join(" "), /differ/)
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: skipped-only suite → absent, never fixed", async () => {
  const base = tree(skippedOnly)
  const cand = tree(skippedOnly)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "absent")
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: missing test file → absent", async () => {
  const base = tree(passing)
  const cand = tree(passing)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "missing.test.cjs",
      command: ["node", "--test", "missing.test.cjs"],
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "absent")
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: candidate repeats that disagree → flaky", async () => {
  // Alternates by run count via an appended counter file the test itself mutates.
  const flakyTest =
    'const fs = require("node:fs");\n' +
    'require("node:test")("flaky", async () => {' +
    ' const n = fs.existsSync("count") ? Number(fs.readFileSync("count", "utf8")) : 0;' +
    ' fs.writeFileSync("count", String(n + 1));' +
    ' require("node:assert").equal(n % 2, 0) })\n'
  const base = tree(flakyTest)
  const cand = tree(flakyTest)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      candidateRepeats: 3,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "flaky", JSON.stringify(cmp.reasons))
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("RECHECK-095: missing base module then passing candidate is setup, never fixed", async () => {
  const body =
    'const value = require("./value.cjs");\nrequire("node:test")("example", () => require("node:assert/strict").equal(value, 1))\n'
  const base = tree(body)
  const cand = tree(body, { "value.cjs": "module.exports = 1\n" })
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "inconclusive", JSON.stringify(cmp.reasons))
    assert.equal(cmp.base.cause, "setup")
    assert.match(cmp.reasons.join(" "), /setup/)
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("RECHECK-095: base setup error and different candidate assertion is never preexisting", async () => {
  const body =
    'const value = require("./value.cjs");\nrequire("node:test")("example", () => require("node:assert/strict").equal(value, 1))\n'
  const base = tree(body)
  const cand = tree(body, { "value.cjs": "module.exports = 2\n" })
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "inconclusive", JSON.stringify(cmp.reasons))
    assert.equal(cmp.base.cause, "setup")
    assert.equal(cmp.candidate.cause, "assertion")
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("RECHECK-095: differing assertion causes are inconclusive, never preexisting", async () => {
  const body =
    'const fs = require("node:fs");\n' +
    'require("node:test")("marker", () => require("node:assert").equal(fs.existsSync("FIXED"), true))\n'
  const other =
    'const fs = require("node:fs");\n' +
    'require("node:test")("other-case", () => require("node:assert").equal(fs.existsSync("FIXED"), true))\n'
  const base = tree(body)
  const cand = tree(other)
  try {
    // Byte drift already forces inconclusive; differing case identity is the deeper guard.
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "inconclusive")
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})

test("BW-095: both pass → inconclusive (no red/green transition demonstrated)", async () => {
  const base = tree(passing)
  const cand = tree(passing)
  try {
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: cmd,
      baseDir: base.dir,
      candidateDir: cand.dir,
      env,
      authority: { actor: "fixture", baseDir: base.dir, candidateDir: cand.dir },
    })
    assert.equal(cmp.classification, "inconclusive")
  } finally {
    base.cleanup()
    cand.cleanup()
  }
})
