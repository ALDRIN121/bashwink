/**
 * Standalone trust, workspace boundary, secret scrubbing, and hash-chained evidence helpers.
 *
 * Reuses Bashwink's pure tested modules directly:
 * - `trust.ts` (`readTrust`, `writeTrust`, `grantTrust`, `isTrusted`, `canonicalWorkspace`, `evaluateCall`)
 * - `bw-evidence/src/scope.ts` (`physicalPath`, `contains`)
 * - `bw-evidence/src/recorder.ts` (`EvidenceRecorder`, `redact`, `verify`)
 * - `test-changes.ts` (`isTestPath`)
 */

import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { homedir } from "node:os"
import { randomBytes } from "node:crypto"
import { EvidenceRecorder, redact } from "../../../bw-evidence/src/recorder.ts"
import {
  canWrite,
  contains,
  physicalPath,
  type ScopePolicy,
} from "../../../bw-evidence/src/scope.ts"
import type { TaskContract } from "../contract.ts"
import type { Paths } from "../paths.ts"
import { isTestPath } from "../test-changes.ts"
import { canonicalWorkspace, isTrusted, readTrust, writeTrust, grantTrust } from "../trust.ts"
import { compileContractScopePolicy } from "./contract-store.ts"
import type {
  PermissionMode,
  RunSummaryRecord,
  SavedPermissionRule,
  StandaloneConfig,
} from "./types.ts"

export {
  EvidenceRecorder,
  redact,
  verify as verifyEvidenceFile,
} from "../../../bw-evidence/src/recorder.ts"
export { canonicalWorkspace, isTrusted, readTrust, writeTrust, grantTrust } from "../trust.ts"
export { physicalPath, contains, toolPath } from "../../../bw-evidence/src/scope.ts"
export { isTestPath }

export function trustFilePath(configDirectory: string): string {
  return path.join(configDirectory, "trust.json")
}

export function isWorkspaceTrusted(configDirectory: string, workspace: string): boolean {
  return isTrusted(readTrust(trustFilePath(configDirectory)), workspace)
}

export function grantWorkspaceTrust(
  configDirectory: string,
  workspace: string,
  grantedBy: string,
): void {
  const file = trustFilePath(configDirectory)
  const updated = grantTrust(readTrust(file), workspace, grantedBy, new Date().toISOString())
  writeTrust(file, updated)
}

export interface BoundaryContext {
  readonly workspace: string
  readonly trusted: boolean
  readonly home?: string
  readonly forbiddenWriteRoots: readonly string[]
  readonly forbiddenReadRoots: readonly string[]
  readonly scopePolicy?: ScopePolicy
  readonly maxFiles?: number
  readonly allowedCommands?: readonly string[]
  readonly forbiddenCommands?: readonly string[]
}

export function createBoundaryContext(
  workspace: string,
  resolvedPaths: Paths,
  config: StandaloneConfig,
  env: NodeJS.ProcessEnv = process.env,
  contract?: TaskContract,
): BoundaryContext {
  const canonical = canonicalWorkspace(workspace)
  const trust = readTrust(path.join(resolvedPaths.config, "trust.json"))
  const trusted = isTrusted(trust, canonical)

  const protectedRoots = [
    resolvedPaths.config,
    resolvedPaths.data,
    resolvedPaths.cache,
    resolvedPaths.state,
    resolvedPaths.evidence,
  ].map((p) => physicalPath(p))

  const keyFileRoots: string[] = []
  if (config.credential.kind === "file") {
    keyFileRoots.push(physicalPath(config.credential.path))
  }

  const home = env["HOME"] ?? env["USERPROFILE"] ?? homedir()
  const rawCredentialRoots = [
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".kube"),
    path.join(home, ".docker", "config.json"),
    path.join(home, ".npmrc"),
    path.join(home, ".netrc"),
    path.join(home, ".git-credentials"),
  ]
  if (process.platform === "win32" || env["APPDATA"] || env["LOCALAPPDATA"]) {
    const appData = env["APPDATA"] ?? path.join(home, "AppData", "Roaming")
    const localAppData = env["LOCALAPPDATA"] ?? path.join(home, "AppData", "Local")
    rawCredentialRoots.push(
      path.join(appData, "npmrc"),
      path.join(home, ".ssh"),
      path.join(home, ".aws"),
      path.join(localAppData, "GitCredentialManager"),
    )
  }
  const foreignCredentialRoots = rawCredentialRoots.map((p) => physicalPath(p))

  const gitDir = physicalPath(path.join(canonical, ".git"))
  const forbiddenWriteRoots = [
    gitDir,
    ...protectedRoots,
    ...keyFileRoots,
    ...foreignCredentialRoots,
  ]
  const scopePolicy = contract
    ? compileContractScopePolicy(contract, canonical, forbiddenWriteRoots)
    : undefined

  return {
    workspace: canonical,
    trusted,
    home,
    forbiddenReadRoots: [...protectedRoots, ...keyFileRoots, ...foreignCredentialRoots],
    forbiddenWriteRoots,
    ...(scopePolicy ? { scopePolicy } : {}),
    ...(contract?.constraints.maxFiles !== undefined
      ? { maxFiles: contract.constraints.maxFiles }
      : {}),
    ...(contract?.constraints.allowedCommands !== undefined
      ? { allowedCommands: contract.constraints.allowedCommands }
      : {}),
    ...(contract?.constraints.forbiddenCommands !== undefined
      ? { forbiddenCommands: contract.constraints.forbiddenCommands }
      : {}),
  }
}

export type PathCheckResult =
  | { readonly allow: true; readonly resolvedPath: string }
  | { readonly allow: false; readonly reason: string; readonly resolvedPath?: string }

function expandHomePath(rawPath: string, homeDir?: string): string {
  const base = homeDir ?? homedir()
  if (rawPath === "~") return base
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(base, rawPath.slice(2))
  }
  return rawPath
}

/**
 * A file that normally holds live credentials: `.env`, `.env.local`, `.envrc` and the like.
 * Templates such as `.env.example` are made to be read.
 */
export function isSecretsFile(filePath: string): boolean {
  const name = path.basename(filePath.replaceAll("\\", "/")).toLowerCase()
  if (name === ".envrc") return true
  return (
    /^\.env(?:\..+)?$/.test(name) && !/\.(?:example|sample|template|dist|defaults?)$/.test(name)
  )
}

export function checkWorkspaceReadPath(
  boundary: BoundaryContext,
  rawPath: string,
): PathCheckResult {
  if (rawPath.trim() === "") {
    return { allow: false, reason: "a readable path is required" }
  }
  const expanded = expandHomePath(rawPath, boundary.home)
  let target: string
  try {
    target = physicalPath(path.resolve(boundary.workspace, expanded))
  } catch {
    return { allow: false, reason: `could not resolve path '${rawPath}' safely` }
  }
  if (!contains(boundary.workspace, target)) {
    return {
      allow: false,
      resolvedPath: target,
      reason: `'${rawPath}' resolves to ${target}, outside workspace ${boundary.workspace}.`,
    }
  }
  if (boundary.forbiddenReadRoots.some((root) => contains(root, target))) {
    return {
      allow: false,
      resolvedPath: target,
      reason: `'${rawPath}' resolves inside protected configuration/credential path ${target}.`,
    }
  }
  return { allow: true, resolvedPath: target }
}

export function checkWorkspaceWritePath(
  boundary: BoundaryContext,
  rawPath: string,
): PathCheckResult {
  if (!boundary.trusted) {
    return {
      allow: false,
      reason: `workspace ${boundary.workspace} is not trusted (read-only mode); edits and commands are denied until trusted.`,
    }
  }
  if (rawPath.trim() === "") {
    return { allow: false, reason: "a writable file path is required" }
  }
  const expanded = expandHomePath(rawPath, boundary.home)
  let target: string
  try {
    target = physicalPath(path.resolve(boundary.workspace, expanded))
  } catch {
    return { allow: false, reason: `could not resolve path '${rawPath}' safely` }
  }
  if (!contains(boundary.workspace, target)) {
    return {
      allow: false,
      resolvedPath: target,
      reason: `'${rawPath}' resolves to ${target}, outside workspace ${boundary.workspace}.`,
    }
  }
  if (boundary.forbiddenWriteRoots.some((root) => contains(root, target))) {
    return {
      allow: false,
      resolvedPath: target,
      reason: `'${rawPath}' resolves to protected path ${target} (.git internals, Bashwink state, or credential file) and cannot be modified.`,
    }
  }
  if (boundary.scopePolicy && !canWrite(boundary.scopePolicy, target)) {
    return {
      allow: false,
      resolvedPath: target,
      reason: `ScopeFence: '${rawPath}' (${path.relative(boundary.workspace, target)}) is outside active contract allowedPaths / matches forbiddenPaths.`,
    }
  }
  return { allow: true, resolvedPath: target }
}

export const SECRET_ENV_PATTERN =
  /(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE[_-]?KEY|^OPENAI_|^ANTHROPIC_|^OPENROUTER_|^GEMINI_|^GOOGLE_GENERATIVE_AI_|^CMD_API_KEY$|^OPENCODE_)/i

/** Minimal child environment for `run_command` — never passes provider credentials or keys. */
export function scrubbedChildEnv(
  base: NodeJS.ProcessEnv,
  config: StandaloneConfig,
): Record<string, string> {
  const allowKeys =
    process.platform === "win32"
      ? [
          "PATH",
          "PATHEXT",
          "SystemRoot",
          "SYSTEMROOT",
          "ComSpec",
          "COMSPEC",
          "WINDIR",
          "USERPROFILE",
          "HOMEDRIVE",
          "HOMEPATH",
          "APPDATA",
          "LOCALAPPDATA",
          "TEMP",
          "TMP",
          "NUMBER_OF_PROCESSORS",
          "OS",
          "LANG",
        ]
      : ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TERM", "TZ"]

  const declaredVar = config.credential.kind === "env" ? config.credential.variable : undefined
  const out: Record<string, string> = {}
  for (const key of allowKeys) {
    const val = base[key]
    if (val === undefined) continue
    if (key === declaredVar || SECRET_ENV_PATTERN.test(key)) continue
    out[key] = val
  }
  // R4-015 (round 3): coordinator-delivered worker context survives the
  // scrub -- the isolated per-child brief and id are set by the
  // coordinator itself (never inherited ambient values), so they are
  // copied explicitly. Secret-pattern keys still refuse.
  // Coordinator-set worker context (brief, id, board identity). These
  // keys are set by the coordinator itself -- never inherited ambient
  // values -- so they are copied explicitly. BASHWINK_BOARD_TOKEN is a
  // per-run bearer token deliberately delivered to THIS worker only;
  // it matches SECRET_ENV_PATTERN (TOKEN) by design, which is exactly
  // why it must be named here rather than weakening the pattern.
  for (const key of [
    "BASHWINK_CHILD_BRIEF",
    "BASHWINK_CHILD_ID",
    "BASHWINK_BOARD_RUN",
    "BASHWINK_BOARD_ACTOR",
    "BASHWINK_BOARD_TOKEN",
    "BW_R4_RUN_MARKER",
  ]) {
    // R4-014 (round 5): only EXPLICITLY COORDINATOR-SET values travel.
    // Callers that inherit ambient process.env (tools.ts fallbacks)
    // must not leak bearer keys to unrelated commands: board keys are
    // copied only when `base` is not the ambient environment itself --
    // marked by the coordinator setting BASHWINK_BOARD_RUN for THIS
    // dispatch (its three keys travel together, set by one site).
    const val = base[key]
    if (val === undefined) continue
    if (
      (key === "BASHWINK_BOARD_RUN" ||
        key === "BASHWINK_BOARD_ACTOR" ||
        key === "BASHWINK_BOARD_TOKEN") &&
      !(
        base["BASHWINK_BOARD_RUN"] !== undefined &&
        base["BASHWINK_BOARD_ACTOR"] !== undefined &&
        base["BASHWINK_BOARD_TOKEN"] !== undefined
      )
    )
      continue
    out[key] = val
  }
  return out
}

export function sanitizeSecretText(text: string, activeSecret?: string): string {
  let out = String(redact(text))
  if (activeSecret && activeSecret.length >= 4) {
    out = out.split(activeSecret).join("[REDACTED]")
  }
  return out
}

export function createStandaloneRecorder(
  evidenceDir: string,
  _runId: string,
  activeSecret?: string,
  extraSecrets: readonly string[] = [],
): EvidenceRecorder {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
  const secretValues = [
    ...(activeSecret && activeSecret.length >= 4 ? [activeSecret] : []),
    ...extraSecrets.filter((s) => s.length >= 4),
  ]
  return new EvidenceRecorder({
    directory: evidenceDir,
    file: "evidence.jsonl",
    ...(secretValues.length > 0 ? { secretValues } : {}),
  })
}

export function sanitizeRunSummary(
  record: RunSummaryRecord,
  activeSecret?: string,
): RunSummaryRecord {
  const scrub = (text: string) => sanitizeSecretText(text, activeSecret)
  return {
    ...record,
    prompt: scrub(record.prompt),
    ...(record.stopReason !== undefined ? { stopReason: scrub(record.stopReason) } : {}),
    commands: record.commands.map((c) => ({
      ...c,
      command: scrub(c.command),
      args: c.args.map(scrub),
    })),
    actions: record.actions.map((a) => ({
      ...a,
      summary: scrub(a.summary),
    })),
    ...(record.proofPack
      ? {
          proofPack: {
            ...record.proofPack,
            checks: record.proofPack.checks.map((ch) => ({
              ...ch,
              name: scrub(ch.name),
              ...(ch.command !== undefined ? { command: scrub(ch.command) } : {}),
            })),
            unverifiedReasons: record.proofPack.unverifiedReasons.map(scrub),
          },
        }
      : {}),
  }
}

/** Sealed evidence range for a run: entry count + prefix digest (R3-004). */
export function evidenceRangeOf(evidenceFile: string): {
  readonly entries: number
  readonly prefixDigest: string
} {
  let text = ""
  try {
    text = readFileSync(evidenceFile, "utf8")
  } catch {
    return { entries: 0, prefixDigest: createHash("sha256").update("").digest("hex") }
  }
  const lines = text.split("\n").filter((l) => l.trim() !== "")
  return {
    entries: lines.length,
    prefixDigest: createHash("sha256").update(lines.join("\n")).digest("hex"),
  }
}

/** Prefix digest over the first `entries` JSONL lines of an evidence file. */
export function evidencePrefixDigestAt(evidenceFile: string, entries: number): string | undefined {
  try {
    const lines = readFileSync(evidenceFile, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
    if (lines.length < entries) return undefined
    return createHash("sha256").update(lines.slice(0, entries).join("\n")).digest("hex")
  } catch {
    return undefined
  }
}

export function saveRunRecord(
  dataDir: string,
  record: RunSummaryRecord,
  activeSecret?: string,
): string {
  const runsDir = path.join(dataDir, "runs")
  mkdirSync(runsDir, { recursive: true, mode: 0o700 })
  const clean = sanitizeRunSummary(record, activeSecret)
  const target = path.join(runsDir, `${clean.runId}.json`)
  const temp = path.join(runsDir, `.${clean.runId}.${randomBytes(4).toString("hex")}.tmp`)
  writeFileSync(temp, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600, encoding: "utf8" })
  renameSync(temp, target)
  return target
}

export function loadRunRecord(dataDir: string, runId?: string): RunSummaryRecord | undefined {
  const runsDir = path.join(dataDir, "runs")
  if (!existsSync(runsDir)) return undefined
  if (runId) {
    const file = path.join(runsDir, `${runId}.json`)
    if (!existsSync(file)) return undefined
    try {
      return JSON.parse(readFileSync(file, "utf8")) as RunSummaryRecord
    } catch {
      return undefined
    }
  }
  const files = readdirSync(runsDir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("."))
    .sort()
  const latest = files.at(-1)
  if (!latest) return undefined
  try {
    return JSON.parse(readFileSync(path.join(runsDir, latest), "utf8")) as RunSummaryRecord
  } catch {
    return undefined
  }
}

export function listRunRecords(dataDir: string): readonly RunSummaryRecord[] {
  const runsDir = path.join(dataDir, "runs")
  if (!existsSync(runsDir)) return []
  const out: RunSummaryRecord[] = []
  for (const file of readdirSync(runsDir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("."))
    .sort()) {
    try {
      out.push(JSON.parse(readFileSync(path.join(runsDir, file), "utf8")) as RunSummaryRecord)
    } catch {
      // Skip unreadable run records; they can never bind a verification.
    }
  }
  return out
}

export function purgeExpiredArtifacts(
  dataDir: string,
  ttlDays: number,
  nowMs = Date.now(),
  options: { readonly includePromptHistory?: boolean } = {},
): {
  readonly deletedRuns: number
  readonly deletedSessions: number
  readonly clearedPromptHistory: boolean
} {
  if (!Number.isFinite(ttlDays) || ttlDays < 0) {
    throw new Error(`ttlDays must be a non-negative finite number (got ${ttlDays})`)
  }
  const cutoffMs = nowMs - ttlDays * 86_400_000
  const purgeDir = (subdir: "runs" | "sessions"): number => {
    const dir = path.join(dataDir, subdir)
    if (!existsSync(dir)) return 0
    let removed = 0
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue
      const full = path.join(dir, entry)
      try {
        const st = statSync(full)
        if (st.mtimeMs < cutoffMs) {
          unlinkSync(full)
          removed += 1
        }
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    return removed
  }
  let clearedPromptHistory = false
  const historyFile = path.join(dataDir, "prompt-history.json")
  if (existsSync(historyFile)) {
    try {
      const st = statSync(historyFile)
      if (options.includePromptHistory || ttlDays === 0 || st.mtimeMs < cutoffMs) {
        unlinkSync(historyFile)
        clearedPromptHistory = true
      }
    } catch {
      // Ignore unreadable history file.
    }
  }
  return {
    deletedRuns: purgeDir("runs"),
    deletedSessions: purgeDir("sessions"),
    clearedPromptHistory,
  }
}

export function findMissingFiles(files: readonly string[]): string[] {
  return files.filter((f) => !existsSync(f))
}

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "accept-edits",
  "smart",
  "auto",
  "manual",
  "ask",
]

export function isValidPermissionMode(value: string): value is PermissionMode {
  return (
    value === "accept-edits" ||
    value === "smart" ||
    value === "auto" ||
    value === "manual" ||
    value === "ask"
  )
}

export function nextPermissionMode(current: PermissionMode): PermissionMode {
  const idx = PERMISSION_MODES.indexOf(current)
  return PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length]!
}

export function permissionModeLabel(mode: PermissionMode, compact = false): string {
  if (compact) {
    if (mode === "accept-edits") return "edits"
    return mode
  }
  return mode
}

export interface WorkspacePermissionState {
  readonly mode: PermissionMode
  readonly rules: readonly SavedPermissionRule[]
  readonly updatedAt: string
}

interface PermissionsStoreFile {
  readonly version: 1
  readonly workspaces: Record<string, WorkspacePermissionState>
}

export function permissionsFilePath(configDirectory: string): string {
  return path.join(configDirectory, "permissions.json")
}

function emptyWorkspacePermissions(): WorkspacePermissionState {
  return { mode: "manual", rules: [], updatedAt: "" }
}

function readPermissionsStore(filePath: string): PermissionsStoreFile {
  if (!existsSync(filePath)) return { version: 1, workspaces: {} }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown
    if (typeof parsed !== "object" || parsed === null) return { version: 1, workspaces: {} }
    const obj = parsed as Record<string, unknown>
    if (
      obj["version"] !== 1 ||
      typeof obj["workspaces"] !== "object" ||
      obj["workspaces"] === null
    ) {
      return { version: 1, workspaces: {} }
    }
    const clean: Record<string, WorkspacePermissionState> = {}
    for (const [ws, entry] of Object.entries(obj["workspaces"] as Record<string, unknown>)) {
      if (typeof entry !== "object" || entry === null) continue
      const e = entry as Record<string, unknown>
      const rawMode =
        typeof e["mode"] === "string" && isValidPermissionMode(e["mode"]) ? e["mode"] : "manual"
      const updatedAt = typeof e["updatedAt"] === "string" ? e["updatedAt"] : ""
      // A legacy implicit default (accept-edits with no recorded timestamp) is ambiguous:
      // migrate it to manual. A saved choice carries updatedAt and is preserved verbatim.
      const mode = rawMode === "accept-edits" && updatedAt === "" ? "manual" : rawMode
      const rules: SavedPermissionRule[] = []
      if (Array.isArray(e["rules"])) {
        for (const r of e["rules"]) {
          if (typeof r !== "object" || r === null) continue
          const ro = r as Record<string, unknown>
          if (
            (ro["tool"] === "edit_file" || ro["tool"] === "run_command") &&
            typeof ro["pattern"] === "string" &&
            ro["pattern"].trim() !== ""
          ) {
            rules.push({
              tool: ro["tool"],
              pattern: ro["pattern"],
              grantedAt: typeof ro["grantedAt"] === "string" ? ro["grantedAt"] : "",
            })
          }
        }
      }
      clean[ws] = { mode, rules, updatedAt }
    }
    return { version: 1, workspaces: clean }
  } catch {
    return { version: 1, workspaces: {} }
  }
}

function writePermissionsStore(filePath: string, store: PermissionsStoreFile): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = path.join(dir, `.permissions.${randomBytes(4).toString("hex")}.tmp`)
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600, encoding: "utf8" })
  renameSync(temp, filePath)
}

export function loadWorkspacePermissions(
  configDirectory: string,
  workspace: string,
): WorkspacePermissionState {
  const canonical = canonicalWorkspace(workspace)
  const store = readPermissionsStore(permissionsFilePath(configDirectory))
  return store.workspaces[canonical] ?? emptyWorkspacePermissions()
}

export function setWorkspacePermissionMode(
  configDirectory: string,
  workspace: string,
  mode: PermissionMode,
): WorkspacePermissionState {
  const canonical = canonicalWorkspace(workspace)
  const file = permissionsFilePath(configDirectory)
  const store = readPermissionsStore(file)
  const current = store.workspaces[canonical] ?? emptyWorkspacePermissions()
  const updated: WorkspacePermissionState = {
    mode,
    rules: current.rules,
    updatedAt: new Date().toISOString(),
  }
  writePermissionsStore(file, {
    version: 1,
    workspaces: { ...store.workspaces, [canonical]: updated },
  })
  return updated
}

export function saveAlwaysPermissionRule(
  configDirectory: string,
  workspace: string,
  rule: {
    readonly tool: "edit_file" | "run_command"
    readonly pattern: string
  },
): WorkspacePermissionState {
  const canonical = canonicalWorkspace(workspace)
  const file = permissionsFilePath(configDirectory)
  const store = readPermissionsStore(file)
  const current = store.workspaces[canonical] ?? emptyWorkspacePermissions()
  const already = current.rules.some((r) => r.tool === rule.tool && r.pattern === rule.pattern)
  const nextRules = already
    ? current.rules
    : [
        ...current.rules,
        { tool: rule.tool, pattern: rule.pattern, grantedAt: new Date().toISOString() },
      ]
  const updated: WorkspacePermissionState = {
    mode: current.mode,
    rules: nextRules,
    updatedAt: new Date().toISOString(),
  }
  writePermissionsStore(file, {
    version: 1,
    workspaces: { ...store.workspaces, [canonical]: updated },
  })
  return updated
}

export function clearWorkspacePermissionRules(
  configDirectory: string,
  workspace: string,
): WorkspacePermissionState {
  const canonical = canonicalWorkspace(workspace)
  const file = permissionsFilePath(configDirectory)
  const store = readPermissionsStore(file)
  const current = store.workspaces[canonical] ?? emptyWorkspacePermissions()
  const updated: WorkspacePermissionState = {
    mode: current.mode,
    rules: [],
    updatedAt: new Date().toISOString(),
  }
  writePermissionsStore(file, {
    version: 1,
    workspaces: { ...store.workspaces, [canonical]: updated },
  })
  return updated
}

/**
 * Simple iterative glob matcher supporting `*` and `?` without regex compilation / ReDoS.
 * Ported cleanly after OpenCode `packages/core/src/util/wildcard.ts`.
 */
export function globMatch(pattern: string, candidate: string): boolean {
  let pi = 0
  let ci = 0
  let starIdx = -1
  let matchIdx = 0

  while (ci < candidate.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === candidate[ci])) {
      pi += 1
      ci += 1
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi
      matchIdx = ci
      pi += 1
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx += 1
      ci = matchIdx
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1
  return pi === pattern.length
}

function normalizeRuleCommandCandidate(candidate: string): string {
  const trimmed = candidate.trim()
  const idx = trimmed.search(/\s/)
  const head = idx === -1 ? trimmed : trimmed.slice(0, idx)
  const rest = idx === -1 ? "" : trimmed.slice(idx)
  const normHead = path
    .basename(head)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/, "")
  return `${normHead}${rest}`
}

export function matchesPermissionRule(
  rules: readonly SavedPermissionRule[],
  tool: "edit_file" | "run_command" | "execute_code" | "execute_code" | "execute_code",
  candidate: string,
): boolean {
  const normalized = tool === "run_command" ? normalizeRuleCommandCandidate(candidate) : candidate
  return rules.some(
    (rule) =>
      rule.tool === tool &&
      !(tool === "run_command" && rule.pattern.trim().toLowerCase() === "bun run *") &&
      (globMatch(rule.pattern, candidate) || globMatch(rule.pattern, normalized)),
  )
}

const PREFIX_SUBCOMMAND_RUNNERS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "cargo",
  "go",
  "pytest",
  "uv",
  "git",
  "tsc",
  "eslint",
  "oxlint",
])

const EXACT_ONLY_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "pwsh",
  "powershell",
  "cmd",
  "rm",
  "rmdir",
  "mv",
  "cp",
  "chmod",
  "chown",
  "chgrp",
  "curl",
  "wget",
  "nc",
  "ncat",
  "ssh",
  "scp",
  "rsync",
  "sudo",
  "su",
  "doas",
  "node",
  "python",
  "python3",
  "ruby",
  "perl",
  "env",
  "xargs",
])

export function suggestPermissionPattern(
  tool: "edit_file" | "run_command" | "execute_code" | "execute_code" | "execute_code",
  targetOrCommand: string,
  args: readonly string[] = [],
): { readonly pattern: string; readonly summary: string } {
  if (tool === "edit_file") {
    return {
      pattern: "*",
      summary: "All edits inside this workspace (`edit_file:*`)",
    }
  }
  const base = path
    .basename(targetOrCommand.trim())
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/, "")
  const full = [targetOrCommand, ...args].join(" ").trim()
  if (base === "bun" && args[0] === "run") {
    return { pattern: full, summary: `Exact command \`${full}\`` }
  }
  if (!base || EXACT_ONLY_COMMANDS.has(base)) {
    return {
      pattern: full,
      summary: `Exact command \`${full}\``,
    }
  }
  if (PREFIX_SUBCOMMAND_RUNNERS.has(base)) {
    const firstArg = (args[0] ?? "").trim()
    const secondArg = (args[1] ?? "").trim()
    if (
      firstArg !== "" &&
      !firstArg.startsWith("-") &&
      !["push", "reset", "clean", "rebase", "eval", "exec"].includes(firstArg.toLowerCase())
    ) {
      if (base === "npm" && firstArg === "run" && secondArg !== "" && !secondArg.startsWith("-")) {
        const pat = `${base} run ${secondArg} *`
        return { pattern: pat, summary: `Commands matching \`${pat}\`` }
      }
      const pat = `${base} ${firstArg} *`
      return { pattern: pat, summary: `Commands matching \`${pat}\`` }
    }
  }
  return {
    pattern: full,
    summary: `Exact command \`${full}\``,
  }
}

/**
 * Quote-aware shell comment stripper ported from Hermes `tools/approval_smart.py` (`_strip_shell_comments`).
 * Strips `#` comments outside quotes/escapes before risk classification or LLM review so hidden
 * prompt-injection text inside shell comments never bypasses analysis.
 */
export function stripShellComments(command: string): string {
  const lines = command.split("\n")
  const outLines: string[] = []
  let inSingle = false
  let inDouble = false

  for (const line of lines) {
    let i = 0
    let cutAt: number | undefined
    while (i < line.length) {
      const ch = line[i]!
      if (ch === "\\" && !inSingle) {
        i += 2
        continue
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble
      } else if (ch === "#" && !inSingle && !inDouble) {
        if (i === 0 || /\s|;|[|&()]/.test(line[i - 1]!)) {
          cutAt = i
          break
        }
      }
      i += 1
    }
    const kept = cutAt === undefined ? line : line.slice(0, cutAt).replace(/\s+$/, "")
    if (kept.trim() !== "") outLines.push(kept)
  }

  return outLines.join("\n")
}

export interface ActionSafetyAssessment {
  readonly hardBlockedFromAuto: boolean
  readonly autoSafeReadOnly: boolean
  readonly allowAlways: boolean
  readonly riskReason?: string
}

const HARD_RISK_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  {
    pattern:
      /(?:^|\s)rm\s+[^\n]*(?:-[rRf]*r[^\n]*-[rRf]*f|-[rRf]*f[^\n]*-[rRf]*r|-rf|-fr)\s+(?:\/|~|\*|\.\.)/,
    reason: "Recursive destructive `rm` against root, home, parent, or wildcard target",
  },
  {
    pattern:
      /(?:^|\s)(?:sudo|doas|su\s+-?|mkfs\b|fdisk\b|parted\b|shutdown\b|reboot\b|halt\b|dd\s+if=)/i,
    reason: "Privileged, disk-formatting, raw-device, or system power command",
  },
  {
    pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/,
    reason: "Fork bomb signature",
  },
  {
    pattern:
      /(?:curl|wget|fetch|nc|ncat|ssh|scp|rsync)\b[^\n]*(?:\|\s*(?:sh|bash|zsh|python|node)|\.ssh|\.aws|\.gnupg|API_KEY|SECRET|TOKEN)/i,
    reason: "Remote payload execution or credential/key-path network transfer",
  },
  {
    pattern: /(?:^|\s)git\s+(?:push\s+[^\n]*(?:--force|-f\b)|reset\s+--hard|clean\s+[^\n]*-f)/i,
    reason: "Destructive or history-rewriting git operation",
  },
  {
    pattern: /(?:^|\s)(?:chmod\s+(?:\+s|777)|chown\s+-R\s+root)\b/i,
    reason: "Unsafe permission/ownership escalation",
  },
]

const SAFE_READ_ONLY_EXECUTABLES = new Set([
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

const SAFE_GIT_READ_SUBCOMMANDS = new Set(["status", "diff", "log", "branch", "show", "rev-parse"])

function hasShellMetaChars(text: string): boolean {
  return /[|;&`<>]|\$\(/.test(text)
}

export function assessActionSafety(
  tool: "edit_file" | "run_command" | "execute_code" | "execute_code" | "execute_code",
  targetOrCommand: string,
  args: readonly string[] = [],
): ActionSafetyAssessment {
  if (tool === "edit_file") {
    return {
      hardBlockedFromAuto: false,
      autoSafeReadOnly: false,
      allowAlways: true,
    }
  }

  const normalizedCmd = path
    .basename(targetOrCommand.trim())
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/, "")
  const rawJoined = [normalizedCmd, ...args].join(" ")
  const stripped = stripShellComments(rawJoined)
  for (const rule of HARD_RISK_PATTERNS) {
    if (rule.pattern.test(stripped)) {
      return {
        hardBlockedFromAuto: true,
        autoSafeReadOnly: false,
        allowAlways: false,
        riskReason: rule.reason,
      }
    }
  }

  const base = path
    .basename(targetOrCommand.trim())
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/, "")
  const argJoined = args.join(" ")
  const hasEvalOrCodeArg = args.some(
    (a) =>
      a === "-e" ||
      a === "-c" ||
      a === "--eval" ||
      a.startsWith("--eval=") ||
      a.startsWith("-c") ||
      a.startsWith("-e"),
  )
  const hasFindExec =
    base === "find" && args.some((a) => a === "-exec" || a === "-execdir" || a === "-ok")
  const hasGitConfigOverride =
    base === "git" && args.some((a) => a === "-c" || a.startsWith("-c") || a === "--config-env")
  const inlineExecShell =
    base === "sh" ||
    base === "bash" ||
    base === "zsh" ||
    base === "dash" ||
    base === "fish" ||
    base === "pwsh" ||
    base === "powershell" ||
    base === "cmd" ||
    base === "env" ||
    base === "xargs" ||
    hasFindExec ||
    hasGitConfigOverride ||
    ((base === "node" ||
      base === "bun" ||
      base === "deno" ||
      base === "python" ||
      base === "python3" ||
      base === "perl" ||
      base === "ruby") &&
      hasEvalOrCodeArg)

  if (inlineExecShell) {
    return {
      hardBlockedFromAuto: true,
      autoSafeReadOnly: false,
      allowAlways: false,
      riskReason: `Inline shell or code execution via '${base}' requires explicit approval`,
    }
  }

  if (hasShellMetaChars(stripped)) {
    return {
      hardBlockedFromAuto: false,
      autoSafeReadOnly: false,
      allowAlways: true,
    }
  }

  if (SAFE_READ_ONLY_EXECUTABLES.has(base)) {
    return {
      hardBlockedFromAuto: false,
      autoSafeReadOnly: !argJoined.includes(".."),
      allowAlways: true,
    }
  }

  if (base === "git" && args[0] && SAFE_GIT_READ_SUBCOMMANDS.has(args[0].toLowerCase())) {
    return {
      hardBlockedFromAuto: false,
      autoSafeReadOnly: true,
      allowAlways: true,
    }
  }

  // Test/build runners (npm, pytest, go test, cargo test) execute project-defined code and scripts,
  // so they are never classified as autoSafeReadOnly.
  return {
    hardBlockedFromAuto: false,
    autoSafeReadOnly: false,
    allowAlways: true,
  }
}
