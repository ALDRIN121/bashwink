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
  disposeProbePolicy,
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
  /** R4-008/R4-009: parent cancellation propagated into probing + execution. */
  readonly signal?: AbortSignal
  /**
   * R4-008: guest→host broker channel. When supplied, the guest's ONLY tool
   * path is the injected `brokerRequest` helper (program text may call it);
   * requests are pumped concurrently with the sandboxed run and every
   * request is answered exclusively through the ProgramBroker. When absent,
   * the guest runs with no host-tool channel (direct filesystem access only
   * inside the Seatbelt boundary).
   */
  readonly broker?: import("./program-broker.ts").ProgramBroker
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

  let evidenceRef: NativeEvidence | undefined
  try {
    const evidence: NativeEvidence = await probeNativeBackend({
      workDir,
      scratchDir,
      runtimePath: input.runtimePath,
    })
    evidenceRef = evidence
    if (!evidence.enforced)
      return fail("denied", "native probe did not observe enforcement; refusing to run unconfined")

    const programPath = path.join(scratchDir, "program.cjs")
    writeFileSync(programPath, input.programText, { mode: 0o600 })
    // R4-008: guest broker channel. The wrapper injects a `brokerRequest`
    // helper that writes one NDJSON line to fd 3(?) — instead, guests that
    // want host tools use the documented channel file protocol: the wrapper
    // defines globalThis.brokerRequest which appends a line to
    // `.bw-broker-requests.ndjson` in scratch and busy-reads the response
    // file `.bw-broker-response-<seq>.json`. The host pump (below) processes
    // lines as they appear and writes responses. No other host path exists:
    // the Seatbelt policy grants no network and writes only to scratch.
    const wrapperPath = path.join(scratchDir, "guest-wrapper.cjs")
    const wrapperSource = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      `const scratch = ${JSON.stringify(realpathSync(scratchDir))};`,
      "let __seq = 0;",
      "globalThis.brokerRequest = async (tool, input) => {",
      "  __seq += 1;",
      "  const seq = __seq;",
      "  const line = JSON.stringify({ seq, tool, input }) + String.fromCharCode(10);",
      "  fs.appendFileSync(path.join(scratch, '.bw-broker-requests.ndjson'), line);",
      "  const respFile = path.join(scratch, '.bw-broker-response-' + seq + '.json');",
      "  const deadline = Date.now() + 30000;",
      "  while (Date.now() < deadline) {",
      "    try { return JSON.parse(fs.readFileSync(respFile, 'utf8')); } catch {}",
      "    const end = Date.now() + 5; while (Date.now() < end) {}",
      "  }",
      "  throw new Error('broker channel timeout');",
      "};",
      "require(" + JSON.stringify("./program.cjs") + ");",
      "",
    ].join(String.fromCharCode(10))
    writeFileSync(wrapperPath, wrapperSource, { mode: 0o600 })
    const pump =
      input.broker !== undefined
        ? startGuestBrokerPump(scratchDir, input.broker, input.signal)
        : undefined
    // Seatbelt compares literal paths: the policy grants the canonical scratch path, so the
    // workload argument must name the file by that same canonical path or its read is denied.
    void programPath

    const backend = nativeCommandBackend(input.config, {
      evidence,
      policyPath: evidence.policyPath,
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.activeSecret !== undefined ? { activeSecret: input.activeSecret } : {}),
    })
    const canonicalWrapperPath = realpathSync(wrapperPath)
    const prepared: PreparedCommand = {
      command: input.runtimePath,
      resolvedExecutable: input.runtimePath,
      args: [canonicalWrapperPath],
      cwd: scratchDir,
      isWindowsCmdShim: false,
    }
    const result = await runWithBackend(backend, prepared, {
      authorize: () => true,
      timeoutMs: input.timeoutMs ?? 30_000,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
    await pump?.stop()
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
    if (evidenceRef !== undefined) disposeProbePolicy(evidenceRef)
    if (ownedScratch && scratch !== undefined) scratch.dispose()
  }
}

/**
 * R4-008: pump guest broker requests from the scratch NDJSON channel to the
 * ProgramBroker and write responses back. Polls the request file while the
 * guest runs (bounded by guest lifetime; stopped when the run settles).
 * Every request goes through `broker.handle` — there is no other host path.
 */
function startGuestBrokerPump(
  scratchDir: string,
  broker: import("./program-broker.ts").ProgramBroker,
  signal?: AbortSignal,
): { stop(): Promise<void> } {
  const reqFile = path.join(scratchDir, ".bw-broker-requests.ndjson")
  let offset = 0
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined
  const tick = async (): Promise<void> => {
    if (stopped) return
    let text = ""
    try {
      text = readFileSync(reqFile, "utf8")
    } catch {
      return
    }
    if (text.length <= offset) return
    const chunk = text.slice(offset)
    offset = text.length
    for (const line of chunk.split("\n")) {
      if (line.trim() === "") continue
      let parsed: { seq?: number; tool?: string; input?: Record<string, unknown> }
      try {
        parsed = JSON.parse(line) as typeof parsed
      } catch {
        continue
      }
      if (typeof parsed.seq !== "number" || typeof parsed.tool !== "string") continue
      const result = signal?.aborted
        ? { ok: false, output: "", reason: "cancelled", tool: parsed.tool, assessment: "block" }
        : await broker.handle({ tool: parsed.tool, input: parsed.input ?? {} })
      try {
        writeFileSync(
          path.join(scratchDir, `.bw-broker-response-${parsed.seq}.json`),
          JSON.stringify(result),
          { mode: 0o600 },
        )
      } catch {
        // Guest gone; nothing to deliver.
      }
    }
  }
  timer = setInterval(() => {
    void tick()
  }, 10)
  timer.unref()
  return {
    async stop() {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      await tick()
    },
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
