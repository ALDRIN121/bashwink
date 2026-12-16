import { createHash } from "node:crypto"
import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs"
import path from "node:path"

export type DigestPolicyName = "fast" | "large"

export interface DigestScanPolicy {
  readonly id: string
  readonly maxFiles: number
  readonly maxBytes: number
  readonly maxElapsedMs: number
}

/**
 * Versioned bounded scan policies. `fast` keeps the historical small-tree path;
 * `large` is the explicit profile for full checkouts (at least 256 MiB of content)
 * with a finite entry ceiling and a measured deadline. Policy ids are recorded on
 * every observation so a result can never be mistaken for a different budget.
 */
export const DIGEST_POLICIES: Readonly<Record<DigestPolicyName, DigestScanPolicy>> = {
  fast: { id: "fast-v1", maxFiles: 20_000, maxBytes: 64 * 1024 * 1024, maxElapsedMs: 5_000 },
  large: { id: "large-v1", maxFiles: 200_000, maxBytes: 256 * 1024 * 1024, maxElapsedMs: 60_000 },
}

export interface WorkspaceDigest {
  /** Policy id the observation was made under ("custom" when limits were overridden). */
  readonly policy: string
  readonly digest?: string
  readonly reason?: string
}

export interface WorkspaceDigestOptions {
  readonly policy?: DigestPolicyName
  readonly maxFiles?: number
  readonly maxBytes?: number
  readonly maxElapsedMs?: number
}

/**
 * R07: resolve the ONE effective scan policy for a run. Precedence:
 * explicit caller choice > user-controlled env (`BASHWINK_DIGEST_POLICY`)
 * > bounded `fast` default. Resolution never silently grows limits; an
 * unrecognized env value is refused by returning the default AND naming
 * it in `warning` for the UI/log surface.
 */
export function resolveDigestPolicy(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: DigestPolicyName,
): {
  readonly name: DigestPolicyName
  readonly policy: DigestScanPolicy
  readonly warning?: string
} {
  if (explicit !== undefined) return { name: explicit, policy: DIGEST_POLICIES[explicit] }
  const raw = env["BASHWINK_DIGEST_POLICY"]?.trim().toLowerCase()
  if (raw === "large") return { name: "large", policy: DIGEST_POLICIES.large }
  if (raw === "fast" || raw === undefined || raw === "") {
    return { name: "fast", policy: DIGEST_POLICIES.fast }
  }
  return {
    name: "fast",
    policy: DIGEST_POLICIES.fast,
    warning: `BASHWINK_DIGEST_POLICY='${raw}' is not recognized; using bounded fast-v1 (set 'large' deliberately for full checkouts)`,
  }
}

/** R07: explain a scan refusal with the bound that failed + the bigger lever. */
export function explainDigestRefusal(policy: string, reason: string | undefined): string {
  const base = reason ?? "tree scan failed"
  if (policy === "fast-v1" || policy === "custom") {
    return `${base} under ${policy}; for a full checkout, deliberately select the large policy (BASHWINK_DIGEST_POLICY=large or --digest-policy large) and restart the comparison under one policy`
  }
  return `${base} under ${policy}`
}

let scanBuffer: Buffer | undefined
function sharedScanBuffer(): Buffer {
  // R07: one fixed-size buffer reused across files (was: 1MiB alloc per file).
  scanBuffer ??= Buffer.allocUnsafe(1024 * 1024)
  return scanBuffer
}

/** Hash a bounded workspace tree. Incomplete observations cannot establish freshness. */
export function captureWorkspaceTreeDigest(
  workspace: string,
  options: WorkspaceDigestOptions = {},
): WorkspaceDigest {
  const named =
    options.policy === "large"
      ? DIGEST_POLICIES.large
      : options.policy === "fast"
        ? DIGEST_POLICIES.fast
        : resolveDigestPolicy().policy
  const overridden =
    options.maxFiles !== undefined ||
    options.maxBytes !== undefined ||
    options.maxElapsedMs !== undefined
  const policy = overridden ? "custom" : named.id
  const maxFiles = options.maxFiles ?? named.maxFiles
  const maxBytes = options.maxBytes ?? named.maxBytes
  const deadline = Date.now() + (options.maxElapsedMs ?? named.maxElapsedMs)
  interface PendingEntry {
    readonly relative: string
    readonly full: string
    readonly kind: "directory" | "file" | "symlink" | "unsupported"
  }
  const pending: PendingEntry[] = []
  const queue = [workspace]
  let count = 0
  try {
    // T08 item 2: enumerate in deterministic relative-path order. Directory
    // children are visited in sorted name order, and the collected entries are
    // then sorted by relative path before any hashing, limit accounting or
    // refusal selection — filesystem readdir order never decides a result.
    while (queue.length) {
      if (Date.now() > deadline) return { policy, reason: "tree scan timed out" }
      const dir = queue.pop()!
      const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      )
      for (const entry of children) {
        if (dir === workspace && entry.name === ".git") continue
        if (++count > maxFiles) return { policy, reason: "tree entry limit exceeded" }
        const full = path.join(dir, entry.name)
        const relative = path.relative(workspace, full).split(path.sep).join("/")
        const before = lstatSync(full)
        if (before.isSymbolicLink()) {
          pending.push({ relative, full, kind: "symlink" })
        } else if (before.isDirectory()) {
          pending.push({ relative, full, kind: "directory" })
          queue.push(full)
        } else if (before.isFile()) {
          pending.push({ relative, full, kind: "file" })
        } else {
          pending.push({ relative, full, kind: "unsupported" })
        }
      }
    }
    pending.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0))
    const entries: Array<[string, string]> = []
    let bytes = 0
    for (const item of pending) {
      if (Date.now() > deadline) return { policy, reason: "tree scan timed out" }
      if (item.kind === "symlink") return { policy, reason: `symbolic link: ${item.relative}` }
      if (item.kind === "unsupported")
        return { policy, reason: `unsupported file: ${item.relative}` }
      if (item.kind === "directory") {
        entries.push([item.relative, "directory"])
        continue
      }
      const before = lstatSync(item.full)
      if (!before.isFile()) return { policy, reason: `file changed during scan: ${item.relative}` }
      bytes += before.size
      if (bytes > maxBytes) return { policy, reason: "tree byte limit exceeded" }
      // T08 item 2: stream each file in fixed-size chunks so hashing a large
      // file never loads it whole into memory; identity is rechecked after.
      const hash = createHash("sha256")
      const buffer = sharedScanBuffer()
      let offset = 0
      const fd = openSync(item.full, "r")
      try {
        for (;;) {
          if (Date.now() > deadline) return { policy, reason: "tree scan timed out" }
          const n = readSync(fd, buffer, 0, buffer.length, offset)
          if (n === 0) break
          hash.update(buffer.subarray(0, n))
          offset += n
        }
      } finally {
        closeSync(fd)
      }
      const after = lstatSync(item.full)
      if (
        !after.isFile() ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        offset !== before.size
      ) {
        return { policy, reason: `file changed during scan: ${item.relative}` }
      }
      entries.push([item.relative, hash.digest("hex")])
    }
    // T08 item 2: bind the policy identity and its effective bounds to the
    // digest preimage, so a digest captured under one policy can never be
    // mistaken for freshness evidence under another.
    const boundPolicy = {
      id: policy,
      maxFiles,
      maxBytes,
      maxElapsedMs: options.maxElapsedMs ?? named.maxElapsedMs,
    }
    return {
      policy,
      digest: createHash("sha256")
        .update(JSON.stringify({ policy: boundPolicy, entries }))
        .digest("hex"),
    }
  } catch {
    return { policy, reason: "tree scan failed" }
  }
}

/**
 * R07: two snapshots can only be compared when they were captured under the
 * same policy identity. Returns a finding string on mismatch (cross-policy
 * comparison refused), undefined when compatible.
 */
export function crossPolicyFinding(
  base: { readonly policy: string },
  candidate: { readonly policy: string },
): string | undefined {
  if (base.policy === candidate.policy) return undefined
  return `cross-policy tree comparison refused: base captured under ${base.policy} but candidate under ${candidate.policy}; recapture both snapshots under one policy`
}
