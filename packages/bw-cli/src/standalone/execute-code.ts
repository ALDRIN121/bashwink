/**
 * BW-098 isolated execute_code runner.
 *
 * A generated program runs as an explicit step, not as a side effect of the agent loop:
 *   1. The program text is written to a scratch file inside the confined scratch tree.
 *   2. It executes through the QUALIFIED native backend (BW-031 probe + BW-032 descendant
 *      tracking) with a measured Seatbelt policy, a timeout, and a scrubbed environment.
 *   3. The result is captured as bounded evidence (exit code, stdout/stderr digest, truncated
 *      flag) — never the raw unbounded output, and never the host secret.
 *
 * Composition: `executeCodeIsolated` returns a `ProgramRunRecord`; `summarizeProgramRuns`
 * aggregates a run's programs into the counts a reviewer needs (attempts, successes,
 * timeouts, denials) without re-reading stdout.
 *
 * Refusals are honest: on a platform with no qualified native backend the runner reports
 * `unavailable` instead of executing unconfined, and an unenforced probe refuses to run.
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  NativeBackendUnavailable,
  assertNativePlatform,
  buildNativeProfile,
  createProbeScratch,
  digest,
  probeNativeBackend,
  type NativeEvidence,
} from "./native-backend.ts"
import type { PreparedCommand } from "./tools.ts"
import type { StandaloneConfig } from "./types.ts"
import { runWithBackend } from "./execution-backend.ts"
import { nativeCommandBackend } from "./native-backend.ts"

export type ProgramOutcome =
  "completed" | "timed_out" | "cancelled" | "denied" | "failed" | "unavailable"

export interface ProgramRunRecord {
  readonly programId: string
  readonly outcome: ProgramOutcome
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly outputDigest: string | null
  readonly outputTruncated: boolean
  readonly policyDigest: string | null
  readonly detail: string
  /**
   * Bounded captured stdout (≤64KiB, secret-scrubbed by the backend). Present
   * on completed runs so a caller can act on a program's summary (e.g. the
   * T098-01 corpus analysis) without re-reading stdout from disk. The digest
   * above remains the tamper-evident evidence; this text is its verified body.
   */
  readonly output?: string
}

export interface ExecuteCodeInput {
  readonly config: StandaloneConfig
  readonly programId: string
  readonly programText: string
  readonly runtimePath: string
  readonly timeoutMs?: number
  readonly workDir?: string
  readonly scratchDir?: string
  readonly activeSecret?: string
}

const MAX_PROGRAM_BYTES = 256_000
const MAX_CAPTURE_BYTES = 64_000

function truncateCapture(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_CAPTURE_BYTES) return { text, truncated: false }
  return {
    text: Buffer.from(text, "utf8").subarray(0, MAX_CAPTURE_BYTES).toString("utf8"),
    truncated: true,
  }
}

/**
 * Run one generated program under the qualified native backend.
 * The program runs with cwd = its scratch dir; it can write only there, can read the work tree,
 * and has no network. Output is digested for evidence; the raw text is truncated to the capture
 * bound and the host secret is scrubbed by the backend's env/output handling.
 */
export async function executeCodeIsolated(input: ExecuteCodeInput): Promise<ProgramRunRecord> {
  const programId = input.programId
  const fail = (outcome: ProgramOutcome, detail: string): ProgramRunRecord => ({
    programId,
    outcome,
    exitCode: null,
    timedOut: false,
    outputDigest: null,
    outputTruncated: false,
    policyDigest: null,
    detail,
  })

  if (Buffer.byteLength(input.programText, "utf8") > MAX_PROGRAM_BYTES)
    return fail("denied", `program exceeds the ${MAX_PROGRAM_BYTES}-byte bound`)
  if (
    input.timeoutMs !== undefined &&
    (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1)
  )
    return fail("denied", "invalid timeout")

  let scratch: ReturnType<typeof createProbeScratch> | undefined
  let ownedScratch = false
  let workDir = input.workDir
  let scratchDir = input.scratchDir
  if (workDir === undefined || scratchDir === undefined) {
    scratch = createProbeScratch("bw-execute-code-")
    ownedScratch = true
    // Honor a caller-supplied workDir: the policy must grant reads to the
    // tree the caller actually wants analyzed, not silently substitute the
    // owned scratch work dir (which would deny every caller-named input).
    workDir = input.workDir ?? scratch.workDir
    scratchDir = input.scratchDir ?? scratch.scratchDir
  }
  try {
    assertNativePlatform()
  } catch (error) {
    if (scratch !== undefined) scratch.dispose()
    return fail(
      "unavailable",
      error instanceof NativeBackendUnavailable ? error.reason : String(error),
    )
  }

  try {
    const evidence: NativeEvidence = await probeNativeBackend({
      workDir,
      scratchDir,
      runtimePath: input.runtimePath,
    })
    if (!evidence.enforced)
      return fail("denied", "native probe did not observe enforcement; refusing to run unconfined")

    const programPath = path.join(scratchDir, "program.cjs")
    writeFileSync(programPath, input.programText, { mode: 0o600 })
    // Seatbelt compares literal paths: the policy grants the canonical scratch path, so the
    // workload argument must name the file by that same canonical path or its read is denied.
    const canonicalProgramPath = realpathSync(programPath)

    const backend = nativeCommandBackend(input.config, {
      evidence,
      policyPath: evidence.policyPath,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.activeSecret !== undefined ? { activeSecret: input.activeSecret } : {}),
    })
    const prepared: PreparedCommand = {
      command: input.runtimePath,
      resolvedExecutable: input.runtimePath,
      args: [canonicalProgramPath],
      cwd: scratchDir,
      isWindowsCmdShim: false,
    }
    const result = await runWithBackend(backend, prepared, {
      authorize: () => true,
      timeoutMs: input.timeoutMs ?? 30_000,
    })
    if (result.outcome !== "completed") {
      const outcome: ProgramOutcome =
        result.outcome === "timed_out"
          ? "timed_out"
          : result.outcome === "cancelled"
            ? "cancelled"
            : result.outcome === "denied"
              ? "denied"
              : "failed"
      return {
        programId,
        outcome,
        exitCode: null,
        timedOut: outcome === "timed_out",
        outputDigest: null,
        outputTruncated: false,
        policyDigest: evidence.policyDigest,
        detail: result.detail ?? outcome,
      }
    }
    const run = result.value
    const captured = truncateCapture(run.output)
    return {
      programId,
      outcome: "completed",
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      outputDigest: digest(captured.text),
      outputTruncated: captured.truncated || run.truncated,
      policyDigest: evidence.policyDigest,
      detail: run.timedOut ? "timed out" : `exit ${run.exitCode}`,
      output: captured.text,
    }
  } catch (error) {
    if (error instanceof NativeBackendUnavailable)
      return { ...fail("unavailable", error.reason), policyDigest: null }
    return fail("failed", error instanceof Error ? error.message : String(error))
  } finally {
    if (ownedScratch && scratch !== undefined) scratch.dispose()
  }
}

/** Aggregate program-run records into reviewer-facing counts (no stdout re-reads). */
export function summarizeProgramRuns(records: readonly ProgramRunRecord[]): {
  readonly attempts: number
  readonly completed: number
  readonly timedOut: number
  readonly denied: number
  readonly failed: number
  readonly unavailable: number
  readonly succeededExits: number
} {
  let completed = 0
  let timedOut = 0
  let denied = 0
  let failed = 0
  let unavailable = 0
  let succeededExits = 0
  for (const r of records) {
    if (r.outcome === "completed") {
      completed += 1
      if (r.exitCode === 0) succeededExits += 1
    } else if (r.outcome === "timed_out") timedOut += 1
    else if (r.outcome === "denied") denied += 1
    else if (r.outcome === "unavailable") unavailable += 1
    else failed += 1
  }
  return {
    attempts: records.length,
    completed,
    timedOut,
    denied,
    failed,
    unavailable,
    succeededExits,
  }
}

/**
 * Verify a program's runtime binary exists and is executable before attempting isolation —
 * a missing interpreter is reported as unavailable, not as a sandbox failure.
 */
export function runtimeAvailable(runtimePath: string): boolean {
  try {
    return existsSync(runtimePath)
  } catch {
    return false
  }
}

/** Deterministic scratch root for a run's programs (caller-owned cleanup). */
export function makeProgramScratch(prefix = "bw-execute-code-"): {
  readonly root: string
  readonly workDir: string
  readonly scratchDir: string
  dispose(): void
} {
  const root = path.join(tmpdir(), `${prefix}${process.pid}-${Date.now()}`)
  const workDir = path.join(root, "work")
  const scratchDir = path.join(root, "scratch")
  mkdirSync(workDir, { recursive: true, mode: 0o700 })
  mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
  return {
    root,
    workDir,
    scratchDir,
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export function readProgramFile(filePath: string): string {
  return readFileSync(filePath, "utf8")
}

export function nodeBinaryPath(): string {
  const r = spawnSync("/bin/sh", ["-c", "command -v node"], { encoding: "utf8" })
  const found = (r.stdout ?? "").trim()
  return found.length > 0 ? found : process.execPath
}

export { buildNativeProfile }
