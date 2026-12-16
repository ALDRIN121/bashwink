import assert from "node:assert/strict"
import {
  observedResultsAffirmPass,
  parseObservedTestOutput,
  parseObservedTestResults,
} from "../../src/standalone/test-results.ts"
import test from "node:test"

test("RECHECK-092: Jest summary skipped count is read from its own capture group", () => {
  const r = parseObservedTestResults("Tests:  1 skipped, 3 passed, 4 total")
  assert.deepEqual(r, { passes: 3, failures: 0, skipped: 1 })
})

test("RECHECK-092: Jest summary with failures keeps all three counts", () => {
  const r = parseObservedTestResults("Tests:  2 failed, 1 skipped, 3 passed, 6 total")
  assert.deepEqual(r, { passes: 3, failures: 2, skipped: 1 })
})

test("R01: TAP ok/not-ok lines without a summary are diagnostic only (never affirmative)", () => {
  // Supersedes the pre-R01 expectation: incomplete observations must not
  // affirm through the count adapter (C13). The rich parse still reports
  // the diagnostic rows with complete=false.
  const out = "ok 1 - first\nnot ok 2 - next\n"
  assert.equal(parseObservedTestResults(out), null)
  const rich = parseObservedTestOutput(out)
  assert.equal(rich?.complete, false)
  assert.equal(rich?.passes, 1)
  assert.equal(rich?.failures, 1)
})

test("R01: a complete TAP summary keeps skipped even when todo is zero", () => {
  const complete =
    "# tests 3\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 2\n# todo 0\n# duration_ms 1\n"
  assert.deepEqual(parseObservedTestResults(complete), { passes: 1, failures: 0, skipped: 2 })
  // A summary cut after `# pass` (missing counters) is truncated: unparsed.
  const cut = "ok 1 - first\n# pass 1\n# fail 0\n# skipped 2\n# todo 0\n"
  assert.equal(parseObservedTestResults(cut), null)
  assert.equal(parseObservedTestOutput(cut)?.complete, false)
})

test("R01: a complete TAP skipped-only summary parses to zero passes", () => {
  const complete =
    "# tests 1\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 1\n"
  const r = parseObservedTestResults(complete)
  assert.deepEqual(r, { passes: 0, failures: 0, skipped: 1 })
  assert.equal(observedResultsAffirmPass(r), false)
})

test("R01: truncated TAP summary (no complete counters) is unparsed, not affirmative", () => {
  const r = parseObservedTestResults("TAP version 13\nok 1 - partial\n")
  assert.equal(r, null)
  assert.equal(observedResultsAffirmPass(r), false)
})

test("RECHECK-092: empty output is unparsed", () => {
  assert.equal(parseObservedTestResults(""), null)
  assert.equal(parseObservedTestResults("some unrelated prose\n"), null)
})
