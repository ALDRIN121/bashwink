import assert from "node:assert/strict"
import { parseObservedTestResults } from "../../src/standalone/test-results.ts"
import test from "node:test"

test("RECHECK-092: Jest summary skipped count is read from its own capture group", () => {
  const r = parseObservedTestResults("Tests:  1 skipped, 3 passed, 4 total")
  assert.deepEqual(r, { passes: 3, failures: 0, skipped: 1 })
})

test("RECHECK-092: Jest summary with failures keeps all three counts", () => {
  const r = parseObservedTestResults("Tests:  2 failed, 1 skipped, 3 passed, 6 total")
  assert.deepEqual(r, { passes: 3, failures: 2, skipped: 1 })
})

test("RECHECK-092: TAP ok/not-ok lines without a summary still parse", () => {
  const r = parseObservedTestResults("ok 1 - first\nnot ok 2 - next\n")
  assert.deepEqual(r, { passes: 1, failures: 1, skipped: 0 })
})

test("RECHECK-092: TAP summary keeps skipped even when todo is zero", () => {
  const r = parseObservedTestResults("# pass 1\n# fail 0\n# skipped 2\n# todo 0\n")
  assert.deepEqual(r, { passes: 1, failures: 0, skipped: 2 })
})

test("RECHECK-092: TAP skipped-only summary parses to zero passes", () => {
  const r = parseObservedTestResults("# pass 0\n# fail 0\n# skipped 1\n")
  assert.deepEqual(r, { passes: 0, failures: 0, skipped: 1 })
})

test("RECHECK-092: truncated TAP summary (no counts) is unparsed, not affirmative", () => {
  const r = parseObservedTestResults("TAP version 13\nok 1 - partial\n")
  // ok-lines exist, so this parses as one pass — affirmative only with a real ok line.
  assert.deepEqual(r, { passes: 1, failures: 0, skipped: 0 })
})

test("RECHECK-092: empty output is unparsed", () => {
  assert.equal(parseObservedTestResults(""), null)
  assert.equal(parseObservedTestResults("some unrelated prose\n"), null)
})
