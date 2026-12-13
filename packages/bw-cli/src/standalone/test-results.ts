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
 */
export interface ObservedTestResults {
  readonly passes: number
  readonly failures: number
  readonly skipped: number
}

function lastMatchGroup(output: string, pattern: RegExp, group: number): number | undefined {
  let last: number | undefined
  for (const match of output.matchAll(pattern)) {
    const value = Number(match[group])
    if (Number.isFinite(value)) last = value
  }
  return last
}

function countLineMatches(output: string, pattern: RegExp): number {
  let count = 0
  for (const _match of output.matchAll(pattern)) count += 1
  return count
}

/**
 * Parse the summary vocabulary a test runner printed. Returns counts only when a
 * recognizable summary was present; `null` means "no affirmative evidence either
 * way in the output text".
 */
export function parseObservedTestResults(output: string): ObservedTestResults | null {
  if (!output) return null

  // Node --test TAP summary: "# pass N", "# fail N", "# skipped N", "# todo N".
  // Skipped and todo are independent lines — never let one overwrite the other.
  const tapPass = lastMatchGroup(output, /^#\s*pass\s+(\d+)\s*$/gm, 1)
  if (tapPass !== undefined) {
    const tapFail = lastMatchGroup(output, /^#\s*fail\s+(\d+)\s*$/gm, 1) ?? 0
    const tapSkipped = lastMatchGroup(output, /^#\s*skipped\s+(\d+)\s*$/gm, 1) ?? 0
    const tapTodo = lastMatchGroup(output, /^#\s*todo\s+(\d+)\s*$/gm, 1) ?? 0
    return {
      passes: tapPass,
      failures: tapFail,
      skipped: tapSkipped + tapTodo,
    }
  }

  // TAP ok-lines without a summary (e.g. truncated reporter): count ok/not-ok.
  const okCount = countLineMatches(output, /^ok\s+\d+\s+-/gm)
  const notOkCount = countLineMatches(output, /^not\s+ok\s+\d+\s+-/gm)
  const skipCount = countLineMatches(output, /^ok\s+\d+\s+-.*#\s*(?:SKIP|TODO)\b/gim)
  if (okCount > 0 || notOkCount > 0) {
    // `# SKIP` lines still print `ok` in TAP; exclude them from passes.
    return {
      passes: okCount - skipCount,
      failures: notOkCount,
      skipped: skipCount,
    }
  }

  // Jest summary: "Tests:  1 skipped, 3 passed, 4 total" — read each segment
  // independently; capture-group positions vary with segment order.
  const jestLines = output.match(/Tests?:[^\n]*/g)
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
      return { passes, failures, skipped }
    }
  }

  // Vitest summary: "Tests  2 passed (3)" / "Tests  1 failed | 2 passed (3)".
  const vitestLines = output.match(/Tests\s[^\n]*/g)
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
      return { passes, failures, skipped }
    }
  }

  // Pytest summary: "=== 2 passed in 0.10s ===" / "1 failed, 2 passed".
  const pytestPass = lastMatchGroup(output, /(\d+)\s+passed\b/gis, 1)
  const pytestFail = lastMatchGroup(output, /(\d+)\s+failed\b/gis, 1)
  const pytestSkip = lastMatchGroup(output, /(\d+)\s+skipped\b/gis, 1)
  if (pytestPass !== undefined || pytestFail !== undefined) {
    return {
      passes: pytestPass ?? 0,
      failures: pytestFail ?? 0,
      skipped: pytestSkip ?? 0,
    }
  }

  // Bun test summary footer: " 3 pass" / " 1 fail" / " 2 skip" on their own lines.
  const bunPass = lastMatchGroup(output, /^\s*(\d+)\s+pass\s*$/gm, 1)
  const bunFail = lastMatchGroup(output, /^\s*(\d+)\s+fail\s*$/gm, 1)
  const bunSkip = lastMatchGroup(output, /^\s*(\d+)\s+skip\s*$/gm, 1)
  if (bunPass !== undefined || bunFail !== undefined) {
    return {
      passes: bunPass ?? 0,
      failures: bunFail ?? 0,
      skipped: bunSkip ?? 0,
    }
  }

  return null
}

/**
 * True when the parsed results affirmatively show executed checks passed.
 * A skipped-only, TODO-only, filtered-to-zero, or failing summary is not a pass.
 */
export function observedResultsAffirmPass(results: ObservedTestResults | null): boolean {
  return results !== null && results.passes > 0 && results.failures === 0
}

/** True when the invocation is a recognized test runner whose output we parse. */
export function isTestRunnerInvocation(command: string, args: readonly string[]): boolean {
  const base = command
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "")
  if (base === "node" || base === "bun" || base === "deno") {
    return args.includes("--test") || args.includes("test")
  }
  if (base === "npm" || base === "pnpm" || base === "yarn" || base === "bunx") {
    return args[0] === "test" || (args[0] === "run" && args[1] === "test")
  }
  if (base === "npx") return args.some((a) => /^(jest|vitest|mocha|ava|tap)$/.test(a))
  if (["jest", "vitest", "mocha", "ava", "tap", "pytest", "py.test"].includes(base)) return true
  if (base === "python" || base === "python3") return args.includes("-m") && args.includes("pytest")
  if (base === "go") return args[0] === "test"
  if (base === "cargo") return args[0] === "test"
  if (base === "mvn" || base === "gradle") return args.some((a) => a === "test")
  return false
}
