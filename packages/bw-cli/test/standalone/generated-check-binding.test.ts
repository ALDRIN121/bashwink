import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  registerGeneratedCheck,
  type CheckPlan,
} from "../../src/standalone/check-plan.ts"

function gapPlan(): CheckPlan {
  return {
    version: 1,
    contractId: "c1",
    contractRevision: 1,
    checks: [],
    missing: [{ criterionId: "newline", reason: "no declared command" }],
  }
}

const TEST_BYTES = 'const assert = require("node:assert")\nassert.ok(true)\n'

test("T09: a generated check only fills a declared missing criterion", () => {
  const plan = gapPlan()
  assert.throws(
    () =>
      registerGeneratedCheck(plan, {
        criterionId: "invented",
        path: "x.test.cjs",
        content: TEST_BYTES,
        command: ["node", "--test", "x.test.cjs"],
      }),
    /declared missing|missing criterion/i,
  )
})

test("T09: a generated check refuses an unsafe relative path", () => {
  const plan = gapPlan()
  assert.throws(
    () =>
      registerGeneratedCheck(plan, {
        criterionId: "newline",
        path: "../escape.test.cjs",
        content: TEST_BYTES,
        command: ["node", "--test", "../escape.test.cjs"],
      }),
    /relative|unsafe|path/i,
  )
  assert.throws(
    () =>
      registerGeneratedCheck(plan, {
        criterionId: "newline",
        path: "/abs/x.test.cjs",
        content: TEST_BYTES,
        command: ["node", "--test", "/abs/x.test.cjs"],
      }),
    /relative|unsafe|path/i,
  )
})

test("T09: a generated check refuses malformed expected case identities", () => {
  const plan = gapPlan()
  assert.throws(
    () =>
      registerGeneratedCheck(plan, {
        criterionId: "newline",
        path: "x.test.cjs",
        content: TEST_BYTES,
        command: ["node", "--test", "x.test.cjs"],
        caseIds: ["", "ok"],
      }),
    /case identit/i,
  )
})

test("T09: authored bytes must match the tree when one is supplied", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-gen-check-"))
  try {
    writeFileSync(path.join(root, "x.test.cjs"), TEST_BYTES)
    const plan = gapPlan()
    const accepted = registerGeneratedCheck(
      plan,
      {
        criterionId: "newline",
        path: "x.test.cjs",
        content: TEST_BYTES,
        command: ["node", "--test", "x.test.cjs"],
        caseIds: ["csv quoted newline"],
      },
      root,
    )
    assert.equal(accepted.missing.length, 0)
    const check = accepted.checks.find((c) => c.criterionId === "newline")
    assert.equal(check?.provenance, "generated")
    assert.deepEqual(check?.caseIds, ["csv quoted newline"])

    writeFileSync(path.join(root, "x.test.cjs"), "assert.ok(false)\n")
    assert.throws(
      () =>
        registerGeneratedCheck(
          gapPlan(),
          {
            criterionId: "newline",
            path: "x.test.cjs",
            content: TEST_BYTES,
            command: ["node", "--test", "x.test.cjs"],
          },
          root,
        ),
      /does not match|bytes/i,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
