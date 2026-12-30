/**
 * Go, Cargo and Mocha summaries, runners that report totals only, and test commands whose output
 * has no readable summary. The Go and Cargo samples follow the output of go 1.27 and cargo 1.100.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { evaluateClaims, validateClaimEvaluations } from "../../src/standalone/claim-evaluator.ts"
import { verifyProofPack } from "../../src/standalone/proof.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import {
  observedResultsAffirmPass,
  parseObservedTestOutput,
  parseObservedTestResults,
} from "../../src/standalone/test-results.ts"
import type { ProofCheckRecord, StandaloneConfig, TaskResult } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "script-model",
  credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
  updatedAt: "2026-12-30T00:00:00.000Z",
}

const GO = "ok  \tx/a\t0.002s\n?   \tx/b\t[no test files]\nok  \tx/tests\t(cached)\n"
const GO_VERBOSE = `=== RUN   TestAdd
=== RUN   TestAdd/one
=== RUN   TestAdd/two_words
    a_test.go:3: x
--- PASS: TestAdd (0.00s)
    --- PASS: TestAdd/one (0.00s)
    --- SKIP: TestAdd/two_words (0.00s)
=== RUN   TestB
--- PASS: TestB (0.00s)
PASS
ok  \tx/a\t0.003s
`
const CARGO = `running 2 tests
test adds ... ok
test panics - should panic ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

running 1 test
test slow ... ignored

test result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s

   Doc-tests x

running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`
const MOCHA = "\n  add\n    ✔ adds\n    - later\n\n\n  1 passing (4ms)\n  1 pending\n\n"

const affirms = (output: string) => observedResultsAffirmPass(parseObservedTestResults(output))

test("go test: each ok package counts, and one without tests does not", () => {
  assert.deepEqual(parseObservedTestResults(GO), { passes: 2, failures: 0, skipped: 0 })
  assert.equal(affirms("ok  \tx/a\t0.002s [no tests to run]\n"), false)
  assert.equal(affirms("?   \tx/b\t[no test files]\n"), false)
  assert.equal(affirms("ok  \tx/a\t0.002s\nFAIL\tx/b\t0.003s\nFAIL\n"), false)
  assert.equal(affirms("ok  \tx/a\t0.002s\nFAIL\tx/b [build failed]\nFAIL\n"), false)
  assert.equal(affirms("ok  \tx/a\t0.002s\tcoverage: 80.0% of statements\n"), true)
})

test("go test -v: tests are counted by name, and a parent of subtests is not counted", () => {
  const parsed = parseObservedTestOutput(GO_VERBOSE)
  assert.deepEqual(
    parsed?.cases.map((c) => `${c.id}:${c.outcome}`),
    ["x/a#TestAdd/one:pass", "x/a#TestAdd/two_words:skip", "x/a#TestB:pass"],
  )
  assert.deepEqual(parseObservedTestResults(GO_VERBOSE), { passes: 2, failures: 0, skipped: 1 })
  const skipped = "=== RUN   TestS\n--- SKIP: TestS (0.00s)\nPASS\nok  \tx/c\t0.002s\n"
  assert.equal(affirms(skipped), false)
  const onlySkippedSubtests =
    "--- PASS: TestP (0.00s)\n    --- SKIP: TestP/a (0.00s)\nPASS\nok  \tx/c\t0.002s\n"
  assert.equal(affirms(onlySkippedSubtests), false)
})

test("cargo test: every target counts, not only the last", () => {
  assert.deepEqual(parseObservedTestResults(CARGO), { passes: 2, failures: 0, skipped: 1 })
  assert.deepEqual(
    parseObservedTestOutput(CARGO)?.cases.map((c) => `${c.id}:${c.outcome}`),
    ["target 1#adds:pass", "target 1#panics:pass", "target 2#slow:skip"],
  )
  const failedFirst = CARGO.replace("ok. 2 passed; 0 failed", "FAILED. 1 passed; 1 failed")
  assert.equal(affirms(failedFirst), false)
  const nothing =
    "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.00s\n"
  assert.equal(affirms(nothing), false)
})

test("mocha: the closing lines are read", () => {
  assert.deepEqual(parseObservedTestResults(MOCHA), { passes: 1, failures: 0, skipped: 1 })
  assert.equal(affirms("\n  0 passing (1ms)\n"), false)
  assert.equal(affirms("\n  2 passing (1s)\n  1 failing\n"), false)
  // Two runs behind one command: a failure in the first is not hidden by the second.
  assert.equal(affirms("  1 passing (1ms)\n  1 failing\n\n  3 passing (2ms)\n"), false)
})

test("a general claim accepts totals only from a runner that never names its tests", () => {
  const check = (over: Partial<ProofCheckRecord>) =>
    ({
      id: "cmd-1",
      name: "pytest",
      kind: "test",
      status: "passed",
      command: "pytest",
      cwd: "/tmp/project",
      exitCode: 0,
      observedArgv: ["pytest"],
      observedPasses: 2,
      observedFailures: 0,
      observedCases: [],
      observedPassingCases: [],
      ...over,
    }) as ProofCheckRecord
  const evaluate = (c: ProofCheckRecord) => {
    const result = evaluateClaims({
      finalText: "All tests pass.",
      checks: [c],
      changedFiles: [],
      changedTests: [],
    })
    return { ...result, issues: validateClaimEvaluations(result.evaluations, [c]) }
  }
  const totals = evaluate(check({ observedTotalsOnly: true }))
  assert.equal(totals.evaluations[0]?.satisfied, true)
  assert.deepEqual(totals.issues, [])
  for (const over of [
    {}, // names were expected but could not be bound
    { observedTotalsOnly: true, observedPasses: 0 },
    { observedTotalsOnly: true, observedFailures: 1 },
    { observedTotalsOnly: true, stale: true },
    { observedTotalsOnly: true, observedArgv: ["pytest", "-k", "one"] },
  ]) {
    assert.equal(evaluate(check(over)).evaluations[0]?.satisfied, false, JSON.stringify(over))
  }
})

/** Edit a file, then run a stub named `runner` that prints `output` and exits 0. */
async function scenario(
  runner: string,
  args: string[],
  output: string,
  finalText: string,
): Promise<TaskResult> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-totals-")))
  try {
    const workspace = path.join(root, "workspace")
    const bin = path.join(root, "bin")
    mkdirSync(workspace)
    mkdirSync(bin)
    writeFileSync(path.join(workspace, "a.txt"), "one\n")
    writeFileSync(path.join(bin, "output"), output)
    writeFileSync(path.join(bin, runner), `#!/bin/sh\nexec cat '${path.join(bin, "output")}'\n`, {
      mode: 0o755,
    })
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(dirs.config, workspace, "tester")
    const steps = [
      { name: "edit_file", input: { path: "a.txt", oldText: "one", newText: "two" } },
      { name: "run_command", input: { command: runner, args } },
    ]
    let turn = 0
    const result = await runTask(
      { workspace, prompt: "do it", trusted: true, config, permissionMode: "manual" },
      {
        paths: dirs,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          TEST_PROVIDER_KEY: "k",
        },
        confirmAction: async () => "once",
        completeImpl: async () => {
          const step = steps[turn]
          turn += 1
          return step
            ? {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: `c${turn}`, ...step }],
                toolInputErrors: [],
              }
            : { text: finalText, finishReason: "stop", toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    assert.equal(verifyProofPack(result.proofPack!).ok, true, "the sealed proof is consistent")
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const posixOnly = { skip: process.platform === "win32" ? "needs a POSIX stub" : false }

test("passing Go, Cargo, Mocha and pytest suites verify an edit", posixOnly, async () => {
  for (const [runner, args, output] of [
    ["go", ["test", "./..."], GO],
    ["go", ["test", "-v", "./..."], GO_VERBOSE],
    ["cargo", ["test"], CARGO],
    ["mocha", [], MOCHA],
    ["pytest", ["-q"], ".                        [100%]\n1 passed in 0.01s\n"],
  ] as const) {
    for (const finalText of ["Done.", "All tests pass."]) {
      const result = await scenario(runner, [...args], output, finalText)
      const label = `${runner} ${args.join(" ")}, "${finalText}"`
      assert.equal(result.claimStatus, "verified", label)
      assert.equal(result.proofPack?.checks[0]?.status, "passed", label)
    }
  }
})

test("a test command without a readable summary is not parsed, not failed", posixOnly, async () => {
  const result = await scenario("go", ["test", "-json"], '{"Action":"pass"}\n', "Done.")
  const pack = result.proofPack!
  assert.equal(pack.checks[0]?.status, "not_parsed")
  assert.equal(result.claimStatus, "done_unverified")
  assert.match(pack.unverifiedReasons.join("\n"), /without a readable test summary/)
  assert.doesNotMatch(pack.unverifiedReasons.join("\n"), /check\(s\) failed/)
  const forged = { ...pack, verified: true, claimStatus: "verified" as const }
  assert.match(JSON.stringify(verifyProofPack(forged)), /not readable/)
})
