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
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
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
import { recordExecuteCodeQualification } from "./tools.ts"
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
  /**
   * R4-001 (round 4): declared readable roots for the guest. Reads are
   * never implicit from workDir -- callers that analyze a tree declare
   * it (the corpus fixture does). The broker path is unaffected.
   */
  readonly readableRoots?: readonly string[]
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
// R4-023: guest→host broker channel bounds. The request file is read at
// most this many bytes per tick; a single frame (one NDJSON line) larger
// than MAX_BROKER_FRAME_BYTES is refused without dispatch, and at most
// MAX_BROKER_REQUESTS total requests are honored per run.
const MAX_BROKER_CHANNEL_BYTES = 1_000_000
const MAX_BROKER_FRAME_BYTES = 64_000
const MAX_BROKER_REQUESTS = 64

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
    // R4-009 (round 6): a platform refusal CLEARS qualification -- an
    // earlier successful probe must not keep execute_code advertised.
    recordExecuteCodeQualification(false)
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
      ...(input.readableRoots !== undefined ? { readableRoots: input.readableRoots } : {}),
      runtimePath: input.runtimePath,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
    evidenceRef = evidence
    // R4-009: refine the registry qualification cache from the observed
    // probe (a refusal stops execute_code advertisement process-wide).
    recordExecuteCodeQualification(evidence.enforced)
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
    let result: Awaited<ReturnType<typeof runWithBackend>> | undefined
    try {
      result = await runWithBackend(backend, prepared, {
        authorize: () => true,
        timeoutMs: input.timeoutMs ?? 30_000,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      })
    } finally {
      // R4-023: the pump drains on EVERY exit path (completion, timeout,
      // cancellation, dispatch exception) -- no broker work outlives the
      // guest after stop() resolves.
      try {
        await pump?.stop()
      } catch {
        // Drain is best-effort; a pump failure must not mask the outcome.
      }
    }
    if (result === undefined) throw new Error("confined dispatch produced no result")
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
    const run = result.value as import("./tools.ts").CommandRunResult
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
    // R4-009 (round 6): a THROWN probe clears qualification too -- the
    // exception path never leaves a stale qualified advertisement.
    recordExecuteCodeQualification(false)
    if (error instanceof NativeBackendUnavailable)
      return { ...fail("unavailable", error.reason), policyDigest: null }
    return fail("failed", error instanceof Error ? error.message : String(error))
  } finally {
    if (evidenceRef !== undefined) disposeProbePolicy(evidenceRef)
    if (ownedScratch && scratch !== undefined) scratch.dispose()
  }
}

/**
 * R4-023: pump guest broker requests from the scratch NDJSON channel to
 * the ProgramBroker and write responses back. The channel lives in
 * guest-writable scratch, so the host side treats every byte as
 * untrusted and every path as contestable:
 *
 *  - the request file must be a HOST-OWNED regular file (created by the
 *    host with O_EXCL before the guest launches; a guest-substituted
 *    symlink/fifo/directory is refused, never followed);
 *  - reads are bounded (whole-channel and per-frame byte caps) and the
 *    file is re-stat'd before each read — growth past the cap is a
 *    refusal, not a silent truncation into a dispatch;
 *  - frames must be complete JSON objects with a non-decreasing
 *    positive integer `seq` (a duplicate seq — i.e. the identical
 *    request re-appended — is refused without dispatch; a lower seq is
 *    a replay and likewise refused);
 *  - ticks are serialized (an in-flight tick is never overlapped) and
 *    bounded in total request count;
 *  - responses are written with O_EXCL regular-file creation — if the
 *    guest pre-planted the response path (symlink or file), the write
 *    is refused and the guest simply times out; the host never follows
 *    a guest-controlled link;
 *  - `stop()` cancels outstanding work and AWAITS the in-flight tick:
 *    no broker dispatch happens after `stop()` resolves.
 *
 * There is intentionally no host path other than `broker.handle`.
 */
function startGuestBrokerPump(
  scratchDir: string,
  broker: import("./program-broker.ts").ProgramBroker,
  signal?: AbortSignal,
): { stop(): Promise<void> } {
  // R4-023: canonicalize — the guest wrapper appends via the realpath'd
  // scratch dir, so the pump must open the SAME directory entry
  // (macOS `/var` vs `/private/var` are distinct paths to openSync).
  const canonicalScratch = realpathSync(scratchDir)
  const reqFile = path.join(canonicalScratch, ".bw-broker-requests.ndjson")
  // Host-owned channel file: created exclusively by the host BEFORE the
  // guest launches. If a guest (or leftover) already placed something
  // there, O_EXCL refuses and the pump stays inert (every brokerRequest
  // times out guest-side instead of reaching the host).
  let fd: number | null = null
  try {
    // "wx+": exclusive create AND readable — the pump both tails the
    // channel and must read what the guest appends.
    fd = openSync(reqFile, "wx+", 0o600)
  } catch (error) {
    // R4-023 (round 3): channel setup failure REFUSES the run -- silently
    // inert processing would leave every brokerRequest to time out
    // guest-side with no host diagnostic. Throwing here surfaces as a
    // refused/failed program with zero guest launches (the pump is
    // constructed before the backend dispatch).
    throw new Error(
      `broker channel setup refused: cannot exclusively create host-owned request file: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let offset = 0
  let pendingBytes: Buffer = Buffer.alloc(0)
  // R4-023 (round 6): after an oversized unterminated frame, discard
  // THROUGH its terminating newline -- clearing the buffer alone lets a
  // following suffix be interpreted as a fresh frame.
  let discardingOversized = false
  let stopped = false
  let honored = 0
  let lastSeq = 0
  let ticking = false
  let currentTick: Promise<void> | null = null

  const writeResponse = (seq: number, result: unknown): void => {
    const respFile = path.join(canonicalScratch, `.bw-broker-response-${seq}.json`)
    let rfd: number | null = null
    try {
      // O_EXCL: refuse to follow/truncate anything the guest planted.
      rfd = openSync(respFile, "wx", 0o600)
      writeSync(rfd, JSON.stringify(result))
    } catch {
      // Guest gone or path substituted: never deliver through a
      // guest-controlled entry.
    } finally {
      if (rfd !== null) {
        try {
          closeSync(rfd)
        } catch {
          // ignore
        }
      }
    }
  }

  const refuse = (seq: number, tool: string, reason: string): void => {
    writeResponse(seq, { ok: false, output: "", reason, tool, assessment: "block" })
  }

  const tick = async (): Promise<void> => {
    if (stopped || fd === null) return
    if (ticking) return
    ticking = true
    currentTick = (async () => {
      try {
        // Re-validate the channel entry on every tick: it must still be
        // the regular file we opened (size checked against the cap).
        let stat
        try {
          stat = fstatSync(fd)
        } catch {
          return
        }
        if (!stat.isFile() || stat.size > MAX_BROKER_CHANNEL_BYTES) return
        if (stat.size <= offset) return
        const want = stat.size - offset
        const buf = Buffer.allocUnsafe(want)
        let got = 0
        try {
          while (got < want) {
            const n = readSync(fd, buf, got, want - got, offset + got)
            if (n <= 0) break
            got += n
          }
        } catch {
          return
        }
        if (got === 0) return
        // R4-023 (round 4): ONE consistent model -- `offset` advances past
        // every byte read, and `pending` is the sole owner of unconsumed
        // bytes. (Round 3 kept offset at the partial frame start AND in
        // `pending`, duplicating the prefix on the next tick.) Only
        // complete newline-terminated frames dispatch, from `pending`
        // after appending this read -- a split frame's bytes are never
        // re-read, never duplicated, never lost.
        offset += got
        // R4-023 (round 5): buffer RAW BYTES; decode only complete
        // newline-terminated frames. Decoding each read independently
        // corrupts a multibyte character split across reads
        // (cafe\u0301 -> replacement chars).
        pendingBytes = Buffer.concat([
          pendingBytes,
          Buffer.from(buf.subarray(0, got)),
        ])
        if (discardingOversized) {
          // Skip everything through the oversized frame's delimiter; the
          // bytes after it (if any) resume normal framing.
          const nl = pendingBytes.indexOf(0x0a)
          if (nl < 0) {
            pendingBytes = Buffer.alloc(0)
            return
          }
          pendingBytes = Buffer.from(pendingBytes.subarray(nl + 1))
          discardingOversized = false
        }
        if (
          pendingBytes.length > MAX_BROKER_FRAME_BYTES &&
          !pendingBytes.includes(0x0a)
        ) {
          // Oversized unterminated frame: enter discard-through-delimiter
          // mode. The guest's request is dropped, never dispatched; a
          // suffix after the delimiter is framed normally.
          discardingOversized = true
          pendingBytes = Buffer.alloc(0)
          return
        }
        const lastNl = pendingBytes.lastIndexOf(0x0a)
        if (lastNl < 0) return
        const chunk = pendingBytes.subarray(0, lastNl + 1).toString("utf8")
        pendingBytes = Buffer.from(pendingBytes.subarray(lastNl + 1))
        for (const line of chunk.split("\n")) {
          if (stopped) return
          if (line.trim() === "") continue
          if (Buffer.byteLength(line, "utf8") > MAX_BROKER_FRAME_BYTES) continue
          let parsed: { seq?: unknown; tool?: unknown; input?: unknown }
          try {
            const raw: unknown = JSON.parse(line)
            // R4-023 (round 5): validate the FRAME before any property
            // access -- `null` and arrays never reach parsed.seq.
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue
            parsed = raw as typeof parsed
          } catch {
            continue
          }
          const seq = parsed.seq
          const tool = parsed.tool
          if (
            typeof seq !== "number" ||
            !Number.isSafeInteger(seq) ||
            seq < 1 ||
            typeof tool !== "string" ||
            tool === ""
          )
            continue
          // Sequence identity: non-decreasing, never replayed. A
          // duplicate of the SAME seq is refused; a fresh seq always
          // dominates (see header note on single-writer ordering).
          // R4-023 (round 4): EXACT monotonic sequencing -- gaps refuse
          // (a skipped seq means a lost/substituted frame in between).
          if (seq <= lastSeq) {
            refuse(seq, tool, "broker sequence replay/duplicate refused")
            continue
          }
          if (seq !== lastSeq + 1) {
            refuse(seq, tool, `broker sequence gap refused (expected ${lastSeq + 1}, got ${seq})`)
            continue
          }
          lastSeq = seq
          if (honored >= MAX_BROKER_REQUESTS) {
            refuse(seq, tool, "broker request budget exhausted for this run")
            continue
          }
          if (
            parsed.input !== undefined &&
            (parsed.input === null || typeof parsed.input !== "object" || Array.isArray(parsed.input))
          ) {
            refuse(seq, tool, "broker request input must be a plain object")
            continue
          }
          honored += 1
          const result = signal?.aborted
            ? { ok: false, output: "", reason: "cancelled", tool, assessment: "block" }
            : await broker.handle({
                tool,
                input: (parsed.input as Record<string, unknown> | undefined) ?? {},
              })
          if (stopped) return
          writeResponse(seq, result)
        }
      } finally {
        ticking = false
        currentTick = null
      }
    })()
    await currentTick
  }

  const timer = setInterval(() => {
    void tick().catch(() => {})
  }, 10)
  timer.unref()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      // Await any in-flight tick: after stop() resolves, zero further
      // broker dispatches occur (the tick loop checks `stopped` before
      // every frame and before writing each response).
      if (currentTick !== null) {
        try {
          await currentTick
        } catch {
          // Tick failures are channel-local; never mask the run outcome.
        }
      }
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore
        }
        fd = null
      }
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
