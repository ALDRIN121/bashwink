/**
 * T01 — one test-result vocabulary across runtimes.
 *
 * Node 22's default `--test` reporter printed TAP; Node 24's default prints the
 * `spec` reporter whose summary uses the `ℹ` information marker. These tests
 * pin the spec vocabulary (with ANSI colour and CRLF noise?) alongside the
 * existing TAP/Jest/Vitest/pytest/Bun parsers, and they must not loosen any
 * existing acceptance rule.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { verifyProofPack } from "../../src/standalone/proof.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import {
  observedResultsAffirmPass,
  parseObservedTestOutput,
  parseObservedTestResults,
} from "../../src/standalone/test-results.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"
import { caseIdentities, passingCaseIdentities } from "../../src/standalone/verification-plan.ts"

const spec = (counts: Record<string, number | string>, tail = ""): string => {
  const names: Record<string, string> = {
    tests: "tests",
    suites: "suites",
    pass: "pass",
    fail: "fail",
    cancelled: "cancelled",
    skipped: "skipped",
    todo: "todo",
  }
  const lines = Object.entries(counts).map(([key, value]) => `ℹ ${names[key] ?? key} ${value}`)
  return `${lines.join("\n")}\nℹ duration_ms 42.5\n${tail}`
}

const SPEC_FAIL = [
  "✖ fails here (0.38ms)",
  "▶ suite outer",
  "  ✔ inner pass (0.06ms)",
  "  ✖ inner fail (0.09ms)",
  "✖ suite outer (0.34ms)",
  "﹣ skipped here (0.05ms) # SKIP",
  "✔ passes here (0.38ms)",
  "",
  "ℹ tests 5",
  "ℹ suites 1",
  "ℹ pass 2",
  "ℹ fail 2",
  "ℹ cancelled 0",
  "ℹ skipped 1",
  "ℹ todo 0",
  "ℹ duration_ms 53.6",
  "",
  "✖ failing tests:",
  "",
  "test at a.test.cjs:4:1",
  "✖ fails here (0.38ms)",
  "  AssertionError [ERR_ASSERTION]: 1 == 2",
  "    code: 'ERR_ASSERTION',",
  "    actual: 1,",
  "    expected: 2,",
  "    operator: '==',",
  "",
  "test at a.test.cjs:8:11",
  "✖ inner fail (0.09ms)",
  "  AssertionError [ERR_ASSERTION]: 3 == 4",
  "    code: 'ERR_ASSERTION',",
  "    actual: 3,",
  "    expected: 4,",
  "    operator: '==',",
  "",
].join("\n")

test("T01: a Node spec summary is recognized like TAP (check 3)", () => {
  const out = spec({ tests: 6, suites: 0, pass: 4, fail: 0, cancelled: 0, skipped: 1, todo: 1 })
  assert.deepEqual(parseObservedTestResults(out), { passes: 4, failures: 0, skipped: 2 })
  assert.equal(observedResultsAffirmPass(parseObservedTestResults(out)), true)
})

test("T01: the spec information marker survives ANSI colour and CRLF", () => {
  const out =
    "\u001b[36mℹ\u001b[39m tests 2\r\n" +
    "\u001b[36mℹ\u001b[39m pass 2\r\n" +
    "\u001b[36mℹ\u001b[39m fail 0\r\n" +
    "\u001b[36mℹ\u001b[39m skipped 0\r\n" +
    "\u001b[36mℹ\u001b[39m todo 0\r\n" +
    "\u001b[36mℹ\u001b[39m cancelled 0\r\n"
  assert.deepEqual(parseObservedTestResults(out), { passes: 2, failures: 0, skipped: 0 })
  assert.equal(observedResultsAffirmPass(parseObservedTestResults(out)), true)
})

test("T01: spec summary with cancelled cases is never affirmative", () => {
  const out = spec({ tests: 2, pass: 1, fail: 0, cancelled: 1, skipped: 0, todo: 0 })
  assert.equal(observedResultsAffirmPass(parseObservedTestResults(out)), false)
})

test("T01: an incoherent spec summary is unparsed, not affirmative", () => {
  const out = spec({ tests: 5, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
  assert.equal(parseObservedTestResults(out), null)
})

test("T01: all-skipped spec summary parses to zero passes and is not affirmative", () => {
  const out = spec({ tests: 1, pass: 0, fail: 0, cancelled: 0, skipped: 1, todo: 0 })
  assert.deepEqual(parseObservedTestResults(out), { passes: 0, failures: 0, skipped: 1 })
  assert.equal(observedResultsAffirmPass(parseObservedTestResults(out)), false)
})

test("T01: TODO-only spec summary is not affirmative", () => {
  const out = spec({ tests: 1, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 1 })
  assert.equal(observedResultsAffirmPass(parseObservedTestResults(out)), false)
})

test("T01: filtered-to-zero spec summary is not affirmative", () => {
  const out = spec({ tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
  const parsed = parseObservedTestResults(out)
  assert.equal(observedResultsAffirmPass(parsed), false)
})

test("T01: an incomplete spec summary (no fail count) is not affirmative", () => {
  const out = "ℹ tests 3\nℹ pass 3\n"
  const parsed = parseObservedTestResults(out)
  assert.equal(observedResultsAffirmPass(parsed), false)
})

test("T01: unknown reporter output stays unparsed", () => {
  assert.equal(parseObservedTestResults("........\n"), null)
  assert.equal(parseObservedTestResults("✔ looks like a test\n"), null)
})

test("T01: spec case identities carry suite ancestry and exclude the container's own row", () => {
  const output = parseObservedTestOutput(SPEC_FAIL)
  assert.ok(output)
  assert.equal(output.reporter, "spec")
  assert.equal(output.complete, true)
  const ids = output.cases.map((c) => `${c.id}:${c.outcome}`).sort()
  // R01/C05: Node counts leaves only; the suite closing row is a container
  // marker, never a case, and consumes no sibling ordinal.
  assert.deepEqual(ids, [
    "fails here#1:fails here:fail",
    "passes here#3:passes here:pass",
    "skipped here#2:skipped here:skip",
    "suite outer#1:inner pass:pass",
    "suite outer#2:inner fail:fail",
  ])
})

test("T01: duplicate labels stay distinct by ordinal, never merged silently", () => {
  const duplicate = [
    "✔ same (0.01ms)",
    "✔ same (0.01ms)",
    "ℹ tests 2",
    "ℹ pass 2",
    "ℹ fail 0",
    "ℹ skipped 0",
    "ℹ todo 0",
    "ℹ cancelled 0",
  ].join("\n")
  const output = parseObservedTestOutput(duplicate)
  assert.ok(output)
  assert.deepEqual(
    output.cases.map((c) => c.id),
    ["same#1:same", "same#2:same"],
  )
})

test("T01: verification-plan case identities read the spec reporter too", () => {
  assert.deepEqual(passingCaseIdentities(SPEC_FAIL), [
    "passes here#3:passes here",
    "suite outer#1:inner pass",
  ])
  assert.deepEqual(caseIdentities(SPEC_FAIL, "fail"), [
    "fails here#1:fails here",
    "suite outer#2:inner fail",
  ])
})

test("T01: TAP case identities are unchanged", () => {
  const tap = [
    "TAP version 13",
    "# Subtest: a.test.cjs",
    "ok 1 - first",
    "not ok 2 - second",
    "ok 3 - third # SKIP",
    "1..3",
  ].join("\n")
  assert.deepEqual(passingCaseIdentities(tap), ["a.test.cjs#1:first"])
  assert.deepEqual(caseIdentities(tap, "fail"), ["a.test.cjs#2:second"])
})

const fixtureConfig: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

async function runReporterCase(reporter: string, testBody: string) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-runner-matrix-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const rawWorkspace = path.join(root, "workspace")
  mkdirSync(rawWorkspace)
  writeFileSync(path.join(rawWorkspace, "a.test.cjs"), testBody)
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, rawWorkspace, "fixture")
  const boundary = createBoundaryContext(rawWorkspace, dirs, fixtureConfig)
  const workspace = boundary.workspace
  const args = ["--test", `--test-reporter=${reporter}`, "a.test.cjs"]
  createStandaloneContract(dirs.data, workspace, {
    objective: "Run the example",
    allowedPaths: ["a.test.cjs"],
    criteria: [
      { id: "example", statement: "Example ran and passed", command: ["node", ...args].join(" ") },
    ],
  })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  let turn = 0
  const result = await runTask(
    {
      workspace,
      prompt: "Run the example",
      trusted: true,
      config: fixtureConfig,
      contract,
      permissionMode: "manual",
    },
    {
      paths: dirs,
      env: {
        ...process.env,
        PATH: process.env.PATH ?? process.env.Path,
        BW_TEST_KEY: "fixture-value",
      },
      confirmAction: async () => "once",
      completeImpl: async () =>
        turn++ === 0
          ? {
              text: "",
              finishReason: "tool_calls" as const,
              toolCalls: [{ id: "t", name: "run_command", input: { command: "node", args } }],
              toolInputErrors: [],
            }
          : { text: "Done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] },
    },
  )
  return { result, pack: result.proofPack!, cleanup }
}

const passingBody = 'require("node:test")("example", () => {})\n'
const skippedBody = 'require("node:test").skip("example", () => {})\n'

test("T01: the spec reporter's passing suite verifies through the real task loop", async () => {
  const c = await runReporterCase("spec", passingBody)
  try {
    assert.equal(c.result.claimStatus, "verified")
    assert.equal(c.pack.checks[0]?.observedPasses, 1)
    assert.equal(c.pack.checks[0]?.observedFailures, 0)
    assert.equal(verifyProofPack(c.pack).ok, true)
  } finally {
    c.cleanup()
  }
})

test("T01: a spec-reporter skipped-only suite never verifies", async () => {
  const c = await runReporterCase("spec", skippedBody)
  try {
    assert.notEqual(c.result.claimStatus, "verified")
    assert.notEqual(c.pack.criteria[0]?.status, "passed")
  } finally {
    c.cleanup()
  }
})
