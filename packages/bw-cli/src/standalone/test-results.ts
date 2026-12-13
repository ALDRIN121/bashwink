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

function countMatches(output: string, pattern: RegExp): number[] {
  const found: number[] = []
  for (const match of output.matchAll(pattern)) {
    const value = Number(match[1])
    if (Number.isFinite(value)) found.push(value)
  }
  return found
}

/**
 * Parse the summary vocabulary a test runner printed. Returns counts only when a
 * recognizable summary was present; `null` means "no affirmative evidence either
 * way in the output text".
 */
export function parseObservedTestResults(output: string): ObservedTestResults | null {
  if (!output) return null

  // Node --test TAP summary: "# pass N", "# fail N", "# skipped N", "# todo N".
  const tapPass = countMatches(output, /^#\s*pass\s+(\d+)\s*$/gm)
  if (tapPass.length > 0) {
    const tapFail = countMatches(output, /^#\s*fail\s+(\d+)\s*$/gm)
    const tapSkipped = countMatches(output, /^#\s*(?:skipped|todo)\s+(\d+)\s*$/gm)
    return {
      passes: tapPass[tapPass.length - 1]!,
      failures: tapFail[tapFail.length - 1] ?? 0,
      skipped: tapSkipped[tapSkipped.length - 1] ?? 0,
    }
  }

  // TAP ok-lines without a summary (e.g. truncated reporter): count ok/not-ok.
  const okLines = countMatches(output, /^ok\s+\d+\s+-/gm)
  const notOkLines = countMatches(output, /^not\s+ok\s+\d+\s+-/gm)
  const skipLines = countMatches(output, /^ok\s+\d+\s+-.*#\s*(?:SKIP|TODO)\b/gim)
  if (okLines.length > 0 || notOkLines.length > 0) {
    // `# SKIP` lines still print `ok` in TAP; exclude them from passes.
    return {
      passes: okLines.length - skipLines.length,
      failures: notOkLines.length,
      skipped: skipLines.length,
    }
  }

  // Jest / Vitest summary: "Tests:  1 passed, 1 total" / "Tests  2 passed (3)".
  const jestPass = countMatches(output, /Tests?:\s+(?:(\d+)\s+skipped,\s*)?(\d+)\s+passed/gis)
  if (jestPass.length > 0) {
    const fails = countMatches(output, /Tests?:[^.\n]*?(\d+)\s+failed/gis)
    return {
      passes: jestPass[jestPass.length - 1]!,
      failures: fails[fails.length - 1] ?? 0,
      skipped: 0,
    }
  }
  const vitest = countMatches(output, /Tests\s+(\d+)\s+passed/gis)
  if (vitest.length > 0) {
    const fails = countMatches(output, /Tests[^.\n]*?(\d+)\s+failed/gis)
    return {
      passes: vitest[vitest.length - 1]!,
      failures: fails[fails.length - 1] ?? 0,
      skipped: 0,
    }
  }

  // Pytest summary: "=== 2 passed in 0.10s ===" / "1 failed, 2 passed".
  const pytestPass = countMatches(output, /(\d+)\s+passed\b/gis)
  const pytestFail = countMatches(output, /(\d+)\s+failed\b/gis)
  const pytestSkip = countMatches(output, /(\d+)\s+skipped\b/gis)
  if (pytestPass.length > 0 || pytestFail.length > 0) {
    return {
      passes: pytestPass[pytestPass.length - 1] ?? 0,
      failures: pytestFail[pytestFail.length - 1] ?? 0,
      skipped: pytestSkip[pytestSkip.length - 1] ?? 0,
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
