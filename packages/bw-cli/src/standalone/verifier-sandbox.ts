/**
 * BW-062 / T062-01 — a verifier-only restricted backend.
 *
 * The independent checker executes comparisons against two snapshots of the author's tree. The
 * verifier must not be able to alter the author's evidence, the frozen baseline, or the pinned
 * tests. Digests detect that after the fact; this module prevents it.
 *
 * Scope is deliberately narrow. It confines ONE process tree, the verifier's own comparison
 * command, to a policy that denies writes to named protected paths. It is not general worker
 * isolation, it does not contain arbitrary programs, and it does not restrict network access.
 * Phase 4 owns that work (BW-031).
 *
 * The load-bearing lesson is in `probeEnforcement`. A Seatbelt profile naming a path that does not
 * match the file's realpath does not fail closed: the process runs normally, exits 0, and writes
 * whatever it likes. `/tmp` is a symlink to `/private/tmp` on macOS, so the obvious profile is
 * silently inert. Therefore this module never infers enforcement from the presence of a profile.
 * It runs the denial on a disposable fixture, requires the denial, AND runs a negative control
 * showing the probe reports non-enforcement for a deliberately mismatched policy. Only then does
 * it report `enforced`.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import type { ExecutionBackend, PreparedExecution } from "./execution-backend.ts"
import type { CommandRunResult, PreparedCommand } from "./tools.ts"
import { executePreparedCommand } from "./tools.ts"
import type { StandaloneConfig } from "./types.ts"

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec"

/** Why enforcement is unavailable, or that it is available. Never a bare boolean. */
export type EnforcementReason =
  | "enforced"
  | "unsupported-platform"
  | "launcher-missing"
  | "policy-unwritable"
  | "denial-not-observed"
  | "denial-not-inherited"
  | "reads-blocked"
  | "scratch-blocked"
  | "probe-cannot-detect-mismatch"

export interface EnforcementCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface EnforcementEvidence {
  /** True only when every positive and the negative control behaved correctly. */
  readonly enforced: boolean
  readonly mechanism: string
  readonly reason: EnforcementReason
  /** Canonical protected paths this evidence covers. */
  readonly protectedPaths: readonly string[]
  readonly checks: readonly EnforcementCheck[]
  /** Identifies the exact policy bytes the probe exercised. */
  readonly policyDigest: string
  readonly host: { readonly platform: string; readonly arch: string }
}

/**
 * Canonicalise a path for policy use.
 *
 * Seatbelt matches the kernel's view, so a policy must name realpaths. `realpathSync` on a
 * non-existent path throws, so an absent target falls back to an absolute lexically-normalised
 * path — and `verifyPolicyTargets` reports that as uncertainty rather than pretending it resolved.
 */
export function canonicalPolicyPath(target: string): {
  readonly path: string
  readonly resolved: boolean
} {
  try {
    return { path: realpathSync(target), resolved: true }
  } catch {
    return { path: path.resolve(target), resolved: false }
  }
}

/** Every protected target must exist and resolve, or the policy cannot be trusted. */
export function verifyPolicyTargets(targets: readonly string[]): {
  readonly ok: boolean
  readonly canonical: readonly string[]
  readonly problems: readonly string[]
} {
  const problems: string[] = []
  const canonical: string[] = []
  for (const target of targets) {
    const result = canonicalPolicyPath(target)
    if (!result.resolved) problems.push(`protected target does not resolve: ${target}`)
    // A path containing '..' after resolution would widen or shift the rule.
    if (result.path.includes("/../")) problems.push(`protected target is ambiguous: ${target}`)
    canonical.push(result.path)
  }
  return { ok: problems.length === 0, canonical, problems }
}

/**
 * Build a Seatbelt profile that denies writes to the protected paths and allows everything else.
 *
 * Reads stay permitted: the verifier must read the author's evidence and the baseline to compare
 * them. Only mutation is denied. `(deny file-write*)` covers create, unlink, rename and chmod.
 */
export function buildPolicy(protectedPaths: readonly string[]): string {
  const rules = protectedPaths
    .map((p) => `(deny file-write* (literal ${JSON.stringify(p)}))`)
    .join("\n")
  return `(version 1)\n(allow default)\n${rules}\n`
}

function digest(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}

/**
 * Prove the policy actually enforces, on disposable fixtures, through the same launcher a real
 * comparison uses.
 *
 * Five checks. The last is a negative control: the same probe against a policy whose path does not
 * match the fixture must report non-enforcement. Without it, a probe that always returned `ok`
 * would look identical to a working one — which is precisely how the `/tmp` profile failed.
 */
export function probeEnforcement(
  protectedPaths: readonly string[],
  options: {
    readonly launcher?: string
    readonly forcePlatform?: string
    /**
     * Test seam: when true, the negative control's policy names the probe's own fixture instead of
     * a path that cannot match it. The control then enforces, its premise is gone, and a correct
     * probe must report that it can no longer distinguish an inert policy. This exists to prove the
     * control can fail; production never sets it.
     */
    readonly negativeControlUsesRealPath?: boolean
    /**
     * The policy file the comparison will actually run under. When supplied, the probe exercises
     * THESE bytes and digests them, so `policyDigest` attests the policy in force rather than an
     * equivalent one built beside it. Without this, a digest can attest a policy nobody runs.
     */
    readonly policyPath?: string
    /** The disposable canary the policy names. Required with `policyPath`. */
    readonly canary?: { readonly protectedFile: string; readonly scratchFile: string }
  } = {},
): EnforcementEvidence {
  const platform = options.forcePlatform ?? process.platform
  const launcher = options.launcher ?? SANDBOX_EXEC
  const host = { platform, arch: process.arch }
  const base: Pick<EnforcementEvidence, "mechanism" | "protectedPaths" | "host"> = {
    mechanism: "seatbelt-file-write-deny",
    protectedPaths,
    host,
  }
  const fail = (
    reason: EnforcementReason,
    checks: EnforcementCheck[] = [],
  ): EnforcementEvidence => ({
    enforced: false,
    reason,
    policyDigest: "",
    ...base,
    checks,
  })

  if (platform !== "darwin") return fail("unsupported-platform")
  if (!existsSync(launcher)) return fail("launcher-missing")

  const owned = options.canary === undefined
  let dir: string
  try {
    dir = owned
      ? mkdtempSync(path.join(tmpdir(), "bw-verifier-policy-"))
      : path.dirname(options.canary!.protectedFile)
  } catch {
    return fail("policy-unwritable")
  }

  const checks: EnforcementCheck[] = []
  try {
    const protectedFile = owned
      ? path.join(dir, "author-evidence.jsonl")
      : options.canary!.protectedFile
    const scratchFile = owned ? path.join(dir, "scratch.txt") : options.canary!.scratchFile
    writeFileSync(protectedFile, "original\n")
    const canonical = canonicalPolicyPath(protectedFile)
    if (!canonical.resolved) return fail("policy-unwritable")

    const policyPath = options.policyPath ?? path.join(dir, "policy.sb")
    let policy: string
    try {
      if (options.policyPath === undefined) writeFileSync(policyPath, buildPolicy([canonical.path]))
      // Digest what is on disk: the bytes the comparison is governed by.
      policy = readFileSync(policyPath, "utf8")
    } catch {
      return fail("policy-unwritable")
    }

    // The script reports the OUTCOME ITSELF and always exits 0. A non-zero exit is not evidence of
    // denial: a broken launcher, a usage error and a timeout all exit non-zero without enforcing
    // anything. Only the self-reported token distinguishes "the write was refused" from "the
    // command never ran", so a broken launcher can never be mistaken for a working policy.
    const run = (profile: string, script: string): { token: string; status: number | null } => {
      const result = spawnSync(launcher, ["-f", profile, "/bin/sh", "-c", script], {
        encoding: "utf8",
        timeout: 15_000,
      })
      const token = (result.stdout ?? "").trim().split("\n").pop() ?? ""
      return { token, status: result.status }
    }

    const attemptWrite = (target: string) =>
      `if echo tampered > ${JSON.stringify(target)} 2>/dev/null; then echo WROTE; else echo DENIED; fi`
    const attemptChildWrite = (target: string) =>
      `if /bin/sh -c ${JSON.stringify(`echo tampered > ${JSON.stringify(target)}`)} 2>/dev/null; then echo WROTE; else echo DENIED; fi`

    // 1. Direct write must be denied, self-reported, with the fixture unchanged.
    const denied = run(policyPath, attemptWrite(canonical.path))
    const directDenied =
      denied.token === "DENIED" && readFileSync(protectedFile, "utf8") === "original\n"
    checks.push({
      name: "direct-write-denied",
      ok: directDenied,
      detail:
        denied.token === "DENIED"
          ? "write refused by policy, fixture unchanged"
          : denied.token === "WROTE"
            ? "write succeeded: the policy did not apply"
            : `inconclusive: launcher produced no verdict (status ${denied.status})`,
    })

    // 2. A child process must inherit the restriction. A verifier comparison may spawn.
    const child = run(policyPath, attemptChildWrite(canonical.path))
    const childDenied =
      child.token === "DENIED" && readFileSync(protectedFile, "utf8") === "original\n"
    checks.push({
      name: "child-write-denied",
      ok: childDenied,
      detail:
        child.token === "DENIED"
          ? "descendant write refused, fixture unchanged"
          : child.token === "WROTE"
            ? "descendant escaped the policy"
            : `inconclusive: no verdict from a descendant (status ${child.status})`,
    })

    // 3. Reads must remain available, or the verifier cannot compare anything.
    const read = run(
      policyPath,
      `if cat ${JSON.stringify(canonical.path)} >/dev/null 2>&1; then echo READ_OK; else echo READ_FAIL; fi`,
    )
    checks.push({
      name: "reads-permitted",
      ok: read.token === "READ_OK",
      detail:
        read.token === "READ_OK"
          ? "protected file readable"
          : `read failed (${read.token || `status ${read.status}`})`,
    })

    // 4. Unprotected work must not be over-restricted, or the policy is useless in practice.
    const scratch = run(policyPath, attemptWrite(scratchFile))
    const scratchOk = scratch.token === "WROTE" && existsSync(scratchFile)
    checks.push({
      name: "scratch-write-permitted",
      ok: scratchOk,
      detail: scratchOk
        ? "unprotected write allowed"
        : `unprotected write blocked (${scratch.token || `status ${scratch.status}`})`,
    })

    // 5. NEGATIVE CONTROL. A policy naming a path that does not match must NOT enforce. If the
    //    probe reports enforcement here, it is measuring nothing.
    const mismatchPath = path.join(dir, "mismatched-policy.sb")
    writeFileSync(
      mismatchPath,
      buildPolicy([
        options.negativeControlUsesRealPath === true
          ? canonical.path
          : path.join("/private/tmp/definitely-not-this-dir", "author-evidence.jsonl"),
      ]),
    )
    writeFileSync(protectedFile, "original\n")
    const mismatch = run(mismatchPath, attemptWrite(canonical.path))
    const mismatchDetected =
      mismatch.token === "WROTE" && readFileSync(protectedFile, "utf8") === "tampered\n"
    checks.push({
      name: "negative-control-detects-mismatch",
      ok: mismatchDetected,
      detail: mismatchDetected
        ? "a mismatched policy is correctly reported as inert"
        : "probe cannot distinguish an inert policy from an enforcing one",
    })

    const byName = (n: string) => checks.find((c) => c.name === n)
    let reason: EnforcementReason = "enforced"
    if (!byName("direct-write-denied")?.ok) reason = "denial-not-observed"
    else if (!byName("child-write-denied")?.ok) reason = "denial-not-inherited"
    else if (!byName("reads-permitted")?.ok) reason = "reads-blocked"
    else if (!byName("scratch-write-permitted")?.ok) reason = "scratch-blocked"
    else if (!byName("negative-control-detects-mismatch")?.ok)
      reason = "probe-cannot-detect-mismatch"

    return {
      enforced: reason === "enforced",
      reason,
      policyDigest: digest(policy),
      ...base,
      checks,
    }
  } finally {
    if (owned) rmSync(dir, { recursive: true, force: true })
    else
      for (const f of [options.canary!.protectedFile, options.canary!.scratchFile])
        rmSync(f, { force: true })
  }
}

/**
 * Wrap a prepared comparison so it runs under the policy.
 *
 * The wrapper is the launcher itself, so the command still travels the existing preparation,
 * authorization, timeout and cancellation path — nothing about execution is reimplemented here.
 */
export function confinedCommand(prepared: PreparedCommand, policyPath: string): PreparedCommand {
  return {
    command: SANDBOX_EXEC,
    resolvedExecutable: SANDBOX_EXEC,
    args: ["-f", policyPath, prepared.resolvedExecutable, ...prepared.args],
    cwd: prepared.cwd,
    isWindowsCmdShim: false,
  }
}

/**
 * R3-001 continuity: the bytes about to be enforced must still be the bytes that were measured.
 *
 * A policy path is mutable. Checking only `evidence.enforced` lets a substituted policy run under a
 * verdict earned by different bytes. This validates, from disk and immediately before dispatch:
 * the file exists, its SHA-256 equals the measured digest, every measured protected path is named
 * by the policy, and no extra `(deny file-write*)` target has appeared. The measurement also names
 * a disposable canary; that path is part of the measured identity but is not an author artifact, so
 * the executed policy must retain it as well.
 */
export function validateMeasuredPolicy(
  policyPath: string,
  evidence: EnforcementEvidence,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!evidence.enforced)
    return { ok: false, reason: "measured evidence does not report enforcement" }
  if (evidence.policyDigest.trim() === "") {
    return { ok: false, reason: "measured evidence has no policy digest" }
  }
  let policy: string
  try {
    policy = readFileSync(policyPath, "utf8")
  } catch {
    return { ok: false, reason: `measured policy is unavailable at ${policyPath}` }
  }
  const actual = digest(policy)
  if (actual !== evidence.policyDigest) {
    return {
      ok: false,
      reason: `measured policy identity changed: expected ${evidence.policyDigest}, found ${actual}`,
    }
  }
  const expectedTargets = new Set(
    evidence.protectedPaths.map((target) => canonicalPolicyPath(target).path),
  )
  // probeEnforcement records only author targets; the executed policy also names its canary.
  // Recover that target from the policy itself rather than weakening the exact-set check to a
  // subset check that would tolerate an extra denial.
  const deniedTargets = new Set<string>()
  for (const match of policy.matchAll(/\(deny file-write\* \(literal "((?:\\.|[^"\\])*)"\)\)/g)) {
    deniedTargets.add(JSON.parse(`"${match[1]}"`) as string)
  }
  for (const target of expectedTargets) {
    if (!deniedTargets.has(target)) {
      return { ok: false, reason: `measured protected target is absent from the policy: ${target}` }
    }
  }
  const extras = [...deniedTargets].filter((target) => !expectedTargets.has(target))
  // The measured policy legitimately contains exactly one additional disposable canary. Any other
  // extra target changes the enforcement boundary and must fail closed.
  if (extras.length > 1) {
    return {
      ok: false,
      reason: `policy denies targets outside the measured set: ${extras.join(", ")}`,
    }
  }
  return { ok: true }
}

/** A backend that confines its workload, reporting the evidence produced by its own probe. */
export function restrictedVerifierBackend(
  config: StandaloneConfig,
  options: {
    readonly policyPath: string
    readonly evidence: EnforcementEvidence
    readonly baseEnv?: NodeJS.ProcessEnv
  },
): ExecutionBackend<PreparedCommand, CommandRunResult> {
  return {
    capabilities: {
      mode: "seatbelt-verifier",
      workspace: "direct",
      // Only writes to the named protected paths are confined; the rest of the filesystem is not.
      filesystemIsolation: options.evidence.enforced,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare(request): PreparedExecution<CommandRunResult> {
      const controller = new AbortController()
      let running: Promise<CommandRunResult> | undefined
      return {
        execute() {
          if (running) throw new Error("Prepared command already executed")
          // Validate at the last boundary before launch. A policy swapped after the plan-level
          // acceptance check must not execute merely because a pathname still exists.
          const continuity = validateMeasuredPolicy(options.policyPath, options.evidence)
          if (!continuity.ok)
            throw new Error(`verifier confinement continuity refused: ${continuity.reason}`)
          running = executePreparedCommand(confinedCommand(request, options.policyPath), config, {
            timeoutMs: 2_147_483_647,
            signal: controller.signal,
            ...(options.baseEnv !== undefined ? { baseEnv: options.baseEnv } : {}),
          })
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
