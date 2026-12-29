/**
 * Guardian policy (BW-094): runtime-authoritative risk assessment and dispatch decisions.
 *
 * Risk describes impact. Decision describes authority. Progress describes what happened.
 * The runtime owns this policy; a model (including the tool-free Guardian reviewer) can only
 * escalate or explain — it can never grant a privilege the runtime policy did not already
 * allow, and it can never override a hard block. Guardian review must not grant privileges
 * beyond the runtime policy.
 *
 * Hard checks run first for every source of effects: untrusted workspaces, ScopeFence
 * (contract allowed/forbidden paths), protected-test edits, forbidden/destructive commands,
 * exhausted hard budgets and out-of-plan scope. A hard block never dispatches and offers no
 * override. High risk always needs a fresh one-time decision bound to the exact fingerprint;
 * the decision is consumed exactly once and dies when actor, target, program, argv, cwd,
 * mode, policy, workspace state or plan revision changes.
 */

import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { gitRisk, hasInlineCode, isPlainCheck, readerHasEffects } from "./command-risk.ts"
import type { PermissionMode } from "./types.ts"

export type RiskLevel = "low" | "medium" | "high"
export type PolicyDecision = "allow" | "review" | "ask" | "block"

export interface PreparedAction {
  readonly actor: string
  readonly origin: "model" | "runtime" | "human" | "worker"
  readonly tool:
    "read_file" | "list_files" | "search_code" | "edit_file" | "run_command" | "execute_code"
  /** Normalized workspace-relative target for file tools; empty for commands. */
  readonly target?: string
  /** Hash of the proposed diff (edits) or of the command line (commands). */
  readonly contentHash: string
  readonly executable?: string
  readonly argv?: readonly string[]
  readonly cwd: string
  readonly purpose?: string
  readonly planRevision?: number
  readonly contractRevision?: number
}

export interface PolicyContext {
  readonly workspace: string
  readonly trusted: boolean
  readonly mode: PermissionMode
  /** ScopeFence outcome for file targets; computed by the caller from the contract policy. */
  readonly scopeAllows?: boolean
  readonly scopeReason?: string
  /** TestGuard findings for this edit (protected-test weakening). */
  readonly testGuardBlocked?: boolean
  readonly testGuardReason?: string
  /** Command is hard-blocked by the destructive/privilege patterns (assessActionSafety). */
  readonly hardBlockedCommand?: boolean
  readonly hardBlockedReason?: string
  /** The command reaches outside the workspace: no mode, rule or reviewer may decide for the user. */
  readonly hostApprovalReason?: string
  /** Hard budget already exhausted (requests/elapsed/tokens at the run level). */
  readonly budgetExhausted?: boolean
  /** Approved plan scope: file targets outside it are out-of-plan. */
  readonly planScope?: ReadonlySet<string>
  readonly planId?: string
  /** Cumulative unique paths already touched this run (all actors). */
  readonly cumulativePaths?: readonly string[]
  readonly maxFiles?: number
  readonly savedRuleMatches?: boolean
  /** Known to be exactly the committed tree. Left out when it is not, or cannot be told. */
  readonly treeUnchanged?: boolean
}

export interface Assessment {
  readonly risk: RiskLevel
  readonly decision: PolicyDecision
  /** Green / Yellow / Red / BLOCKED rendering derived from risk + decision. */
  readonly level: "green" | "yellow" | "red" | "blocked"
  readonly reasons: readonly string[]
  readonly fingerprint: string
}

export function fingerprintAction(action: PreparedAction, context: PolicyContext): string {
  const payload = {
    actor: action.actor,
    origin: action.origin,
    tool: action.tool,
    target: action.target ?? "",
    contentHash: action.contentHash,
    executable: action.executable ?? "",
    argv: action.argv ?? [],
    cwd: action.cwd,
    mode: context.mode,
    trusted: context.trusted,
    workspace: context.workspace,
    planRevision: action.planRevision ?? null,
    planId: context.planId ?? null,
    contractRevision: action.contractRevision ?? null,
  }
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex")
}

function levelFor(risk: RiskLevel, decision: PolicyDecision): Assessment["level"] {
  if (decision === "block") return "blocked"
  if (risk === "high") return "red"
  if (risk === "medium") return "yellow"
  return "green"
}

const DESTRUCTIVE_TOKENS = new Set([
  "rm",
  "rmdir",
  "mkfs",
  "dd",
  "shutdown",
  "reboot",
  "halt",
  "init",
  "poweroff",
])
const NETWORK_TOKENS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "ssh",
  "scp",
  "rsync",
  "ftp",
  "telnet",
])
const PRIVILEGE_TOKENS = new Set(["sudo", "su", "doas", "chmod", "chown", "chgrp"])

function programName(executable: string): string {
  return path
    .basename(executable.trim())
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "")
}

function commandRisk(executable: string, argv: readonly string[]): RiskLevel {
  // The names below describe the programs on PATH. A path means that this is not one of them.
  if (/[\\/]/.test(executable)) return "high"
  const base = programName(executable)
  const joined = argv.join(" ").toLowerCase()
  if (DESTRUCTIVE_TOKENS.has(base)) return "high"
  if (NETWORK_TOKENS.has(base)) return "high"
  if (PRIVILEGE_TOKENS.has(base)) return "high"
  if (base === "git") return gitRisk(argv)
  if (/\b(?:--force|-f\b.*--force)\b/.test(joined) && /\b(?:rm|push|reset|clean)\b/.test(joined))
    return "high"
  if (/\|\s*(?:sh|bash|zsh|python|node|pwsh|powershell)\b/.test(joined)) return "high"
  if (
    ["sh", "bash", "zsh", "dash", "fish", "pwsh", "powershell", "cmd", "env", "xargs"].includes(
      base,
    )
  )
    return "high"
  if (
    (base === "node" ||
      base === "bun" ||
      base === "deno" ||
      base === "python" ||
      base === "python3") &&
    (hasInlineCode(base, argv) ||
      argv.some((a) => a === "-e" || a === "-c" || a.startsWith("--eval")))
  )
    return "high"
  if (readerHasEffects(base, argv)) return "high"
  const READ_ONLY = new Set([
    "ls",
    "pwd",
    "cat",
    "head",
    "tail",
    "wc",
    "grep",
    "rg",
    "which",
    "stat",
    "file",
    "echo",
  ])
  if (READ_ONLY.has(base) && !argv.some((a) => a.includes(".."))) return "low"
  // Known test/build runners execute project code under a recognized shape: medium.
  // Audit BW-094: anything else is an UNKNOWN effect. Unknown executables are never
  // presumed safe — classify high so they always need a fresh explicit decision
  // and can never ride an automatic mode.
  const TEST_RUNNERS = new Set([
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "bunx",
    "npx",
    "jest",
    "vitest",
    "mocha",
    "ava",
    "tap",
    "pytest",
    "py.test",
    "go",
    "cargo",
    "mvn",
    "gradle",
    "make",
    "just",
    "deno",
  ])
  if (TEST_RUNNERS.has(base)) return "medium"
  if (base === "node" || base === "python" || base === "python3") return "medium"
  return "high"
}

export function assessAction(action: PreparedAction, context: PolicyContext): Assessment {
  const fingerprint = fingerprintAction(action, context)
  const reasons: string[] = []
  const isRead =
    action.tool === "read_file" || action.tool === "list_files" || action.tool === "search_code"

  const isEdit = action.tool === "edit_file"
  // execute_code is effect-equivalent to run_command for authority purposes (BW-098): it runs
  // generated code, confined by the qualified native backend, and needs the same fresh decision.
  const isCommand = action.tool === "run_command" || action.tool === "execute_code"

  // ---- Hard checks first. A blocked action never dispatches, in any mode. ----
  if (context.budgetExhausted) {
    reasons.push("Hard budget exhausted for this run")
    return { risk: "high", decision: "block", level: "blocked", reasons, fingerprint }
  }
  if (!context.trusted && !isRead) {
    reasons.push("Workspace is not trusted; edits and commands are denied")
    return { risk: "high", decision: "block", level: "blocked", reasons, fingerprint }
  }
  if (isEdit && context.scopeAllows === false) {
    reasons.push(
      context.scopeReason ?? "Target is outside the approved contract scope (ScopeFence)",
    )
    return { risk: "high", decision: "block", level: "blocked", reasons, fingerprint }
  }
  if (isEdit && context.testGuardBlocked) {
    // TestGuard findings always force an explicit human decision and never auto-approve,
    // but they do not silently refuse: the prompt carries the integrity warning and the
    // user may still apply the edit once (BW-058: "blocks auto/Always rules").
    reasons.push(context.testGuardReason ?? "Edit weakens protected tests (TestGuard)")
    return { risk: "high", decision: "ask", level: "red", reasons, fingerprint }
  }
  if (isEdit && action.target && context.planScope && !context.planScope.has(action.target)) {
    reasons.push(
      `Target '${action.target}' is outside the approved plan scope; revise and re-approve the plan`,
    )
    return { risk: "high", decision: "block", level: "blocked", reasons, fingerprint }
  }
  if (
    isEdit &&
    action.target &&
    context.maxFiles !== undefined &&
    context.cumulativePaths !== undefined &&
    !context.cumulativePaths.includes(action.target) &&
    context.cumulativePaths.length >= context.maxFiles
  ) {
    reasons.push(
      `Cumulative file budget reached (${context.cumulativePaths.length}/${context.maxFiles} unique paths)`,
    )
    return { risk: "high", decision: "block", level: "blocked", reasons, fingerprint }
  }
  if (isCommand && context.hardBlockedCommand) {
    // Recheck BW-094: level and decision must agree. hardBlockedFromAuto conflates
    // truly destructive patterns with inline-exec (node -e, shells): both are
    // HUMAN-ONLY HIGH — a fresh explicit decision, never auto-approved, never
    // saved-rule — not BLOCKED. BLOCKED is reserved for forbidden conditions
    // above (untrusted, scope fence, plan scope, exhausted budget) which never
    // reach a prompt at all.
    reasons.push(
      context.hardBlockedReason ?? "Command is hard-blocked by the destructive/privilege patterns",
    )
    return { risk: "high", decision: "ask", level: "red", reasons, fingerprint }
  }
  if (isCommand && context.hostApprovalReason !== undefined && context.mode !== "ask") {
    reasons.push(context.hostApprovalReason)
    return { risk: "high", decision: "ask", level: "red", reasons, fingerprint }
  }

  // ---- Risk classification (impact), independent of authority. ----
  let risk: RiskLevel
  if (isRead) {
    risk = "low"
  } else if (isEdit) {
    risk = "medium"
  } else if (action.tool === "execute_code") {
    // Generated code execution is high impact by construction (BW-098): sandboxed, but never
    // auto-approved and never covered by a saved rule — a fresh decision per program.
    risk = "high"
  } else {
    risk = commandRisk(action.executable ?? "", action.argv ?? [])
  }
  if (risk === "low") reasons.push("Permitted read-only action")
  else if (isEdit) reasons.push("Reversible in-scope edit")
  else if (action.tool === "execute_code")
    reasons.push(
      "Isolated generated-program execution (qualified native sandbox); fresh decision required",
    )
  else if (risk === "medium") reasons.push("Known local command; inspects project code paths")
  else reasons.push("Destructive, network, privilege, inline-code or unknown effect")

  // ---- Mode matrix (authority). Hard blocks above always win. ----
  const mode = context.mode
  if (mode === "ask") {
    if (isRead)
      return { risk, decision: "allow", level: levelFor(risk, "allow"), reasons, fingerprint }
    reasons.push("Mode 'ask' (plan / read-only) never dispatches edits or commands")
    return { risk, decision: "block", level: "blocked", reasons, fingerprint }
  }
  if (risk === "low") {
    if (mode === "manual" && isCommand) {
      reasons.push("Manual mode asks before every command")
      return { risk, decision: "ask", level: levelFor(risk, "ask"), reasons, fingerprint }
    }
    if (mode === "accept-edits" && isCommand) {
      // Established semantics: accept-edits auto-applies edits but still prompts for
      // every command (task-loop permission-mode suite).
      reasons.push("Accept-edits auto-applies edits but still asks before commands")
      return { risk, decision: "ask", level: levelFor(risk, "ask"), reasons, fingerprint }
    }
    return { risk, decision: "allow", level: levelFor(risk, "allow"), reasons, fingerprint }
  }
  if (risk === "high") {
    reasons.push("High risk always needs a fresh one-time decision for this exact action")
    return { risk, decision: "ask", level: levelFor(risk, "ask"), reasons, fingerprint }
  }
  // Medium risk.
  if (mode === "manual") {
    reasons.push("Manual mode asks before every medium-risk action")
    return { risk, decision: "ask", level: levelFor(risk, "ask"), reasons, fingerprint }
  }
  if (mode === "accept-edits") {
    if (isEdit) {
      reasons.push("Accept-edits auto-applies eligible in-scope edits")
      return { risk, decision: "allow", level: levelFor(risk, "allow"), reasons, fingerprint }
    }
    reasons.push("Accept-edits still asks before commands")
    return { risk, decision: "ask", level: levelFor(risk, "ask"), reasons, fingerprint }
  }
  if (mode === "smart") {
    if (isCommand && programName(action.executable ?? "") === "git") {
      // Smart mode has always put these to the user. Only auto mode hands them to Guardian.
      reasons.push("Smart mode asks before git changes the repository or contacts a remote")
      return { risk, decision: "ask", level: levelFor(risk, "ask"), reasons, fingerprint }
    }
    reasons.push("Smart mode uses a matching scoped grant or Guardian review; ambiguity asks")
    return { risk, decision: "review", level: levelFor(risk, "review"), reasons, fingerprint }
  }
  // auto: edits, and the project's own checks on a tree that nobody has changed. After an edit the
  // same checks run code that no human has seen, so they are reviewed like any other command.
  if (
    isCommand &&
    !(
      context.treeUnchanged === true &&
      isPlainCheck(programName(action.executable ?? ""), action.argv ?? [])
    )
  ) {
    reasons.push("Auto mode sends commands that can run project code to Guardian review")
    return { risk, decision: "review", level: levelFor(risk, "review"), reasons, fingerprint }
  }
  reasons.push("Auto mode allows explicitly classified eligible medium actions")
  return { risk, decision: "allow", level: levelFor(risk, "allow"), reasons, fingerprint }
}

/**
 * One-time approval tokens. A token binds one fingerprint to exactly one use. Confirming with
 * a changed fingerprint, or replaying a consumed token, is refused — the caller must ask
 * again. This is how "changes during approval" (T094-04) stop execution.
 */
export class ApprovalTokenStore {
  private readonly pending = new Map<
    string,
    { readonly fingerprint: string; readonly issuedAt: number }
  >()
  private readonly consumed = new Set<string>()
  private readonly ttlMs: number

  constructor(options: { readonly ttlMs?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000
  }

  issue(fingerprint: string): string {
    const token = randomBytes(16).toString("hex")
    this.pending.set(token, { fingerprint, issuedAt: Date.now() })
    return token
  }

  /** Returns true exactly once for the matching fingerprint; every other outcome consumes nothing silently. */
  redeem(token: string, fingerprint: string): boolean {
    const entry = this.pending.get(token)
    if (!entry) return false
    if (Date.now() - entry.issuedAt > this.ttlMs) {
      this.pending.delete(token)
      return false
    }
    if (entry.fingerprint !== fingerprint) return false
    this.pending.delete(token)
    this.consumed.add(token)
    return true
  }

  isConsumed(token: string): boolean {
    return this.consumed.has(token)
  }

  invalidateAll(): void {
    this.pending.clear()
  }

  get pendingCount(): number {
    return this.pending.size
  }
}
