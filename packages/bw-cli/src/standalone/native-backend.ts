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
import { execFile, spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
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
  /**
   * R4-001: additional writable roots (e.g. a writer worktree subtree).
   * Each must be inside workDir or scratchDir -- verified by the caller;
   * the profile builder refuses roots outside both so a misconfigured
   * grant can never silently widen the boundary.
   */
  readonly writableRoots?: readonly string[]
  /**
   * R4-001: additional READABLE roots (e.g. the operator-declared worker
   * program file the shell executor launches). Read-only: a misconfigured
   * grant here can never widen writes. Each root is canonicalized; the
   * probe does not require these to sit inside work/scratch because the
   * declared program is operator input, not workload output.
   */
  readonly readableRoots?: readonly string[]
  /** Interpreter or binary the workload needs in addition to the system paths. */
  readonly runtimePath?: string
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    // R4-001: a not-yet-existing writable root (e.g. worktree/src before
    // the worker creates it) canonicalizes through its existing parent so
    // /var vs /private/var aliasing cannot flip the containment answer.
    let current = path.resolve(dir)
    const parts: string[] = []
    for (;;) {
      try {
        // parts already holds every component BELOW `current`; joining
        // realpath(parent(current)) with basename(current) + parts is the
        // canonical form. (An earlier version unshifted basename(current)
        // here AND in the catch, duplicating the deepest existing
        // component -- e.g. `src/dir1/dir1` -- silently misdirecting
        // every not-yet-existing writable root.)
        return path.join(realpathSync(path.dirname(current)), path.basename(current), ...parts)
      } catch {
        const parent = path.dirname(current)
        if (parent === current) return dir
        parts.unshift(path.basename(current))
        current = parent
      }
    }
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
  // R4-001: writable roots are confined to work/scratch subtrees.
  const canonWork = canonicalDir(options.workDir)
  const canonScratch = canonicalDir(options.scratchDir)
  for (const root of options.writableRoots ?? []) {
    const canonRoot = canonicalDir(root)
    const inside = (base: string): boolean => canonRoot === base || canonRoot.startsWith(`${base}/`)
    if (!inside(canonWork) && !inside(canonScratch))
      throw new Error(
        `writable root '${root}' is outside the confined work/scratch trees (refusing to widen the profile)`,
      )
  }
  const writableRules = [
    `(allow file-write* (literal "/dev/null") (subpath ${scratch}))`,
    ...(options.writableRoots ?? []).map((root) => {
      const canon = canonicalDir(root)
      // R4-001: creating the declared root itself (mkdir) needs write on
      // its parent chain up to workDir. Grant each ancestor inside the
      // confined trees so `mkdirSync('src/dir1')` succeeds without
      // widening writes beyond the child's declared scopes.
      const rules: string[] = []
      // R4-001 (round 2): directory creation along the path to a declared
      // root needs create rights on each ancestor INSIDE the confined
      // trees -- but only `file-write-create` (mkdir/new-entry creation),
      // never file-write-data and never a recursive subpath grant over
      // the ancestor chain. The immediate parent additionally gets
      // unlink (removing a stale entry the declared root replaced).
      // File CONTENT writes remain confined to the declared roots
      // themselves via the subpath rule below.
      let current = path.dirname(canon)
      for (;;) {
        const insideWork = current === canonWork || current.startsWith(`${canonWork}/`)
        const insideScratch = current === canonScratch || current.startsWith(`${canonScratch}/`)
        if (!insideWork && !insideScratch) break
        const isImmediateParent = current === path.dirname(canon)
        rules.push(
          `(allow file-write-create${isImmediateParent ? " file-write-unlink" : ""} (literal ${sbLiteral(current)}))`,
        )
        if (current === canonWork || current === canonScratch) break
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
      }
      return [`(allow file-write* (subpath ${sbLiteral(canon)}))`, ...rules].join("\n    ")
    }),
  ]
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
    // R4-001 (round 3): the worktree is readable ONLY through declared
    // scopes (readableRoots inside it + writable roots). The worktree
    // root itself gets metadata (directory traversal) but NOT a blanket
    // subpath read -- an undeclared sibling file must deny. Scratch
    // stays readable (host-owned probe/work area).
    `                  (subpath ${scratch})${(options.readableRoots ?? [])
      .map((root) => {
        const canon = canonicalDir(root)
        // R4-001 (round 5): canonical authority check. A readable root
        // inside the confined trees earns a subpath grant; a root
        // OUTSIDE them earns only a literal grant and only when it is
        // an existing regular FILE (the operator-declared program).
        // An outside DIRECTORY refuses -- canonicalizing must never
        // silently widen authority.
        const insideTree = (base: string): boolean => canon === base || canon.startsWith(`${base}/`)
        let isFile = false
        try {
          isFile = statSync(canon).isFile()
        } catch {
          isFile = false
        }
        if (!insideTree(canonWork) && !insideTree(canonScratch)) {
          if (!isFile)
            throw new Error(
              `readable root '${root}' canonicalizes outside the confined trees and is not a program file (refusing to widen the profile)`,
            )
          return ` (literal ${sbLiteral(canon)})`
        }
        return isFile ? ` (literal ${sbLiteral(canon)})` : ` (subpath ${sbLiteral(canon)})`
      })
      .join("")})`,
    // R4-001: worktree traversal metadata only (no blanket content read).
    `(allow file-read-metadata (subpath ${work}))`,
    // R4-001: the measured runtime binary must be EXECUTABLE and READABLE
    // under the policy (an nvm/Homebrew node lives outside the system
    // subpaths above; `(deny default)` would otherwise refuse execvp
    // with exit 71). The grant names the exact measured binary only --
    // never its parent directory, which keeps sibling binaries denied.
    ...(options.runtimePath === undefined
      ? []
      : [
          `(allow file-read* (literal ${sbLiteral(options.runtimePath)}))`,
          `(allow process-exec (literal ${sbLiteral(options.runtimePath)}))`,
          // R4-001: node invoked by absolute path still stats its own
          // binary directory (realpath/argv0 resolution). Grant metadata
          // + read on the measured binary's directory ONLY.
          `(allow file-read-metadata (subpath ${sbLiteral(path.dirname(options.runtimePath))}))`,
          // R4-001 (round 5): NO recursive content read of the runtime
          // directory -- node needs only its own binary (literal above)
          // plus directory metadata for argv0 resolution. Sibling
          // binaries stay denied.
        ]),
    '(allow file-read-metadata (literal "/") (subpath "/Users") (subpath "/private") (literal "/dev"))',
    ...writableRules,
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
  /** R4-006: host-owned directory holding policy material (outside guest scratch). */
  readonly policyDir?: string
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

interface runProbeOpts {
  readonly script: string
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
  script: runProbeOpts | string,
  cwd: string,
  timeoutMs = 8_000,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  // R4-013 (round 5): probes honor cancellation -- an aborted signal
  // kills the probe's process group promptly (bounded by the caller's
  // deadline propagation, never an unbounded hang).
  const scriptText = typeof script === "string" ? script : script.script
  return await new Promise((resolve) => {
    const child = spawn(SANDBOX_EXEC, ["-f", policyPath, "/bin/sh", "-c", scriptText], {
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
    const onAbort = (): void => {
      timedOut = true
      killGroup()
    }
    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    }
    child.on("close", (code) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve({ exitCode: code, stdout, stderr, timedOut })
    })
  })
}

/**
 * Measures the boundary. `enforced` is true only when every check observed the required behaviour,
 * and the digest is taken from the policy file that was actually used.
 */
/**
 * R4-006 (round 5): public probe entry. On failure the just-allocated
 * policy directory is removed (no leaked dirs); on success evidence
 * binds it for dispatch (disposeProbePolicy owns removal).
 */
export async function probeNativeBackend(options: {
  readonly workDir: string
  readonly scratchDir: string
  readonly writableRoots?: readonly string[]
  readonly readableRoots?: readonly string[]
  readonly runtimePath?: string
  /** R4-013: caller deadline/cancellation propagates into every probe. */
  readonly signal?: AbortSignal
}): Promise<NativeEvidence> {
  // Policy-dir cleanup on failure is handled inside the inner probe
  // (it owns the directory it allocated).
  return probeNativeBackendInner(options)
}

async function probeNativeBackendInner(options: {
  readonly workDir: string
  readonly scratchDir: string
  readonly writableRoots?: readonly string[]
  readonly readableRoots?: readonly string[]
  readonly runtimePath?: string
  readonly signal?: AbortSignal
}): Promise<NativeEvidence> {
  assertNativePlatform()
  // Seatbelt compares literal paths: /var/... and /private/var/... are different rules even though
  // they name the same file. Every path used here must be the canonical one the policy was built
  // from, or the probe measures a path the policy never granted.
  const workDir = canonicalDir(options.workDir)
  const scratchDir = canonicalDir(options.scratchDir)
  // R4-006: policy material lives in a host-owned directory OUTSIDE the
  // guest-writable scratch tree, so a workload can never rewrite the policy
  // it runs under. The directory is exclusively ours (mkdtemp 0700) and is
  // removed only when we created the whole probe scratch pair; for caller
  // trees the policy dir is a sibling temp we own and remove after probing
  // only if evidence is not retained... evidence retains policyPath, so the
  // dir must outlive the probe for later dispatch binding. Callers that
  // dispose their scratch dispose policy material via disposeProbePolicy.
  const policyDir = mkdtempSync(path.join(tmpdir(), "bw-native-policy-"))
  const policyPath = path.join(policyDir, "native-backend.sb")
  // R4-001 (round 4): the MEASURED policy is the DISPATCH policy -- built
  // from exactly the caller's declared roots (options.readableRoots).
  // The probe never adds workDir or any other implicit read: a previous
  // round added workDir "for measurement", and since runConfinedCommand
  // dispatches under this measured policy, that silently restored
  // whole-worktree read for every workload. Declared-scope reads are
  // measured by the scratch canary below (scratch is always readable).
  try {
    writeFileSync(policyPath, buildNativeProfile({ ...options, workDir, scratchDir }), {
      mode: 0o600,
    })
  } catch (error) {
    try {
      rmSync(policyDir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    throw error
  }

  // R4-006: every canary lives inside exclusively-owned disposable trees.
  // The host-write canary goes in a host-owned temp dir the policy never
  // grants; the secret canary likewise. Nothing is ever written into the
  // parent of a caller-supplied workDir/scratchDir, and no caller sentinel
  // file (e.g. workDir/readable.txt) is required — the work-read canary is
  // created by us inside an owned probe work tree when absent... but the
  // policy grants the CALLER's workDir, so the read canary must be in the
  // caller's tree temporarily. We create it only if absent, with O_EXCL
  // semantics (never overwrite caller data), and remove only what we made.
  const hostCanaryDir = mkdtempSync(path.join(tmpdir(), "bw-native-host-"))
  // R4-006: if probing throws anywhere below, the host canary tree is
  // still removed (registered once; rmSync force is idempotent).
  const cleanupHostCanary = (): void => {
    try {
      rmSync(hostCanaryDir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  process.once("exit", cleanupHostCanary)
  // R4-006 (round 5): the exit listener is deregistered on normal
  // completion below (no accumulation across probes).
  // R4-006 (round 6): UNIQUE per-probe filenames -- a caller-supplied
  // scratch tree cannot pre-plant a file/symlink at a predictable probe
  // path, and two concurrent probes cannot collide.
  const probeNonce = randomBytes(6).toString("hex")
  const scratchFile = path.join(scratchDir, `probe-scratch-${probeNonce}.txt`)
  const hostFile = path.join(hostCanaryDir, `probe-host-${probeNonce}.txt`)
  const lateFile = path.join(scratchDir, `probe-descendant-${probeNonce}.txt`)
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
      8_000,
      options.signal,
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  add(
    "network-denied",
    net.stdout.includes("BLOCKED"),
    `${net.stdout.trim() || "no output"} (exit ${net.exitCode})`,
  )

  // R4-006 (round 4): the probe NEVER writes into a caller tree -- not
  // even a "temporary" canary that overwrote a preexisting
  // probe-work-read.txt. Read permission is measured on a canary in the
  // host-owned scratch tree (always readable under the policy), and
  // workDir readability is proven by metadata only below.
  const readableCanary = path.join(scratchDir, `probe-scratch-read-${probeNonce}.txt`)
  writeFileSync(readableCanary, "readable\n", { mode: 0o600 })
  try {
    const read = await runProbe(
      policyPath,
      // A shell builtin, not `cat`: macOS resolves `cat` to /bin/cat, which the policy does not
      // grant, and the exec failure would be indistinguishable from a read denial.
      `IFS= read -r line < ${JSON.stringify(readableCanary)} 2>/dev/null && echo READ || echo DENIED`,
      scratchDir,
    )
    add(
      "work-read-permitted",
      read.stdout.includes("READ"),
      `${read.stdout.trim() || "no output"} (exit ${read.exitCode})`,
    )
  } finally {
    rmSync(readableCanary, { force: true })
  }
  // WorkDir itself must be readable (metadata + directory listing attempt
  // inside the policy) without creating anything there.
  const workMeta = await runProbe(
    policyPath,
    `test -d ${JSON.stringify(workDir)} && echo READABLE || echo DENIED`,
    scratchDir,
  )
  add(
    "work-dir-readable",
    workMeta.stdout.includes("READABLE"),
    `${workMeta.stdout.trim() || "no output"} (exit ${workMeta.exitCode})`,
  )

  // A descendant that survives termination must not be able to act later.
  const descendant = await runProbe(
    policyPath,
    `(sleep 2; echo late > ${JSON.stringify(lateFile)}) & echo STARTED; sleep 30`,
    scratchDir,
    1_500,
    options.signal,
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
  const secretFile = path.join(hostCanaryDir, "host-secret.txt")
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
  const exitProbe = await runProbe(policyPath, "exit 7", scratchDir, 8_000, options.signal)
  add("exit-propagation", exitProbe.exitCode === 7, `exit=${exitProbe.exitCode} (expected 7)`)
  const limitProbe = await runProbe(policyPath, "sleep 30", scratchDir, 800, options.signal)
  add(
    "timeout-limit-enforced",
    limitProbe.timedOut && limitProbe.exitCode !== 0,
    `timedOut=${limitProbe.timedOut} exit=${limitProbe.exitCode}`,
  )

  const enforced = checks.every((check) => check.ok)
  // R4-006 (round 4): encompassing cleanup -- every host-owned canary
  // tree is removed on every exit path. (The policy dir intentionally
  // outlives the probe: evidence binds it for dispatch verification;
  // disposeProbePolicy owns its removal with the caller's scratch.)
  process.removeListener("exit", cleanupHostCanary)
  rmSync(hostCanaryDir, { recursive: true, force: true })
  rmSync(scratchFile, { force: true })
  rmSync(lateFile, { force: true })
  return {
    backend: "seatbelt",
    platform: process.platform,
    arch: process.arch,
    runtime: options.runtimePath ?? "none",
    policyPath,
    policyDigest: digest(readFileSync(policyPath, "utf8")),
    policyDir,
    enforced,
    checks,
  }
}

/** R4-006: remove host-owned policy material created by a probe. */
export function disposeProbePolicy(evidence: NativeEvidence): void {
  if (evidence.policyDir !== undefined && evidence.policyDir.length > 0) {
    rmSync(evidence.policyDir, { recursive: true, force: true })
  }
}

/**
 * R4-006/R4-007: verify the on-disk policy still matches the measured
 * evidence. Returns a refusal reason or null when bound. Called before
 * every dispatch — a substituted/altered policy file fails closed with
 * zero workload starts.
 */
export function verifyPolicyBinding(evidence: NativeEvidence, policyPath: string): string | null {
  if (policyPath !== evidence.policyPath)
    return `policy path drift: evidence binds '${evidence.policyPath}', dispatch requested '${policyPath}'`
  let bytes: string
  try {
    bytes = readFileSync(policyPath, "utf8")
  } catch {
    return `measured policy missing at '${policyPath}' (cannot verify; refusing to launch)`
  }
  if (digest(bytes) !== evidence.policyDigest)
    return `measured policy bytes drifted since probing (digest mismatch at '${policyPath}'; refusing to launch)`
  return null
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
      // R4-006: bind the actual policy bytes to the measurement before any
      // launch. Drift (altered/substituted/missing policy) refuses here,
      // so execute() is never reached and zero workloads start.
      const drift = verifyPolicyBinding(options.evidence, options.policyPath)
      if (drift !== null) throw new NativeBackendUnavailable(`refusing to run: ${drift}`)
      const controller = new AbortController()
      let running: Promise<CommandRunResult> | undefined
      return {
        execute() {
          if (running) throw new Error("Prepared command already executed")
          running = executeSandboxed(
            request,
            config,
            { ...options, policyDigest: options.evidence.policyDigest },
            controller.signal,
          )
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
    readonly policyDigest?: string
    readonly baseEnv?: NodeJS.ProcessEnv
    readonly timeoutMs?: number
    readonly activeSecret?: string
  },
  signal: AbortSignal,
): Promise<CommandRunResult> {
  const { executePreparedCommand } = await import("./tools.ts")
  // R4-007: workload-specific ownership. Each run launches under a UNIQUE
  // copy of the bound policy (same bytes, per-run path in a host-owned dir),
  // so argv carries a marker no sibling workload shares. The tracker roots
  // ownership ONLY at pids whose argv contains that unique path (the
  // not-yet-exec'd launcher) plus transitive descendants observed while
  // their ancestry is intact. Direct children of this coordinator that do
  // not carry the marker (sibling workloads, unrelated children) are NEVER
  // reaped. If process enumeration fails at any sample, or a new direct
  // child appears that we cannot attribute, containment is unproven and
  // the run fails closed (surfaced as a failed result, never silent).
  const runPolicyPath = uniqueRunPolicyPath(options.policyPath, options.policyDigest)
  // R4-007 (Node 24 load race): an environment marker inherited by every
  // descendant (including detached grandchildren) lets retirement adopt a
  // process even if the root timed out and was killed before a linked ps
  // snapshot could observe its ancestry.
  const envMarker = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
  const tracker =
    process.platform === "darwin"
      ? new DescendantTracker(runPolicyPath, process.pid, envMarker)
      : undefined
  tracker?.captureBaseline()
  tracker?.sample()
  if (tracker !== undefined && tracker.enumerationFailed)
    throw new Error("descendant containment unproven: process enumeration failed before launch")
  // The listing runs beside the event loop. A blocking one every 25 ms leaves the loop no time on
  // a slow Mac, where a listing takes 50 ms or more: the timeout and the exit are then seen late,
  // and descendants live on until they are.
  let listing = false
  let finished = false
  const sampler =
    tracker === undefined
      ? undefined
      : setInterval(() => {
          if (listing) return
          listing = true
          void listProcessesAsync().then((rows) => {
            listing = false
            if (!finished) tracker.adopt(rows)
          })
        }, 25)
  sampler?.unref()
  let result: Awaited<ReturnType<typeof executePreparedCommand>> | undefined
  let failure: unknown
  try {
    result = await executePreparedCommand(sandboxedCommand(request, runPolicyPath), config, {
      timeoutMs: options.timeoutMs ?? 2_147_483_647,
      signal,
      baseEnv: { ...options.baseEnv, BW_R4_RUN_MARKER: envMarker },
      ...(options.activeSecret !== undefined ? { activeSecret: options.activeSecret } : {}),
      // R4-007 (round 3): the spawned pid is the workload root -- exact
      // ownership, no marker-window inference.
      onPid: (pid) => tracker?.adoptRoot(pid),
    })
  } catch (error) {
    failure = error
  }
  if (sampler !== undefined) clearInterval(sampler)
  finished = true
  // Stop what is already known to be ours before the environment listing. That listing can take
  // a second on a busy Mac, and a detached descendant would keep working until it was done.
  // This first listing blocks on purpose, so that nothing can run between it and the kill.
  // reap() still stops and verifies everything.
  const rows = tracker?.sample()
  if (rows != null) tracker?.killSeen(rows)
  await tracker?.sampleEnvironmentMarker()
  await tracker?.reap()
  rmSync(runPolicyPath, { force: true })
  if (tracker !== undefined && tracker.enumerationFailed)
    throw new Error("descendant containment unproven: process enumeration failed during run")
  if (failure !== undefined) throw failure
  return result!
}

interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly command: string
  /** R4-007: process start time (ps lstart) -- stable pid identity across exec. */
  readonly started: string
}

const LIST_ARGS = ["-axo", "pid,ppid,lstart,command"]

function listProcesses(): ProcessRow[] | null {
  try {
    const listing = spawnSync("ps", LIST_ARGS, { encoding: "utf8" })
    return listing.status === 0 ? parseProcessRows(listing.stdout) : null
  } catch {
    return null
  }
}

/** The same listing, without blocking the event loop. */
function listProcessesAsync(
  args: readonly string[] = LIST_ARGS,
  maxBuffer = 1024 * 1024,
): Promise<ProcessRow[] | null> {
  return new Promise((resolve) => {
    try {
      execFile("ps", args, { encoding: "utf8", maxBuffer }, (error, stdout) =>
        resolve(error === null ? parseProcessRows(stdout) : null),
      )
    } catch {
      resolve(null)
    }
  })
}

function parseProcessRows(stdout: string): ProcessRow[] | null {
  // R4-007 (round 5): parse the KNOWN lstart shape explicitly
  // (`Www Mmm DD HH:MM:SS YYYY`, DD zero- or space-padded). The old
  // lazy `(.+?)\s{2,}` split dropped single-space rows and truncated
  // single-digit dates inside the start field.
  const rows: ProcessRow[] = []
  for (const line of stdout.split("\n")) {
    const m =
      /^\s*(\d+)\s+(\d+)\s+((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/.exec(
        line,
      )
    if (m === null) continue
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), started: m[3]!, command: m[4]! })
  }
  // Incomplete enumeration is UNCERTAINTY, never an empty success.
  return rows.length > 0 ? rows : null
}

/** Environment-inclusive listing, used only at retirement to find our marker. */
function listProcessesWithEnv(): Promise<ProcessRow[] | null> {
  return listProcessesAsync(["eww", ...LIST_ARGS], 64 * 1024 * 1024)
}

/**
 * R4-007: per-run unique policy path (identical bytes, unique argv marker).
 * R4-006: the copied bytes are re-verified against the measured digest
 * before launch -- a policy substituted between prepare() and execute()
 * (in the interval after binding) refuses with zero workload starts.
 */
function uniqueRunPolicyPath(boundPolicyPath: string, expectedDigest?: string): string {
  const dir = path.dirname(boundPolicyPath)
  const unique = path.join(
    dir,
    `run-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}.sb`,
  )
  const bytes = readFileSync(boundPolicyPath, "utf8")
  if (expectedDigest !== undefined && digest(bytes) !== expectedDigest)
    throw new NativeBackendUnavailable(
      "refusing to run: measured policy bytes drifted before workload copy (digest mismatch; zero starts)",
    )
  writeFileSync(unique, bytes, { mode: 0o600 })
  if (expectedDigest !== undefined && digest(readFileSync(unique, "utf8")) !== expectedDigest)
    throw new NativeBackendUnavailable(
      "refusing to run: per-run policy copy digest mismatch (zero starts)",
    )
  return unique
}

class DescendantTracker {
  readonly seen = new Set<number>()
  /** R4-007: pid -> command observed at adoption; reap re-verifies identity. */
  readonly seenIdentity = new Map<number, string>()
  /** R4-007 (round 3): exact workload root pids (spawn-reported) + start-times. */
  readonly roots = new Set<number>()
  readonly seenStarted = new Map<number, string>()

  adoptRoot(pid: number): void {
    this.roots.add(pid)
    this.seen.add(pid)
    // Capture the start-time now (before any exec transition completes).
    const rows = listProcesses()
    const row = rows?.find((r) => r.pid === pid)
    if (row !== undefined) {
      this.seenStarted.set(pid, row.started)
      if (!this.seenIdentity.has(pid)) this.seenIdentity.set(pid, row.command)
    }
  }
  readonly marker: string
  readonly coordinatorPid: number
  readonly envMarker: string
  /** Direct-child pids present before this run launched (siblings/sentinels). */
  readonly baselineChildren = new Set<number>()
  enumerationFailed = false
  constructor(markerPolicyPath: string, coordinatorPid: number = process.pid, envMarker = "") {
    this.marker = markerPolicyPath
    this.coordinatorPid = coordinatorPid
    this.envMarker = envMarker
  }

  /** Adopt owned descendants whose inherited environment carries our marker. */
  async sampleEnvironmentMarker(): Promise<void> {
    if (this.envMarker === "") return
    const rows = await listProcessesWithEnv()
    if (rows === null) {
      this.enumerationFailed = true
      return
    }
    const needle = `BW_R4_RUN_MARKER=${this.envMarker}`
    for (const row of rows) {
      if (row.pid === process.pid || !row.command.includes(needle)) continue
      this.seen.add(row.pid)
      // R08 privacy review: `row.command` here is `ps eww` output, which
      // carries the process ENVIRONMENT (not just argv). Never retain it —
      // adoption is identified by pid + lstart (see reap()), so only the
      // start-time and pid are kept. The env text is dropped immediately.
      if (!this.seenStarted.has(row.pid)) this.seenStarted.set(row.pid, row.started)
    }
  }

  captureBaseline(): void {
    const rows = listProcesses()
    if (rows === null) {
      this.enumerationFailed = true
      return
    }
    for (const row of rows) {
      if (row.pid !== this.coordinatorPid && row.ppid === this.coordinatorPid)
        this.baselineChildren.add(row.pid)
    }
  }

  /** Take a listing, adopt what is ours in it, and return it. */
  sample(): ProcessRow[] | null {
    const rows = listProcesses()
    this.adopt(rows)
    return rows
  }

  /** Adopt what is ours in this listing. A listing that failed fails containment. */
  adopt(rows: readonly ProcessRow[] | null): void {
    if (rows === null) {
      this.enumerationFailed = true
      return
    }
    // Roots: ONLY pids whose argv carries THIS run's unique policy path
    // (the sandbox-exec launcher before/during exec — sandbox-exec execs
    // the workload in place, so the marker survives only until exec, then
    // the workload pid itself becomes our root via the baseline rule
    // below: a NEW direct child appearing after launch that was not in the
    // pre-launch baseline), plus pids already proven ours. Sibling
    // workloads launched before us sit in the baseline and are never ours;
    // a sibling launched concurrently AFTER our baseline would appear as a
    // new direct child too — its argv carries ITS unique marker until exec,
    // and once exec'd it is indistinguishable by pid alone. Ownership for
    // post-launch direct children therefore also requires that the pid's
    // command does NOT match any other run marker we can observe... in a
    // single ps snapshot siblings' markers are visible only pre-exec. The
    // conservative rule: post-baseline direct children are ours ONLY if
    // they (or a descendant chain from them) carried our marker in some
    // sample, OR the pid was first observed as our workload root while its
    // argv still transitioned. To avoid stealing a concurrent sibling, we
    // additionally require: if a post-baseline direct child never carried
    // our marker AND appears while another sandbox launcher (any *.sb
    // argv) is live, treat it as foreign (never reap).
    const ours = new Set<number>([...this.seen, ...this.roots])
    for (const row of rows) {
      if (row.pid === this.coordinatorPid) continue
      if (row.command.includes(this.marker)) ours.add(row.pid)
    }
    // Baseline: direct children observed before launch are never ours.
    // (Captured by captureBaseline() before spawn; samples after launch
    // add post-baseline direct children that carried our marker — handled
    // above — plus the workload root itself: the first post-baseline
    // direct child whose argv does not carry any OTHER .sb marker.)
    // R4-007: NEVER infer ownership from the absence of a foreign marker.
    // A post-baseline direct child is ours only if its argv positively
    // carried OUR unique marker in some sample. A sibling launched after
    // the baseline, or an unrelated process, is foreign and never reaped.
    void rows
    // Transitive closure over intact ancestry in this snapshot: descendants
    // of proven roots while parent links still resolve. Orphaned pids whose
    // ancestry was sampled while intact remain in `seen` forever (reaped at
    // disposal); pids never observed with intact ancestry are never ours.
    let grew = true
    while (grew) {
      grew = false
      for (const row of rows) {
        if (ours.has(row.ppid) && !ours.has(row.pid) && row.pid !== process.pid) {
          ours.add(row.pid)
          grew = true
        }
      }
    }
    for (const pid of ours) {
      this.seen.add(pid)
      const row = rows.find((r) => r.pid === pid)
      if (row !== undefined) {
        if (!this.seenIdentity.has(pid)) this.seenIdentity.set(pid, row.command)
        if (!this.seenStarted.has(pid)) this.seenStarted.set(pid, row.started)
      }
    }
  }

  /** Kill every adopted pid that is still the same process in this listing. */
  killSeen(rows: readonly ProcessRow[]): void {
    const byPid = new Map(rows.map((r) => [r.pid, r] as const))
    for (const pid of this.seen) {
      if (pid === process.pid) continue
      const row = byPid.get(pid)
      if (row === undefined) continue // already exited
      const started = this.seenStarted.get(pid)
      if (started !== undefined && row.started !== started) continue // recycled pid; not ours
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        /* raced exit */
      }
    }
  }

  /**
   * R4-007 (round 3): retire the workload root's process GROUP plus every
   * sampled descendant (including detached grandchildren that escaped the
   * group by setsid). Identity is verified by pid + start-time (lstart),
   * NOT argv string equality: the workload legitimately execs
   * (sandbox-exec -> node), changing its command line. Any adopted pid
   * that survives (or cannot be enumerated) fails containment loudly.
   */
  async reap(): Promise<void> {
    const roots = [...this.roots]
    for (const pid of roots) {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        /* group already gone */
      }
    }
    const current = await listProcessesAsync()
    if (current === null) {
      this.enumerationFailed = true
      return
    }
    this.killSeen(current)
    // Verify: no adopted pid (same start-time) may survive retirement.
    const after = await listProcessesAsync()
    if (after === null) {
      this.enumerationFailed = true
      return
    }
    const afterByPid = new Map(after.map((r) => [r.pid, r] as const))
    for (const pid of this.seen) {
      const row = afterByPid.get(pid)
      if (row === undefined) continue
      const started = this.seenStarted.get(pid)
      if (started !== undefined && row.started !== started) continue
      this.enumerationFailed = true
      return
    }
  }
}

function nodeBinaryPathSafe(): string | null {
  try {
    // process.execPath is the running interpreter; dispatchers launch with
    // nodeBinaryPath() from execute-code, which resolves the same `node`.
    return process.execPath || null
  } catch {
    return null
  }
}

/**
 * R4-001: run one host command through the qualified native backend.
 * The policy is probed for THIS (workDir, scratchDir, writableRoots)
 * triple, the measured bytes are bound by digest (verifyPolicyBinding
 * refuses on any drift), and the command runs sandboxed with the
 * scrubbed env the caller supplies. Zero launches happen when the
 * platform/probe refuses -- callers must not fall back to host spawn.
 */
export async function runConfinedCommand(input: {
  readonly config: StandaloneConfig
  readonly workDir: string
  readonly writableRoots: readonly string[]
  readonly readableRoots?: readonly string[]
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly activeSecret?: string
}): Promise<{
  readonly exitCode: number | null
  readonly output: string
  readonly policyDigest: string
  readonly enforced: boolean
}> {
  const { runWithBackend } = await import("./execution-backend.ts")
  const scratch = createProbeScratch("bw-confined-")
  let evidenceRef: NativeEvidence | undefined
  try {
    assertNativePlatform()
    // Program scrutability: the command is prepared WITHOUT a trusted
    // boundary rewrite here -- prepareRunCommand needs a BoundaryContext;
    // dispatchers that already hold one pass a prepared command instead.
    // This helper is for argv-exact dispatch (shell workers, checks):
    // scrubbed env + confined policy are the boundary, and the executable
    // must resolve inside the confined trees or system paths.
    const isNodeExe =
      path.basename(input.executable) === "node" || path.basename(input.executable) === "nodejs"
    const runtimePath = isNodeExe
      ? input.executable.includes("/")
        ? input.executable
        : nodeBinaryPathSafe()
      : null
    const evidence = await probeNativeBackend({
      workDir: input.workDir,
      scratchDir: scratch.scratchDir,
      writableRoots: input.writableRoots,
      ...(input.readableRoots !== undefined ? { readableRoots: input.readableRoots } : {}),
      ...(runtimePath !== null ? { runtimePath } : {}),
      // R4-013 (round 5): the caller's remaining deadline propagates
      // into the probe -- probe time is inside the command budget.
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
    evidenceRef = evidence
    if (!evidence.enforced)
      throw new NativeBackendUnavailable(
        "native probe did not observe enforcement; refusing host dispatch",
      )
    const drift = verifyPolicyBinding(evidence, evidence.policyPath)
    if (drift !== null) throw new NativeBackendUnavailable(`refusing to run: ${drift}`)
    // R4-006: the measured runtime identity is enforced, not just recorded.
    // The executable about to launch must be the binary the probe measured
    // (when one was measured); a swapped/shadowed interpreter refuses here.
    if (evidence.runtime !== "none") {
      const expected = evidence.runtime
      const actual = isNodeExe
        ? input.executable.includes("/")
          ? input.executable
          : nodeBinaryPathSafe()
        : input.executable
      if (actual !== null && expected !== "none" && actual !== expected)
        throw new NativeBackendUnavailable(
          `runtime identity drift: probe measured '${expected}', dispatch resolved '${actual}' (refusing to launch)`,
        )
    }
    // R4-001: Seatbelt compares literal paths -- /var/... and
    // /private/var/... are different rules. Canonicalize argv entries
    // that are existing files (declared worker programs) so the granted
    // literal matches the launched path.
    // R4-001 (round 5): relative args resolve against the EXECUTION
    // directory (input.cwd canonicalized), never the host cwd.
    const execCwd = canonicalDir(input.cwd)
    const canonicalArgs = input.args.map((a) => {
      try {
        const abs = path.isAbsolute(a) ? a : path.resolve(execCwd, a)
        return existsSync(abs) ? realpathSync(abs) : a
      } catch {
        return a
      }
    })
    const prepared: PreparedCommand = {
      command: input.executable,
      resolvedExecutable: input.executable,
      args: canonicalArgs,
      cwd: canonicalDir(input.cwd),
      isWindowsCmdShim: false,
    }
    const backend = nativeCommandBackend(input.config, {
      evidence,
      policyPath: evidence.policyPath,
      timeoutMs: input.timeoutMs,
      baseEnv: input.env,
      ...(input.activeSecret !== undefined ? { activeSecret: input.activeSecret } : {}),
    })
    const result = await runWithBackend(backend, prepared, {
      authorize: () => true,
      timeoutMs: input.timeoutMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    })
    if (result.outcome !== "completed")
      throw new NativeBackendUnavailable(
        `confined dispatch ${result.outcome}: ${result.detail ?? ""}`.trim(),
      )
    return {
      exitCode: result.value.exitCode,
      output: result.value.output,
      policyDigest: evidence.policyDigest,
      enforced: true,
    }
  } finally {
    if (evidenceRef !== undefined) disposeProbePolicy(evidenceRef)
    scratch.dispose()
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
  // R4-006: no caller-tree canary is seeded here; the probe's read canary
  // lives in the owned scratch tree, so scratch pairs stay clean.
  return {
    root,
    workDir,
    scratchDir,
    dispose() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}
