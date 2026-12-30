/**
 * Observed test-runner results parsed from a command's own output.
 *
 * Exit code 0 is not proof that any check ran: Node's test runner exits 0 for a
 * skipped-only or TODO-only suite, and filtered runs can report zero executed
 * tests. A criterion bound to a recognized test-runner invocation may pass only
 * when the runner's own summary reports at least one executed pass and no
 * failures. Unrecognized output shapes return `null` (unparsed) and keep the
 * pre-existing exit-code-only semantics — nothing is loosened by this module;
 * it only ever makes a passing claim harder for known runner vocabularies.
 *
 * T01: Node 22's default `--test` reporter printed TAP; Node 24's default prints
 * the `spec` reporter (`ℹ tests N` / `ℹ pass N` / `ℹ fail N` ...). Both are
 * parsed here, along with the existing TAP / Jest / Vitest / pytest / Bun
 * vocabularies, so one parser answers for every runtime the CLI supports.
 */
import { stripVTControlCharacters } from "node:util"

export interface ObservedTestResults {
  readonly passes: number
  readonly failures: number
  readonly skipped: number
}

export type ObservedTestOutcome = "pass" | "fail" | "skip" | "todo"
export type ObservedTestReporter =
  | "tap"
  | "spec"
  | "jest"
  | "vitest"
  | "pytest"
  | "unittest"
  | "bun"
  | "go"
  | "cargo"
  | "mocha"
  | "unknown"

export interface ObservedTestCase {
  readonly id: string
  readonly outcome: ObservedTestOutcome
}

export interface ObservedTestOutput {
  readonly runner: string
  readonly reporter: ObservedTestReporter
  readonly complete: boolean
  readonly passes: number
  readonly failures: number
  readonly skipped: number
  readonly todo: number
  readonly cancelled: number
  readonly cases: readonly ObservedTestCase[]
  readonly reason?: string
}

/** Parser-only view: strip ANSI colour sequences and normalise CRLF. */
export function stripTestFormatting(output: string): string {
  // node:util strips ANSI/VT sequences without a control-character regex
  // (R00 lint: no-control-regex). Colour, markers and CRLF handling are
  // covered by runner-matrix fixtures; only this parser-only view is cleaned.
  return stripVTControlCharacters(output).replace(/\r\n?/g, "\n")
}

function lastMatchGroup(output: string, pattern: RegExp, group: number): number | undefined {
  let last: number | undefined
  for (const match of output.matchAll(pattern)) {
    const value = Number(match[group])
    if (Number.isSafeInteger(value)) last = value
  }
  return last
}

function caseNameOf(raw: string): string {
  return raw.replace(/\s+#.*$/, "").trim()
}

interface TapWalk {
  readonly okLines: number
  readonly cases: readonly ObservedTestCase[]
}

/**
 * TAP case walk (shared by the summary parser and by verification-plan's
 * `caseIdentities`). Identity: `<file-subtest>#<tap-number>:<title>`; duplicate
 * titles stay distinct by TAP number within their file subtest.
 */

/**
 * R01/C05: Node TAP prints a container suite's closing `ok` row with YAML
 * `type: 'suite'`; the runner counts only leaf tests (`tests`/`pass`/`fail`
 * exclude suites). Suite closing rows must never become cases, or nested
 * attribution always disagrees with the summary and is withheld.
 */
function tapSuiteClosingLines(clean: string): ReadonlySet<number> {
  const closing = new Set<number>()
  const lines = clean.split("\n")
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*(?:not\s+ok|ok)\s+\d+\s+-/.test(lines[i]!)) continue
    // Look at the YAML block immediately following (up to the next case line).
    for (let j = i + 1; j < lines.length && j <= i + 6; j += 1) {
      const yl = lines[j]!
      if (/^\s*(?:not\s+ok|ok)\s+\d+\s+-/.test(yl)) break
      if (/type:\s*['"]suite['"]/.test(yl)) {
        closing.add(i)
        break
      }
    }
  }
  return closing
}

function walkTapCases(clean: string): TapWalk {
  const cases: ObservedTestCase[] = []
  let currentFile = ""
  let okLines = 0
  const suiteClosing = tapSuiteClosingLines(clean)
  const rawLines = clean.split("\n")
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const line = rawLines[lineIdx]!
    const subtest = /^# Subtest:\s*(.+?)\s*$/.exec(line)
    if (subtest !== null) {
      currentFile = subtest[1]!
      continue
    }
    const match = /^\s*(not\s+ok|ok)\s+(\d+)\s+-\s*(.+?)\s*$/.exec(line)
    if (match === null) continue
    okLines += 1
    const isOk = match[1] === "ok"
    const rawName = match[3]!
    const name = caseNameOf(rawName)
    if (name === "") continue
    const directive = /\s+#\s*(SKIP|TODO)\b/i.exec(rawName)
    const outcome: ObservedTestOutcome =
      directive?.[1]?.toUpperCase() === "SKIP"
        ? "skip"
        : directive
          ? "todo"
          : isOk
            ? "pass"
            : "fail"
    if (!suiteClosing.has(lineIdx)) {
      cases.push({ id: `${currentFile}#${match[2]}:${name}`, outcome })
    }
  }
  return { okLines, cases }
}

function specSummary(clean: string): Record<string, number> | undefined {
  const counts: Record<string, number> = {}
  let sawInfoLine = false
  for (const line of clean.split("\n")) {
    const match =
      /^\s*(?:ℹ|i)\uFE0F?\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(-?\d+(?:\.\d+)?)\s*$/.exec(
        line,
      )
    if (match === null) continue
    sawInfoLine = true
    if (match[1] === "duration_ms") continue
    const value = Number(match[2])
    if (!Number.isSafeInteger(value) || value < 0) return undefined
    // "tests 6" — Node prints the counts once; a repeated key is not a coherent final summary.
    if (Object.prototype.hasOwnProperty.call(counts, match[1]!)) return undefined
    counts[match[1]!] = value
  }
  return sawInfoLine ? counts : undefined
}

function specSummaryCoherent(counts: Record<string, number>): boolean {
  if (
    counts["tests"] === undefined ||
    counts["pass"] === undefined ||
    counts["fail"] === undefined
  ) {
    return false
  }
  const cancelled = counts["cancelled"] ?? 0
  const skipped = counts["skipped"] ?? 0
  const todo = counts["todo"] ?? 0
  return counts["pass"] + counts["fail"] + cancelled + skipped + todo === counts["tests"]
}

interface SpecCases {
  readonly cases: readonly ObservedTestCase[]
}

const SPEC_RESULT =
  /^( *)(✔|✖|✗|﹣|−)\s+(.+?)\s+\(\d+(?:\.\d+)?\s?ms\)(?:\s+#\s*(SKIP|TODO|CANCELLED)\b.*)?\s*$/
const SPEC_HEADER = /^( *)(?:▶|▶\uFE0F)\s+(.+?)\s*$/

/**
 * Case identities from Node's `spec` reporter body (before the `ℹ` summary
 * block). Container suites print a `▶ name` header and a closing
 * `✔/✖ name (ms)` row; Node counts only leaf tests (`tests` excludes
 * suites), so the closing row is a container marker, never a case (R01/C05).
 * If duplicate ids arise, attribution is withheld (empty list) — ambiguous
 * names never certify or blame a case.
 */
function walkSpecCases(clean: string): SpecCases {
  const lines = clean.split("\n")
  const summaryIndex = lines.findIndex((line) => /^\s*(?:ℹ|i)\uFE0F?\s+tests\s+\d+\s*$/.test(line))
  const body = summaryIndex >= 0 ? lines.slice(0, summaryIndex) : lines
  const suites: { readonly depth: number; readonly name: string }[] = []
  const cases: ObservedTestCase[] = []
  const seen = new Set<string>()
  const counters = new Map<string, number>()
  let ambiguous = false
  let cancelledSeen = false

  for (const line of body) {
    const header = SPEC_HEADER.exec(line)
    if (header !== null) {
      const depth = Math.floor((header[1]?.length ?? 0) / 2)
      while (suites.length > 0 && suites[suites.length - 1]!.depth >= depth) suites.pop()
      suites.push({ depth, name: header[2]! })
      continue
    }
    const result = SPEC_RESULT.exec(line)
    if (result === null) continue
    const depth = Math.floor((result[1]?.length ?? 0) / 2)
    const glyph = result[2]!
    const name = result[3]!
    const directive = result[4]?.toUpperCase()

    while (suites.length > 0 && suites[suites.length - 1]!.depth > depth) suites.pop()
    const sameSuiteIdx = suites.findIndex((s) => s.depth === depth && s.name === name)
    const isSuiteClosing = sameSuiteIdx >= 0 && (glyph === "✔" || glyph === "✖" || glyph === "✗")
    const ancestry = suites
      .slice(0, isSuiteClosing ? sameSuiteIdx : undefined)
      .filter((s) => s.depth < depth)

    // TAP-compatible identity: TAP prints `# Subtest: <title>` per top-level item and numbers
    // siblings within their immediate parent scope; spec rows are mapped onto the same scheme so
    // comparisons stay identical across reporters. Top-level: `<name>#<n>:<name>`.
    const scopeKey = ancestry.length > 0 ? ancestry.map((s) => s.name).join("›") : "root"
    // Suite closing rows consume no ordinal: they are not counted siblings.
    const ordinal = isSuiteClosing ? 0 : (counters.get(scopeKey) ?? 0) + 1
    if (!isSuiteClosing) counters.set(scopeKey, ordinal)
    const topName = ancestry[0]?.name ?? name
    const id = `${topName}#${ordinal}:${name}`

    let outcome: ObservedTestOutcome
    if (isSuiteClosing) {
      outcome = glyph === "✔" ? "pass" : "fail"
      suites.splice(sameSuiteIdx)
    } else {
      if (directive === "SKIP") outcome = "skip"
      else if (directive === "TODO") outcome = "todo"
      else if (directive === "CANCELLED") {
        cancelledSeen = true
        outcome = "fail"
      } else if (glyph === "✔") outcome = "pass"
      else if (glyph === "﹣" || glyph === "−") outcome = "skip"
      else outcome = "fail"
    }
    if (isSuiteClosing) {
      // Container closing row: pop the suite, record no case, and do not
      // consume a sibling ordinal (leaves already advanced their counters).
      continue
    }
    if (seen.has(id)) ambiguous = true
    seen.add(id)
    cases.push({ id, outcome })
  }
  if (ambiguous || cancelledSeen) return { cases: [] }
  return { cases }
}

/**
 * `cargo test` prints one `test result:` line per target: the unit tests, each integration test
 * file and the doc tests. All of them count; the last alone is often "0 passed" for doc tests.
 */
function parseCargo(clean: string): ObservedTestOutput | undefined {
  const cases: ObservedTestCase[] = []
  let block = 0
  let results = 0
  let passes = 0
  let failures = 0
  let ignored = 0
  for (const line of clean.split("\n")) {
    if (/^running \d+ tests?$/.test(line)) block += 1
    const row = /^test (.+?)(?: - should panic)? \.\.\. (ok|FAILED|ignored)\b/.exec(line)
    if (row !== null) {
      cases.push({
        id: `target ${block}#${row[1]}`,
        outcome: row[2] === "ok" ? "pass" : row[2] === "FAILED" ? "fail" : "skip",
      })
      continue
    }
    const result =
      /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; \d+ filtered out/.exec(
        line,
      )
    if (result === null) continue
    results += 1
    passes += Number(result[1])
    failures += Number(result[2])
    ignored += Number(result[3])
  }
  if (results === 0) return undefined
  return countedOutput("cargo", { passes, failures, skipped: ignored }, cases)
}

/**
 * `go test` prints one line per package. With `-v` it also names every test, and those are counted.
 * Without it Go gives no counts, so each `ok` package counts as one pass. Go marks a package in
 * which no test ran with "[no tests to run]", but not one whose tests all called `t.Skip`.
 */
function parseGo(clean: string): ObservedTestOutput | undefined {
  const cases: ObservedTestCase[] = []
  let open: { readonly name: string; readonly outcome: ObservedTestOutcome }[] = []
  let packages = 0
  let okPackages = 0
  let failedPackages = 0
  let named = false
  for (const line of clean.split("\n")) {
    const row = /^\s*--- (PASS|FAIL|SKIP): (\S+) \(\d+\.\d+s\)$/.exec(line)
    if (row !== null) {
      named = true
      const outcome = row[1] === "PASS" ? "pass" : row[1] === "FAIL" ? "fail" : "skip"
      open.push({ name: row[2]!, outcome })
      continue
    }
    const pkg = /^(ok|FAIL)\s+(\S+)\s+(?:\d+\.\d+s|\(cached\)|\[[^\]]+\])(.*)$/.exec(line)
    if (pkg === null) continue
    packages += 1
    if (pkg[1] === "FAIL") failedPackages += 1
    else if (!/\[no tests to run\]/.test(pkg[3]!)) okPackages += 1
    // A test with subtests passes when all of them were skipped, so only the innermost count.
    for (const test of open) {
      if (open.some((other) => other.name.startsWith(`${test.name}/`))) continue
      cases.push({ id: `${pkg[2]}#${test.name}`, outcome: test.outcome })
    }
    open = []
  }
  if (packages === 0) return undefined
  const count = (outcome: ObservedTestOutcome) => cases.filter((c) => c.outcome === outcome).length
  return named
    ? countedOutput(
        "go",
        {
          passes: count("pass"),
          failures: Math.max(count("fail"), failedPackages),
          skipped: count("skip"),
        },
        cases,
      )
    : countedOutput("go", { passes: okPackages, failures: failedPackages, skipped: 0 }, [])
}

/** Mocha's closing lines: "3 passing (12ms)", then "1 pending" and "2 failing" when there are any. */
function parseMocha(clean: string): ObservedTestOutput | undefined {
  const sum = (pattern: RegExp): number | undefined => {
    const found = [...clean.matchAll(pattern)].map((match) => Number(match[1]))
    return found.length === 0 ? undefined : found.reduce((total, n) => total + n, 0)
  }
  const passes = sum(/^ *(\d+) passing \(\d+(?:ms|s|m|h|d)\)$/gm)
  if (passes === undefined) return undefined
  return countedOutput(
    "mocha",
    {
      passes,
      failures: sum(/^ *(\d+) failing$/gm) ?? 0,
      skipped: sum(/^ *(\d+) pending$/gm) ?? 0,
    },
    [],
  )
}

/** A complete summary. Case names are kept only when they add up to it and are all different. */
function countedOutput(
  reporter: "cargo" | "go" | "mocha",
  totals: ObservedTestResults,
  cases: readonly ObservedTestCase[],
): ObservedTestOutput {
  const count = (outcome: ObservedTestOutcome) => cases.filter((c) => c.outcome === outcome).length
  const bound =
    cases.length > 0 &&
    new Set(cases.map((c) => c.id)).size === cases.length &&
    count("pass") === totals.passes &&
    count("fail") === totals.failures &&
    count("skip") === totals.skipped
  return {
    runner: reporter === "mocha" ? "mocha" : `${reporter}-test`,
    reporter,
    complete: true,
    ...totals,
    todo: 0,
    cancelled: 0,
    cases: bound ? cases : [],
    ...(bound ? {} : { reason: "The summary reports totals only; cases are not bound" }),
  }
}

/**
 * Rich parse: reporter, completeness, observed totals, case identities and a
 * reason. `null` means no recognized summary vocabulary was present.
 */
export function parseObservedTestOutput(output: string): ObservedTestOutput | null {
  if (!output) return null
  const clean = stripTestFormatting(output)

  // Node --test TAP summary. Skipped and todo are independent lines; cancelled
  // cases are non-executed and make the summary non-affirmative.
  const tapPass = lastMatchGroup(clean, /^#\s*pass\s+(\d+)\s*$/gm, 1)
  const tapFail = lastMatchGroup(clean, /^#\s*fail\s+(\d+)\s*$/gm, 1)
  const tapSkipped = lastMatchGroup(clean, /^#\s*skipped\s+(\d+)\s*$/gm, 1)
  const tapTodo = lastMatchGroup(clean, /^#\s*todo\s+(\d+)\s*$/gm, 1)
  const tapCancelled = lastMatchGroup(clean, /^#\s*cancelled\s+(\d+)\s*$/gm, 1)
  const tapTests = lastMatchGroup(clean, /^#\s*tests\s+(\d+)\s*$/gm, 1)
  // R01/C04: a summary cut after `# pass` (before `# fail`) is truncated
  // observation, not a complete zero-failure pass. Require every counter;
  // any absent counter falls through to the diagnostic incomplete branch.
  const tapSummaryComplete =
    tapPass !== undefined &&
    tapFail !== undefined &&
    tapSkipped !== undefined &&
    tapTodo !== undefined &&
    tapCancelled !== undefined &&
    tapTests !== undefined
  if (tapSummaryComplete) {
    const coherent = tapTests === tapPass + tapFail + tapCancelled + tapSkipped + tapTodo
    if (!coherent) return null
    const tapCases = walkTapCases(clean).cases
    const countBy = (outcome: ObservedTestOutcome): number =>
      tapCases.filter((c) => c.outcome === outcome).length
    const casesValid =
      tapCases.length > 0 &&
      countBy("pass") === tapPass &&
      countBy("fail") === tapFail &&
      countBy("skip") + countBy("todo") === tapSkipped + tapTodo
    return {
      runner: "node-test",
      reporter: "tap",
      complete: true,
      passes: tapPass,
      failures: tapFail,
      skipped: tapSkipped,
      todo: tapTodo,
      cancelled: tapCancelled,
      cases: casesValid ? tapCases : [],
      ...(casesValid
        ? {}
        : { reason: "TAP summary and case rows disagree; case attribution withheld" }),
    }
  }

  // Node --test spec summary (Node 24's default reporter).
  const specCounts = specSummary(clean)
  if (specCounts !== undefined) {
    if (!specSummaryCoherent(specCounts)) return null
    const passes = specCounts["pass"]!
    const failures = specCounts["fail"]!
    const cancelled = specCounts["cancelled"] ?? 0
    const skipped = specCounts["skipped"] ?? 0
    const todo = specCounts["todo"] ?? 0
    let cases = walkSpecCases(clean).cases
    if (cases.length > 0) {
      const countBy = (outcome: ObservedTestOutcome): number =>
        cases.filter((c) => c.outcome === outcome).length
      const casesValid =
        cancelled === 0 &&
        countBy("pass") === passes &&
        countBy("fail") === failures &&
        countBy("skip") === skipped &&
        countBy("todo") === todo
      if (!casesValid) cases = []
    }
    return {
      runner: "node-test",
      reporter: "spec",
      complete: true,
      passes,
      failures,
      skipped,
      todo,
      cancelled,
      cases,
      ...(cases.length === 0 && passes + failures > 0
        ? { reason: "spec case rows could not be attributed unambiguously" }
        : {}),
    }
  }

  // TAP ok-lines without a summary (e.g. truncated reporter): diagnostic only,
  // never complete observation.
  const tapWalk = walkTapCases(clean)
  if (tapWalk.okLines > 0) {
    const cases = tapWalk.cases
    return {
      runner: "node-test",
      reporter: "tap",
      complete: false,
      passes: cases.filter((c) => c.outcome === "pass").length,
      failures: cases.filter((c) => c.outcome === "fail").length,
      skipped: cases.filter((c) => c.outcome === "skip" || c.outcome === "todo").length,
      todo: 0,
      cancelled: 0,
      cases,
      reason: "TAP summary line was not present (truncated or partial output)",
    }
  }

  // Before Jest and pytest, whose patterns also fit "N passed".
  const compiled = parseCargo(clean) ?? parseGo(clean)
  if (compiled !== undefined) return compiled

  // Jest summary: "Tests:  1 skipped, 3 passed, 4 total".
  const jestLines = clean.match(/Tests?:[^\n]*/g)
  if (jestLines !== null) {
    const line = jestLines[jestLines.length - 1]!
    const seg = (label: string): number => {
      const m = line.match(new RegExp(`(\\d+)\\s+${label}`))
      return m === null ? 0 : Number(m[1])
    }
    const passes = seg("passed")
    const failures = seg("failed")
    const skipped = seg("skipped")
    if (passes > 0 || failures > 0 || skipped > 0 || /\btotal\b/.test(line)) {
      return {
        runner: "jest",
        reporter: "jest",
        complete: true,
        passes,
        failures,
        skipped,
        todo: 0,
        cancelled: 0,
        cases: [],
        reason: "Jest summary reports totals only; cases are not bound",
      }
    }
  }

  // Vitest summary: "Tests  2 passed (3)" / "Tests  1 failed | 2 passed (3)".
  const vitestLines = clean.match(/Tests\s[^\n]*/g)
  if (vitestLines !== null) {
    const line = vitestLines[vitestLines.length - 1]!
    const seg = (label: string): number => {
      const m = line.match(new RegExp(`(\\d+)\\s+${label}`))
      return m === null ? 0 : Number(m[1])
    }
    const passes = seg("passed")
    const failures = seg("failed")
    const skipped = seg("skipped")
    if (passes > 0 || failures > 0 || skipped > 0) {
      return {
        runner: "vitest",
        reporter: "vitest",
        complete: true,
        passes,
        failures,
        skipped,
        todo: 0,
        cancelled: 0,
        cases: [],
        reason: "Vitest summary reports totals only; cases are not bound",
      }
    }
  }

  const mocha = parseMocha(clean)
  if (mocha !== undefined) return mocha

  // unittest summary: "Ran 3 tests in 0.001s" then "OK (skipped=1)" or "FAILED (failures=1)".
  const unittestRan = lastMatchGroup(clean, /^Ran (\d+) tests? in [\d.]+s\s*$/gm, 1)
  const unittestEnd = [...clean.matchAll(/^(OK|FAILED|NO TESTS RAN)(?: \((.*)\))?\s*$/gm)].at(-1)
  if (unittestRan !== undefined && unittestEnd !== undefined) {
    const count = (label: string): number =>
      Number(new RegExp(`(?:^|, )${label}=(\\d+)`).exec(unittestEnd[2] ?? "")?.[1] ?? 0)
    const skipped = count("skipped") + count("expected failures")
    const failures =
      unittestEnd[1] === "FAILED"
        ? Math.max(1, count("failures") + count("errors") + count("unexpected successes"))
        : 0
    return {
      runner: "unittest",
      reporter: "unittest",
      complete: true,
      passes: Math.max(0, unittestRan - failures - skipped),
      failures,
      skipped,
      todo: 0,
      cancelled: 0,
      cases: [],
      reason: "unittest summary reports totals only; cases are not bound",
    }
  }

  // Pytest summary: "=== 2 passed in 0.10s ===" / "1 failed, 2 passed".
  const pytestPass = lastMatchGroup(clean, /(\d+)\s+passed\b/gis, 1)
  const pytestFail = lastMatchGroup(clean, /(\d+)\s+failed\b/gis, 1)
  const pytestSkip = lastMatchGroup(clean, /(\d+)\s+skipped\b/gis, 1)
  if (pytestPass !== undefined || pytestFail !== undefined) {
    return {
      runner: "pytest",
      reporter: "pytest",
      complete: true,
      passes: pytestPass ?? 0,
      failures: pytestFail ?? 0,
      skipped: pytestSkip ?? 0,
      todo: 0,
      cancelled: 0,
      cases: [],
    }
  }

  // Bun test summary footer: " 3 pass" / " 1 fail" / " 2 skip" on their own lines.
  const bunPass = lastMatchGroup(clean, /^\s*(\d+)\s+pass\s*$/gm, 1)
  const bunFail = lastMatchGroup(clean, /^\s*(\d+)\s+fail\s*$/gm, 1)
  const bunSkip = lastMatchGroup(clean, /^\s*(\d+)\s+skip\s*$/gm, 1)
  if (bunPass !== undefined || bunFail !== undefined) {
    return {
      runner: "bun-test",
      reporter: "bun",
      complete: true,
      passes: bunPass ?? 0,
      failures: bunFail ?? 0,
      skipped: bunSkip ?? 0,
      todo: 0,
      cancelled: 0,
      cases: [],
    }
  }

  return null
}

/**
 * Compatibility adapter for existing callers: counts only, `null` when the
 * output carried no recognized summary. An incoherent summary is `null`;
 * cancelled cases fold into failures so a cancelled run can never affirm a pass.
 */
export function parseObservedTestResults(output: string): ObservedTestResults | null {
  const parsed = parseObservedTestOutput(output)
  // R01/C13: an incomplete (truncated) observation must not affirm through
  // the count adapter even when its diagnostic case rows all pass.
  if (parsed === null || parsed.complete === false) return null
  return {
    passes: parsed.passes,
    failures: parsed.failures + parsed.cancelled,
    skipped: parsed.skipped + parsed.todo,
  }
}

/**
 * True when the parsed results affirmatively show executed checks passed.
 * A skipped-only, TODO-only, filtered-to-zero, or failing summary is not a pass.
 */
export function observedResultsAffirmPass(results: ObservedTestResults | null): boolean {
  return results !== null && results.passes > 0 && results.failures === 0
}

function programName(command: string): string {
  return command
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "")
}

function packageScript(command: string, args: readonly string[]): string | undefined {
  if (!["npm", "pnpm", "yarn", "bun"].includes(programName(command))) return undefined
  return args[0] === "run" ? args[1] : undefined
}

/** `node x.test.js`: runs the file's tests if it declares any, and exits 0 if it does not. */
export function runsTestFileDirectly(command: string, args: readonly string[]): boolean {
  return (
    programName(command) === "node" &&
    !args.includes("--test") &&
    args.some((arg) => /\.(?:test|spec)\.[cm]?[jt]s$/i.test(arg))
  )
}

/**
 * Commands that may run tests but often do something else. They count as a test only when their
 * output shows one passing; without that they are judged as the plain command they are.
 */
export function mayRunTests(command: string, args: readonly string[]): boolean {
  const script = packageScript(command, args)
  return (
    runsTestFileDirectly(command, args) ||
    (script !== undefined && /^(?:check|verify|test:[\w:.-]+)$/.test(script))
  )
}

/** Lint and type checks. Their exit code is their result, but no test ran. */
export function isStaticCheckInvocation(command: string, args: readonly string[]): boolean {
  const base = programName(command)
  if (base === "tsc" || base === "oxlint" || base === "eslint") return true
  if (base === "cargo") return args[0] === "check" || args[0] === "clippy"
  return /^(?:lint|check|typecheck|verify)$/.test(packageScript(command, args) ?? "")
}

/**
 * `node --test` reports a file that declares no test as one passing test named after the file, so
 * an empty file "passes". Returns how many of the passes are such rows.
 */
export function undeclaredFilePasses(
  parsed: ObservedTestOutput,
  isFile: (title: string) => boolean,
): number {
  if (parsed.runner !== "node-test") return 0
  return parsed.cases.filter((c) => {
    // `<top-level title>#<number>:<title>`; a file row carries the same title twice.
    const [, top, title] = /^(.*)#\d+:(.*)$/.exec(c.id) ?? []
    return c.outcome === "pass" && title !== undefined && title === top && isFile(title)
  }).length
}

/** True when the invocation is a recognized test runner whose output we parse. */
export function isTestRunnerInvocation(command: string, args: readonly string[]): boolean {
  const base = programName(command)
  if (base === "node" || base === "bun" || base === "deno") {
    return args.includes("--test") || args.includes("test")
  }
  if (base === "npm" || base === "pnpm" || base === "yarn" || base === "bunx") {
    return args[0] === "test" || (args[0] === "run" && args[1] === "test")
  }
  if (base === "npx") return args.some((a) => /^(jest|vitest|mocha|ava|tap)$/.test(a))
  if (["jest", "vitest", "mocha", "ava", "tap", "pytest", "py.test"].includes(base)) return true
  if (base === "python" || base === "python3") {
    return args.includes("-m") && (args.includes("pytest") || args.includes("unittest"))
  }
  if (base === "go") return args[0] === "test"
  if (base === "cargo") return args[0] === "test"
  if (base === "mvn" || base === "gradle") return args.some((a) => a === "test")
  return false
}
