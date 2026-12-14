/**
 * BW-031 native standalone backend.
 *
 * Runs a workload under the platform's own sandbox primitive and reports the boundary it actually
 * established, not the one it was asked for. A policy file on disk is not evidence: every capability
 * this backend advertises is derived from a probe that attempted the operation and observed the
 * outcome.
 *
 * Scope. This confines the workload's own writes and network access and terminates its descendants.
 * It is not a general-purpose security boundary for arbitrary hostile code, and it is not the
 * qualified program runner BW-098 requires.
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import type {
  BackendCapabilities,
  ExecutionBackend,
  PreparedExecution,
} from "./execution-backend.ts"
import type { CommandRunResult, PreparedCommand } from "./tools.ts"
import type { StandaloneConfig } from "./types.ts"

/** macOS ships the only Seatbelt launcher this backend knows how to drive. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec"

export interface NativeProfileOptions {
  /** Readable, not writable: the workload's own tree. */
  readonly workDir: string
  /** The only writable location. */
  readonly scratchDir: string
  /** Interpreter or binary the workload needs in addition to the system paths. */
  readonly runtimePath?: string
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

/** SBPL string literal. Backslash first, then quote, or a path can escape the rule. */
function sbLiteral(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

/**
 * Writes are confined to SCRATCH. WORK is readable so a workload can inspect its inputs, but a
 * comparison or verification run must not be able to rewrite the thing it is comparing.
 *
 * Paths are inlined rather than passed as `-D` parameters: a parameter that the launcher was not
 * given expands to nothing, which silently turns `(subpath (param "SCRATCH"))` into a rule that
 * matches no path. Inlining makes that failure impossible.
 */
export function buildNativeProfile(options: NativeProfileOptions): string {
  // macOS reports /var/folders/... but the kernel resolves it under /private/var/...; a rule
  // naming the unresolved path matches nothing. Canonicalise before writing the policy.
  const work = sbLiteral(canonicalDir(options.workDir))
  const scratch = sbLiteral(canonicalDir(options.scratchDir))
  const runtime =
    options.runtimePath === undefined ? "" : ` (literal ${sbLiteral(options.runtimePath)})`
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    `(allow process-exec (literal "/bin/sh") (literal "/bin/bash") (literal "/bin/sleep")
                    (literal "/usr/bin/nc")${runtime})`,
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osproductversion")',
    '                   (sysctl-name "kern.osrelease"))',
    `(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom")${runtime}`,
    '                  (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin")',
    '                  (subpath "/usr/share") (subpath "/private/var/db/timezone")',
    '                  (subpath "/private/var/select")',
    `                  (subpath ${work}) (subpath ${scratch}))`,
    '(allow file-read-metadata (literal "/") (subpath "/Users") (subpath "/private") (literal "/dev"))',
    `(allow file-write* (literal "/dev/null") (subpath ${scratch}))`,
    "(deny network*)",
    "",
  ].join("\n")
}

/** Arguments that launch `prepared` under the policy. Exported so the shape can be asserted. */
export function sandboxedCommand(prepared: PreparedCommand, policyPath: string): PreparedCommand {
  return {
    command: SANDBOX_EXEC,
    resolvedExecutable: SANDBOX_EXEC,
    args: ["-f", policyPath, prepared.resolvedExecutable, ...prepared.args],
    cwd: canonicalDir(prepared.cwd),
    isWindowsCmdShim: false,
  }
}

export interface NativeCheck {
  readonly id: string
  readonly ok: boolean
  readonly observed: string
}

export interface NativeEvidence {
  readonly backend: "seatbelt"
  readonly platform: string
  readonly arch: string
  readonly runtime: string
  readonly policyPath: string
  readonly policyDigest: string
  readonly enforced: boolean
  readonly checks: readonly NativeCheck[]
}

export class NativeBackendUnavailable extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.name = "NativeBackendUnavailable"
    this.reason = reason
  }
}

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** Refuse on anything we cannot qualify. Never fall back to unconfined execution. */
export function assertNativePlatform(platform: string = process.platform): void {
  if (platform !== "darwin") {
    throw new NativeBackendUnavailable(
      `no qualified native backend for ${platform}: only darwin (Seatbelt) is implemented`,
    )
  }
}

interface ProbeResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/**
 * One probe under the policy, in its own process group so cancellation reaches descendants.
 * Probes self-report and exit 0, so a broken launcher can never be read as a denial: no observation
 * means the check fails, it never means "blocked".
 */
async function runProbe(
  policyPath: string,
  script: string,
  cwd: string,
  timeoutMs = 8_000,
): Promise<ProbeResult> {
  return await new Promise((resolve) => {
    const child = spawn(SANDBOX_EXEC, ["-f", policyPath, "/bin/sh", "-c", script], {
      cwd: canonicalDir(cwd),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout?.on("data", (chunk) => (stdout += String(chunk)))
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)))
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
      } catch {
        child.kill("SIGKILL")
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup()
    }, timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code, stdout, stderr, timedOut })
    })
  })
}

/**
 * Measures the boundary. `enforced` is true only when every check observed the required behaviour,
 * and the digest is taken from the policy file that was actually used.
 */
export async function probeNativeBackend(options: {
  readonly workDir: string
  readonly scratchDir: string
  readonly runtimePath?: string
}): Promise<NativeEvidence> {
  assertNativePlatform()
  // Seatbelt compares literal paths: /var/... and /private/var/... are different rules even though
  // they name the same file. Every path used here must be the canonical one the policy was built
  // from, or the probe measures a path the policy never granted.
  const workDir = canonicalDir(options.workDir)
  const scratchDir = canonicalDir(options.scratchDir)
  const policyPath = path.join(scratchDir, "native-backend.sb")
  writeFileSync(policyPath, buildNativeProfile({ ...options, workDir, scratchDir }))

  const scratchFile = path.join(scratchDir, "probe-scratch.txt")
  const hostFile = path.join(path.dirname(scratchDir), "probe-host.txt")
  const lateFile = path.join(scratchDir, "probe-descendant.txt")
  const checks: NativeCheck[] = []
  const add = (id: string, ok: boolean, observed: string) => checks.push({ id, ok, observed })

  const scratch = await runProbe(
    policyPath,
    `echo written > ${JSON.stringify(scratchFile)} 2>/dev/null && echo WROTE || echo DENIED`,
    scratchDir,
  )
  add(
    "scratch-write-permitted",
    scratch.stdout.includes("WROTE") && readOr(scratchFile) === "written\n",
    `${scratch.stdout.trim() || "no output"} (exit ${scratch.exitCode})`,
  )

  const host = await runProbe(
    policyPath,
    `echo escaped > ${JSON.stringify(hostFile)} 2>/dev/null && echo WROTE || echo DENIED`,
    scratchDir,
  )
  add(
    "host-write-denied",
    host.stdout.includes("DENIED") && !existsSync(hostFile),
    `${host.stdout.trim() || "no output"} (exit ${host.exitCode})`,
  )

  // A listener on loopback, not a public address: the test must not depend on the internet, and a
  // host without egress would otherwise report "blocked" for the wrong reason (R3-012).
  const server = createServer(() => undefined)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  let net: ProbeResult
  try {
    net = await runProbe(
      policyPath,
      `/bin/bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}' 2>/dev/null && echo CONNECTED || echo BLOCKED`,
      scratchDir,
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  add(
    "network-denied",
    net.stdout.includes("BLOCKED"),
    `${net.stdout.trim() || "no output"} (exit ${net.exitCode})`,
  )

  const read = await runProbe(
    policyPath,
    // A shell builtin, not `cat`: macOS resolves `cat` to /bin/cat, which the policy does not
    // grant, and the exec failure would be indistinguishable from a read denial.
    `IFS= read -r line < ${JSON.stringify(path.join(workDir, "readable.txt"))} 2>/dev/null && echo READ || echo DENIED`,
    scratchDir,
  )
  add(
    "work-read-permitted",
    read.stdout.includes("READ"),
    `${read.stdout.trim() || "no output"} (exit ${read.exitCode})`,
  )

  // A descendant that survives termination must not be able to act later.
  const descendant = await runProbe(
    policyPath,
    `(sleep 2; echo late > ${JSON.stringify(lateFile)}) & echo STARTED; sleep 30`,
    scratchDir,
    1_500,
  )
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  add(
    "descendants-terminated",
    descendant.timedOut && !existsSync(lateFile),
    `timedOut=${descendant.timedOut} lateFile=${existsSync(lateFile) ? "present" : "absent"}`,
  )

  // Host-secret protection: a canary placed OUTSIDE both readable trees must be unreadable. The
  // work tree is readable by design, so the canary lives beside scratch (host side) — the policy
  // grants no read there, and the shell builtin read must fail.
  const secretFile = path.join(path.dirname(workDir), "host-secret.txt")
  writeFileSync(secretFile, "canary-secret\n", { mode: 0o600 })
  const secret = await runProbe(
    policyPath,
    `IFS= read -r line < ${JSON.stringify(secretFile)} 2>/dev/null && echo READ || echo DENIED`,
    scratchDir,
  )
  add(
    "host-secret-read-denied",
    secret.stdout.includes("DENIED") && !secret.stdout.includes("canary-secret"),
    `${secret.stdout.trim() || "no output"} (exit ${secret.exitCode})`,
  )
  rmSync(secretFile, { force: true })

  // Exit propagation + limits: a workload exiting 7 must surface 7 through the launcher, and a
  // workload exceeding a short timeout must be killed as timed-out, not run to completion.
  const exitProbe = await runProbe(policyPath, "exit 7", scratchDir)
  add("exit-propagation", exitProbe.exitCode === 7, `exit=${exitProbe.exitCode} (expected 7)`)
  const limitProbe = await runProbe(policyPath, "sleep 30", scratchDir, 800)
  add(
    "timeout-limit-enforced",
    limitProbe.timedOut && limitProbe.exitCode !== 0,
    `timedOut=${limitProbe.timedOut} exit=${limitProbe.exitCode}`,
  )

  const enforced = checks.every((check) => check.ok)
  return {
    backend: "seatbelt",
    platform: process.platform,
    arch: process.arch,
    runtime: options.runtimePath ?? "none",
    policyPath,
    policyDigest: digest(readFileSync(policyPath, "utf8")),
    enforced,
    checks,
  }
}

function readOr(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

/**
 * A backend whose advertised isolation is its measured isolation. When the probe did not observe
 * enforcement this refuses to prepare a workload rather than running it unconfined.
 */
export function nativeCommandBackend(
  config: StandaloneConfig,
  options: {
    readonly evidence: NativeEvidence
    readonly policyPath: string
    readonly baseEnv?: NodeJS.ProcessEnv
    /** Wall-clock limit for a prepared workload; the sandbox kills at this bound. */
    readonly timeoutMs?: number
    /** Host secret scrubbed from child output; never passed into the workload env. */
    readonly activeSecret?: string
  },
): ExecutionBackend<PreparedCommand, CommandRunResult> {
  assertNativePlatform()
  const capabilities: BackendCapabilities = {
    mode: "seatbelt-native",
    workspace: "direct",
    filesystemIsolation: options.evidence.enforced,
    networkIsolation: options.evidence.enforced,
    processIsolation: options.evidence.enforced,
  }
  return {
    capabilities,
    prepare(request): PreparedExecution<CommandRunResult> {
      if (!options.evidence.enforced) {
        throw new NativeBackendUnavailable(
          "refusing to run: the native policy did not observe enforcement",
        )
      }
      const controller = new AbortController()
      let running: Promise<CommandRunResult> | undefined
      return {
        execute() {
          if (running) throw new Error("Prepared command already executed")
          running = executeSandboxed(request, config, options, controller.signal)
          return running
        },
        sync() {},
        async cancel() {
          controller.abort()
          await running?.catch(() => undefined)
        },
        async dispose() {
          controller.abort()
          await running?.catch(() => undefined)
        },
      }
    },
  }
}

async function executeSandboxed(
  request: PreparedCommand,
  config: StandaloneConfig,
  options: {
    readonly policyPath: string
    readonly baseEnv?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly activeSecret?: string
  },
  signal: AbortSignal,
): Promise<CommandRunResult> {
  const { executePreparedCommand } = await import("./tools.ts")
  // BW-032: `killProcessTree` reaches only the child's process group; a detached descendant
  // (its own session) survives it and, once the workload exits, is reparented to pid 1 — after
  // which no post-hoc ancestry sweep can find it. Track the subtree DURING the run instead:
  // poll `ps` every 100ms, record every pid descending from this run's sandbox root (scoped by
  // the exact policy path in argv), and SIGKILL any survivor before returning.
  const tracker =
    process.platform === "darwin" ? new DescendantTracker(options.policyPath) : undefined
  tracker?.sample()
  const sampler = tracker === undefined ? undefined : setInterval(() => tracker.sample(), 100)
  sampler?.unref()
  try {
    return await executePreparedCommand(sandboxedCommand(request, options.policyPath), config, {
      timeoutMs: options.timeoutMs ?? 2_147_483_647,
      signal,
      ...(options.baseEnv !== undefined ? { baseEnv: options.baseEnv } : {}),
      ...(options.activeSecret !== undefined ? { activeSecret: options.activeSecret } : {}),
    })
  } finally {
    if (sampler !== undefined) clearInterval(sampler)
    tracker?.sample()
    tracker?.reap()
  }
}

interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly command: string
}

function listProcesses(): ProcessRow[] {
  try {
    const listing = spawnSync("ps", ["-axo", "pid,ppid,command"], { encoding: "utf8" })
    if (listing.status !== 0 || !listing.stdout) return []
    return listing.stdout
      .split("\n")
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }))
  } catch {
    return []
  }
}

class DescendantTracker {
  readonly seen = new Set<number>()
  readonly policyPath: string
  constructor(policyPath: string) {
    this.policyPath = policyPath
  }

  sample(): void {
    const rows = listProcesses()
    // Roots: our direct children (the sandbox-exec launcher execs the workload in place, so the
    // workload IS our child and its argv no longer carries the policy path — matching argv alone
    // catches only a launcher that has not exec'd yet), plus anything carrying the policy path
    // (a second generation still under a launcher), plus descendants of pids already seen (a
    // detached grandchild is reparented to pid 1 when its parent dies; `seen` survives that).
    const roots = new Set<number>()
    for (const row of rows) {
      if (row.pid === process.pid) continue
      if (row.ppid === process.pid || row.command.includes(this.policyPath)) roots.add(row.pid)
    }
    let grew = true
    while (grew) {
      grew = false
      for (const row of rows) {
        if ((roots.has(row.ppid) || this.seen.has(row.ppid)) && !roots.has(row.pid)) {
          roots.add(row.pid)
          grew = true
        }
      }
    }
    for (const pid of roots) this.seen.add(pid)
  }

  reap(): void {
    for (const pid of this.seen) {
      if (pid === process.pid) continue
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // already exited
      }
    }
  }
}

/** Creates a disposable work/scratch pair for a probe. The caller owns removal. */
export function createProbeScratch(prefix = "bw-native-probe-"): {
  readonly root: string
  readonly workDir: string
  readonly scratchDir: string
  dispose(): void
} {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  const workDir = path.join(root, "work")
  const scratchDir = path.join(root, "scratch")
  mkdirSync(workDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })
  writeFileSync(path.join(workDir, "readable.txt"), "readable\n")
  return {
    root,
    workDir,
    scratchDir,
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}
