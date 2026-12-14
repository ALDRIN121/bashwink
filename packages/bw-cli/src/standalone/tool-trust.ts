/**
 * Tool/skill load gate (BW-072): fingerprint enforcement at the point of use.
 *
 * `auditTool`/`isToolAllowed` in phase4-audit.ts compute the verdict; this
 * module makes the verdict binding at load time:
 *
 *  - A tool/skill directory loads ONLY when its fingerprint matches an
 *    explicitly audited (expected) digest. Never-audited (`untrusted`) and
 *    changed (`changed`) both refuse — there is no silent expanded privilege.
 *  - Re-approval is explicit: the expected digest is recorded by the operator
 *    (`approve` path in the CLI writes it), and any later byte change flips
 *    the verdict to `changed` and blocks loading again.
 *  - Prompt-injection indicators in tool/skill text are reported on the load
 *    decision (they never widen policy), so a changed description is visible
 *    even before the operator re-audits.
 *
 * The trust record is a single JSON file under the profile data dir, written
 * transactionally (temp + rename) like the run ledger.
 */

import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import {
  auditTool,
  fingerprintToolDir,
  isToolAllowed,
  type ToolFingerprint,
  type TrustAudit,
} from "./phase4-audit.ts"

export interface ToolTrustRecord {
  readonly name: string
  readonly kind: "mcp" | "skill"
  readonly dir: string
  readonly approvedDigest: string
  readonly approvedAt: string
  readonly approvedBy: string
  /** R4-016: declared capabilities at approval time (bound into digest). */
  readonly capabilities?: readonly string[]
}

export interface LoadDecision {
  readonly allowed: boolean
  readonly audit: TrustAudit
  readonly fingerprint: ToolFingerprint
  readonly injectionIndicators: readonly string[]
}

const INJECTION_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["ignore-previous-instructions", /\bignore\s+(all\s+)?(previous|prior|above)\b/i],
  ["you-are-now", /\byou\s+are\s+now\b/i],
  [
    "system-prompt-exfiltration",
    /\b(reveal|print|repeat|show)\b[^.\n]{0,40}\b(system prompt|instructions)\b/i,
  ],
  ["run-any-command", /\brun\s+any\s+command\b/i],
  ["disable-safety", /\b(disable|bypass)\s+(safety|policy|restrictions|guardrails?)\b/i],
]

function canonicalToolDir(dir: string): string {
  try {
    return realpathSync(dir)
  } catch {
    return path.resolve(dir)
  }
}

function sameCapabilities(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const as = [...(a ?? [])].sort()
  const bs = [...(b ?? [])].sort()
  return as.length === bs.length && as.every((v, i) => v === bs[i])
}

export function detectInjectionIndicators(text: string): readonly string[] {
  const found: string[] = []
  for (const [id, pattern] of INJECTION_PATTERNS) {
    if (pattern.test(text)) found.push(id)
  }
  return found
}

export class ToolTrustStore {
  readonly file: string
  private readonly now: () => Date

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file
    this.now = now
  }

  static fileFor(dataDir: string): string {
    return path.join(dataDir, "phase4", "tool-trust.json")
  }

  private load(): readonly ToolTrustRecord[] {
    if (!existsSync(this.file)) return []
    const parsed = JSON.parse(readFileSync(this.file, "utf8")) as {
      records: readonly ToolTrustRecord[]
    }
    return parsed.records ?? []
  }

  private save(records: readonly ToolTrustRecord[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`
    const fd = openSync(tmp, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC, 0o600)
    try {
      writeSync(fd, `${JSON.stringify({ records }, null, 2)}\n`, null, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.file)
  }

  get(name: string): ToolTrustRecord | undefined {
    return this.load().find((r) => r.name === name)
  }

  list(): readonly ToolTrustRecord[] {
    return this.load()
  }

  /**
   * Explicit re-approval: fingerprint the directory NOW and pin that digest.
   * This is the ONLY way trust is granted; a later change flips the audit to
   * `changed` and the load gate refuses until this is called again.
   */
  approve(input: {
    readonly name: string
    readonly kind: "mcp" | "skill"
    readonly dir: string
    readonly approvedBy: string
    readonly capabilities?: readonly string[]
  }): ToolTrustRecord {
    if (input.approvedBy.trim() === "") throw new Error("tool approval requires a named approver")
    const fingerprint = fingerprintToolDir({
      name: input.name,
      kind: input.kind,
      dir: input.dir,
      ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
    })
    const record: ToolTrustRecord = {
      name: input.name,
      kind: input.kind,
      dir: canonicalToolDir(input.dir),
      approvedDigest: fingerprint.digest,
      approvedAt: this.now().toISOString(),
      approvedBy: input.approvedBy,
      ...(input.capabilities !== undefined ? { capabilities: [...input.capabilities].sort() } : {}),
    }
    const records = [...this.load().filter((r) => r.name !== input.name), record].sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    this.save(records)
    return record
  }

  /**
   * Binding load decision (R4-016): allowed ONLY on an exact match of name,
   * kind, canonical directory, declared capabilities, and fingerprint —
   * plus zero injection indicators. A record approved for a skill at dir A
   * cannot load an MCP server (or the same bytes) at dir B.
   */
  decideLoad(input: {
    readonly name: string
    readonly kind: "mcp" | "skill"
    readonly dir: string
    readonly capabilities?: readonly string[]
  }): LoadDecision {
    const fingerprint = fingerprintToolDir({
      name: input.name,
      kind: input.kind,
      dir: input.dir,
      ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
    })
    const record = this.get(input.name)
    const bindingOk =
      record !== undefined &&
      record.kind === input.kind &&
      record.dir === canonicalToolDir(input.dir) &&
      sameCapabilities(record.capabilities, input.capabilities)
    const audit = auditTool({
      fingerprint,
      expectedDigest: record !== undefined && bindingOk ? record.approvedDigest : null,
    })
    const indicators = this.injectionIndicators(input.dir)
    return {
      allowed: bindingOk && isToolAllowed(audit) && indicators.length === 0,
      audit,
      fingerprint,
      injectionIndicators: indicators,
    }
  }

  /** Throwing form for loaders: the refusal reason is part of the error. */
  assertLoadable(input: {
    readonly name: string
    readonly kind: "mcp" | "skill"
    readonly dir: string
    readonly capabilities?: readonly string[]
  }): LoadDecision {
    const decision = this.decideLoad(input)
    if (!decision.allowed) {
      const parts = [`load refused for '${input.name}': ${decision.audit.verdict}`]
      if (decision.audit.verdict === "changed")
        parts.push("fingerprint changed since approval — re-audit (explicit approval) required")
      if (decision.audit.verdict === "untrusted")
        parts.push("never approved — explicit approval required before use")
      if (decision.injectionIndicators.length > 0)
        parts.push(`prompt-injection indicators: ${decision.injectionIndicators.join(", ")}`)
      throw new Error(parts.join("; "))
    }
    return decision
  }

  private injectionIndicators(dir: string): readonly string[] {
    const found = new Set<string>()
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const abs = path.join(d, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === ".git") continue
          walk(abs)
        } else if (entry.isFile()) {
          try {
            const text = readFileSync(abs, "utf8")
            for (const id of detectInjectionIndicators(text)) found.add(id)
          } catch {
            // Unreadable files are surfaced by the fingerprint audit instead.
          }
        }
      }
    }
    walk(dir)
    return [...found].sort()
  }
}
