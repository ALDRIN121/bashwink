/**
 * Phase 4 CLI surfaces (BW-033..038, BW-072, BW-074, BW-078, BW-079, BW-097..102).
 *
 * These handlers are the production callers for the Phase 4 modules: the coordinator
 * scheduler, message board, budget ledger, evidence chain, handoff baton, tool
 * fingerprint audit, hypothesis ledger, team console controls, isolated execute_code,
 * and generated-program-as-skill review. Each is a thin, deterministic adapter over the
 * tested modules — no policy lives here, only argv parsing and rendering.
 *
 *   bashwink team validate --file <envelope.json> [--parent <grant.json>]
 *   bashwink team run --file <team.json> [--repo <dir>]
 *   bashwink team integrate --repo <dir> --base <commit>
 *   bashwink team board --run <id> post --from <member> --text <text> [--mention <member>]...
 *   bashwink team board --run <id> list
 *   bashwink team console --run <id> show|pause|resume|cancel
 *   bashwink team budget reserve --run <id> --child <id> --requests <n> --tokens <n> [--cost <usd>]
 *   bashwink team budget settle --run <id> --reservation <id> --requests <n> --tokens <n> [--cost <usd>]
 *   bashwink team budget release --run <id> --reservation <id>
 *   bashwink team budget show --run <id>
 *   bashwink handoff write --run <id> --phase <p> --goal <g> --contract <state> [--out <file>]
 *                          [--evidence-head <digest>] [--done <item>]... [--pending <item>]...
 *                          [--next <item>]... [--risk <item>]...
 *   bashwink handoff show [--file <baton.json>]
 *   bashwink skills audit --dir <skillDir> [--expected <digest>] [--kind skill|mcp]
 *   bashwink skills review --program-file <file> --run-record <programRun.json>
 *   bashwink debug ledger add --id <id> --claim <text> [--test <distinguishing test>]
 *   bashwink debug ledger evidence --id <id> --pointer <ref>
 *   bashwink debug ledger confirm --id <id>
 *   bashwink debug ledger refute --id <id> --reason <text>
 *   bashwink debug ledger root-cause
 *   bashwink debug ledger show
 *   bashwink sandbox suite
 *
 * State (board, budget, ledger, console) persists under <data>/phase4/<runId>/ as JSON so
 * separate CLI invocations compose like a real multi-agent session.
 */

import { spawnSync } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { constants as fsConstants } from "node:fs"
import {
  accessSync,
  statSync,
  closeSync,
  constants as fsConstants2,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import {
  MessageBoard,
  boardPostEqual,
  type BoardPost,
  type PersistedBoard,
  allocateWorktree,
  integrateChildren,
  patchDigest,
  releaseWorktree,
  scheduleChildren,
  validateChildArtifact,
  validateChildEnvelope,
  type ChildArtifact,
  type ChildEnvelope,
  type ChildResult,
  type ParentGrant,
} from "./coordinator.ts"
import { acquireFileLock } from "../../../bw-evidence/src/file-lock.ts"
import { executeCodeIsolated, nodeBinaryPath } from "./execute-code.ts"
import { NativeBackendUnavailable, runConfinedCommand } from "./native-backend.ts"
import {
  HypothesisLedger,
  PersistentDebugLedger,
  TeamConsole,
  auditTool,
  fingerprintToolDir,
  isToolAllowed,
  reviewGeneratedProgram,
} from "./phase4-audit.ts"
import {
  EvidenceChain,
  consumeHandoff,
  createHandoff,
  readHandoff,
  runSandboxNetworkCredentialSuite,
  writeHandoff,
  type HandoffBaton,
  type SharedBudget,
} from "./phase4-support.ts"
import { RunLedger } from "./run-ledger.ts"
import { loadRunRecord, sanitizeSecretText } from "./security.ts"
import { SkillCandidateStore } from "./skill-store.ts"
import { ToolTrustStore } from "./tool-trust.ts"
import { planDelegation, runDelegated } from "./delegation.ts"
import { classifySkillTrust } from "./skill-proposals.ts"
import type { SkillOrigin } from "./skill-proposals.ts"
import type { EvalTask } from "./skill-evaluation.ts"
import type { ProgramRunRecord } from "./execute-code.ts"
import type { StandaloneConfig } from "./types.ts"

export interface Phase4CliIO {
  write(text: string): void
  writeError(text: string): void
}

export interface Phase4CliContext {
  readonly cwd: string
  readonly dataDir: string
  readonly config?: StandaloneConfig
  /**
   * R4-001: trusted parent authority derived from runtime state in
   * terminal.ts (saved config model + workspace trust), NEVER from the
   * spec file. Spec-supplied parents are intersected with this grant —
   * a spec can only narrow, never widen.
   */
  readonly trustedParent?: ParentGrant
}

/**
 * R4-024: run ids arrive from argv and become directory names. They must
 * be canonical identifiers -- sanitizing here silently COLLIDES distinct
 * runs onto one directory, so malformed ids refuse instead.
 */
const RUN_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
function phase4Dir(dataDir: string, runId: string): string {
  if (!RUN_ID_SAFE.test(runId)) throw new Error(`invalid run id '${runId}'`)
  return path.join(dataDir, "phase4", runId)
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx === -1 ? undefined : args[idx + 1]
}

function readRepeated(args: readonly string[], flag: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined) out.push(args[i + 1]!)
  }
  return out
}

function readJsonFile(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8")) as unknown
}

function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function gitOut(
  cwd: string,
  args: readonly string[],
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", [...args], { cwd, encoding: "utf8", timeout: 60_000 })
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}

// ---------------------------------------------------------------------------
// team validate / run / integrate (BW-033..038, BW-073, BW-099)
// ---------------------------------------------------------------------------

function defaultParentGrant(config?: StandaloneConfig): ParentGrant {
  if (config === undefined)
    throw new Error(
      "no saved standalone config: run `bashwink setup` first (refusing to invent parent authority)",
    )
  return {
    tools: ["list_files", "read_file", "search_code", "edit_file", "run_command", "execute_code"],
    writablePaths: ["."],
    readablePaths: ["."],
    network: false,
    credentials: [],
    budget: { maxRequests: 10_000, maxTokens: 10_000_000, maxSteps: 200, timeoutMs: 1_800_000 },
    model: config.model,
  }
}

/**
 * R4-001: complete-schema validation for spec-supplied grants/envelopes.
 * A malformed half-object never reaches subset logic -- every field the
 * authority intersection reads is checked for shape first (arrays of
 * strings, boolean network/cancellable, finite positive-integer budgets,
 * model string). Problems collect; the caller refuses before any spawn.
 */
function grantSchemaProblems(label: string, raw: unknown): string[] {
  const problems: string[] = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return [`${label} must be a JSON object`]
  const g = raw as Record<string, unknown>
  const strArray = (field: string): void => {
    const v = g[field]
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || (x as string).length === 0))
      problems.push(`${label} ${field} must be an array of non-empty strings`)
  }
  strArray("tools")
  strArray("writablePaths")
  strArray("readablePaths")
  strArray("credentials")
  if (typeof g["network"] !== "boolean") problems.push(`${label} network must be a boolean`)
  if (typeof g["model"] !== "string" || (g["model"] as string).length === 0)
    problems.push(`${label} model must be a non-empty string`)
  const b = g["budget"] as Record<string, unknown> | undefined
  if (b === null || typeof b !== "object" || Array.isArray(b)) {
    problems.push(`${label} budget is required`)
  } else {
    for (const f of ["maxRequests", "maxTokens", "maxSteps", "timeoutMs"]) {
      const v = b[f]
      if (typeof v !== "number" || !Number.isSafeInteger(v) || (v as number) <= 0)
        problems.push(`${label} budget ${f} must be a positive integer`)
    }
    if (b["maxCostUsd"] !== undefined) {
      const v = b["maxCostUsd"]
      if (typeof v !== "number" || !Number.isFinite(v) || (v as number) < 0)
        problems.push(`${label} budget maxCostUsd must be finite and non-negative`)
    }
  }
  return problems
}

function envelopeSchemaProblems(raw: unknown): string[] {
  const problems: string[] = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return ["envelope must be a JSON object"]
  const e = raw as Record<string, unknown>
  if (typeof e["id"] !== "string" || (e["id"] as string).length === 0)
    problems.push("envelope id is required")
  else if (!RUN_ID_SAFE.test(e["id"] as string))
    problems.push(`envelope id '${String(e["id"])}' is not a canonical identifier`)
  if (typeof e["goal"] !== "string" || (e["goal"] as string).trim().length === 0)
    problems.push("envelope goal is required")
  if (e["mode"] !== "read" && e["mode"] !== "write")
    problems.push(`child mode '${String(e["mode"])}' must be 'write' or 'read'`)
  for (const f of ["tools", "readablePaths", "writablePaths", "credentials", "testChecks"]) {
    const v = e[f]
    // R4-001 (round 5): empty strings refuse (an empty scope would
    // normalize to the whole workspace downstream).
    if (
      !Array.isArray(v) ||
      v.some((x) => typeof x !== "string" || (x as string).trim().length === 0)
    )
      problems.push(`envelope ${f} must be an array of non-empty strings`)
  }
  if (typeof e["model"] !== "string" || (e["model"] as string).length === 0)
    problems.push("envelope model is required")
  if (typeof e["network"] !== "boolean") problems.push("envelope network must be a boolean")
  if (typeof e["cancellable"] !== "boolean") problems.push("envelope cancellable must be a boolean")
  if (!Number.isSafeInteger(e["depth"]) || (e["depth"] as number) !== 0)
    problems.push(`envelope depth must be exactly 0 (got ${String(e["depth"])})`)
  problems.push(
    ...grantSchemaProblems("envelope", {
      tools: e["tools"],
      writablePaths: e["writablePaths"],
      readablePaths: e["readablePaths"],
      credentials: e["credentials"],
      network: e["network"],
      model: e["model"],
      budget: e["budget"],
    }).filter(
      (x) =>
        !x.startsWith("envelope tools") &&
        !x.startsWith("envelope writablePaths") &&
        !x.startsWith("envelope readablePaths") &&
        !x.startsWith("envelope credentials") &&
        !x.startsWith("envelope network") &&
        !x.startsWith("envelope model"),
    ),
  )
  return problems
}

/**
 * R4-001: intersect a spec-supplied parent with trusted runtime authority.
 * The spec may only NARROW (fewer tools, tighter paths/budgets); any
 * widening dimension refuses the whole run before any spawn.
 */
function intersectParent(trusted: ParentGrant, specParent: ParentGrant | undefined): ParentGrant {
  if (specParent === undefined) return trusted
  // R4-001: schema first -- a malformed half-object never reaches subset logic.
  const schema = grantSchemaProblems("spec parent", specParent)
  if (schema.length > 0)
    throw new Error(`spec parent authority refused (malformed): ${schema.join("; ")}`)
  const problems: string[] = []
  for (const tool of specParent.tools)
    if (!trusted.tools.includes(tool))
      problems.push(`spec parent widens tools: '${tool}' not in trusted grant`)
  if (specParent.network && !trusted.network) problems.push("spec parent widens network")
  for (const cred of specParent.credentials)
    if (!trusted.credentials.includes(cred))
      problems.push(`spec parent widens credentials: '${cred}'`)
  if (specParent.model !== trusted.model)
    problems.push(
      `spec parent model '${specParent.model}' differs from trusted model '${trusted.model}'`,
    )
  const b = specParent.budget
  const tb = trusted.budget
  if (
    b.maxRequests > tb.maxRequests ||
    b.maxTokens > tb.maxTokens ||
    b.maxSteps > tb.maxSteps ||
    b.timeoutMs > tb.timeoutMs
  )
    problems.push("spec parent widens the trusted budget")
  // R4-005: a priced cap NARROWER than an uncapped trusted grant is a
  // legitimate narrowing (the trusted grant is fixed generous runtime
  // authority). Only widening a PRICED trusted cap refuses.
  if (b.maxCostUsd !== undefined && tb.maxCostUsd !== undefined && b.maxCostUsd > tb.maxCostUsd)
    problems.push("spec parent widens the trusted cost budget")
  for (const rel of specParent.writablePaths)
    if (!withinTrustedScopes(trusted.writablePaths, rel))
      problems.push(`spec parent widens writable path '${rel}'`)
  for (const rel of specParent.readablePaths)
    if (!withinTrustedScopes(trusted.readablePaths, rel))
      problems.push(`spec parent widens readable path '${rel}'`)
  if (problems.length > 0)
    throw new Error(`spec parent authority refused (widening): ${problems.join("; ")}`)
  return specParent
}

function withinTrustedScopes(scopes: readonly string[], rel: string): boolean {
  const target = path.posix.normalize(rel.replace(/\\/g, "/"))
  return scopes.some((scope) => {
    const s = path.posix.normalize(scope.replace(/\\/g, "/"))
    if (s === "." || s === "") return !target.startsWith("../") && target !== ".."
    return target === s || target.startsWith(s.endsWith("/") ? s : `${s}/`)
  })
}

function trustedParentFor(ctx: Phase4CliContext): ParentGrant {
  return ctx.trustedParent ?? defaultParentGrant(ctx.config)
}

async function handleTeamValidate(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const file = readFlag(args, "--file")
  if (!file) {
    io.writeError("usage: bashwink team validate --file <envelope.json> [--parent <grant.json>]\n")
    return 2
  }
  let envelope: ChildEnvelope
  try {
    envelope = readJsonFile(path.resolve(ctx.cwd, file)) as ChildEnvelope
  } catch (error) {
    io.writeError(
      `cannot read envelope: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return 1
  }
  // Shaped the same way validateChildEnvelope expects; missing fields fail as problems,
  // never as a thrown TypeError.
  // R4-001: complete schema (every field the authority logic reads).
  const problems = envelopeSchemaProblems(envelope)
  if (problems.length > 0) {
    io.writeError(`envelope malformed:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`)
    return 1
  }
  const parentFile = readFlag(args, "--parent")
  let parent: ParentGrant
  try {
    const trusted = trustedParentFor(ctx)
    parent = parentFile
      ? intersectParent(trusted, readJsonFile(path.resolve(ctx.cwd, parentFile)) as ParentGrant)
      : trusted
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  try {
    const validationProblems = validateChildEnvelope(envelope, parent)
    if (validationProblems.length > 0) {
      io.writeError(`envelope rejected:\n${validationProblems.map((p) => `  - ${p}`).join("\n")}\n`)
      return 1
    }
  } catch (error) {
    io.writeError(`envelope rejected: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  io.write(
    `envelope '${envelope.id}' valid (mode=${envelope.mode}, writable=${envelope.writablePaths.join(",") || "none"})\n`,
  )
  return 0
}

interface TeamSpec {
  readonly parent?: ParentGrant
  readonly children: readonly ChildEnvelope[]
  readonly executor?: {
    readonly kind: "shell"
    readonly command: string
    readonly args: readonly string[]
  }
}

/**
 * R4-001: dispatch-time grant enforcement for shell executors. The spec's
 * shell command is an operator-supplied worker program; it runs ONLY when
 * the envelope actually grants the capabilities the dispatch needs:
 *  - write children need edit_file (or run_command for shell workers) AND a
 *    worktree; read children must never gain write effects (artifact gate
 *    refuses their changed paths, but dispatch must not even launch them
 *    in the main checkout);
 *  - network/credential access is never inherited implicitly: scrubbed env
 *    carries only explicitly granted credential NAMES.
 * Unsupported combinations refuse BEFORE spawn.
 */
function assertShellDispatchAllowed(
  envelope: ChildEnvelope,
  worktree: string | null,
  repoDir: string,
): void {
  if (envelope.mode === "read") {
    // R4-001: a read worker MAY run -- but only confined with ZERO
    // writable roots, so any write attempt fails at the kernel boundary
    // and the artifact gate still refuses reported changed paths. The
    // child must carry run_command itself; no network by construction.
    if (!envelope.tools.includes("run_command"))
      throw new Error(
        `read child '${envelope.id}' lacks run_command in its own grant for confined shell dispatch (refusing before launch)`,
      )
    if (envelope.network)
      throw new Error(
        `read child '${envelope.id}' requests network access; confined dispatch denies network by construction (refusing before launch)`,
      )
    if (envelope.writablePaths.length > 0)
      throw new Error(
        `read child '${envelope.id}' declares writable paths (read-only grant violated; refusing before launch)`,
      )
  }
  if (envelope.mode === "write") {
    if (worktree === null)
      throw new Error(
        `write child '${envelope.id}' requires an isolated worktree (never the main checkout)`,
      )
    const realWorktree = (() => {
      try {
        return realpathSync(worktree)
      } catch {
        return worktree
      }
    })()
    const realRepo = (() => {
      try {
        return realpathSync(repoDir)
      } catch {
        return repoDir
      }
    })()
    if (realWorktree === realRepo)
      throw new Error(`write child '${envelope.id}' would run in the main checkout (refused)`)
    // R4-001: the CHILD grant must carry the actual executor capability.
    // A parent-only grant never authorizes a shell worker, and edit_file
    // alone does not authorize spawning a host process.
    if (!envelope.tools.includes("run_command"))
      throw new Error(
        `write child '${envelope.id}' lacks run_command in its own grant for shell dispatch (parent grant alone never suffices; edit_file does not authorize process spawn)`,
      )
    if (envelope.network)
      throw new Error(
        `write child '${envelope.id}' requests network access; confined dispatch denies network by construction (refusing before launch)`,
      )
  }
  void envelope
}

/**
 * R4-001: confined shell dispatch. The worker runs through the qualified
 * native backend with writable roots = exactly the child's declared
 * writable scopes (inside its worktree). Refusal (platform/probe/drift)
 * throws BEFORE any launch -- there is no host fallback.
 */
async function confinedShell(
  ctx: { readonly config?: StandaloneConfig },
  envelope: ChildEnvelope,
  worktree: string,
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  readonly exitCode: number | null
  readonly output: string
  readonly policyDigest: string
}> {
  if (ctx.config === undefined)
    throw new Error("team dispatch requires a saved config (refusing to invent authority)")
  const writableRoots = envelope.writablePaths.map((rel) => path.resolve(worktree, rel))
  // R4-001: the operator-declared worker program (an existing file arg,
  // e.g. `node worker.cjs`) must be READABLE under the policy. Grant read
  // for exactly those declared program files -- never write, never wider.
  // R4-001 (round 3): reads = declared envelope scopes + writable roots
  // + existing-file argv programs (operator-declared worker). Host-cwd
  // relative args resolve against the WORKTREE, never the operator cwd.
  const declaredReads = envelope.readablePaths.map((rel) => path.resolve(worktree, rel))
  // R4-001 (round 5): only the SPEC-DECLARED program file (args[0] of
  // the operator's executor spec, e.g. `node worker.cjs`) receives a
  // read grant -- it is operator-declared authority, not ambient argv.
  // Every other arg gets NO implicit read regardless of where it
  // points; the kernel denies and the caller sees the failure.
  const argFiles: string[] = []
  for (const a of args.slice(0, 1)) {
    const abs = path.isAbsolute(a) ? path.resolve(a) : path.resolve(worktree, a)
    try {
      if (existsSync(abs) && statSync(abs).isFile()) argFiles.push(abs)
    } catch {
      /* not a file arg */
    }
  }
  const readableRoots = [...new Set([...declaredReads, ...writableRoots, ...argFiles])]
  const resolved = await runConfinedCommand({
    config: ctx.config,
    workDir: worktree,
    writableRoots,
    ...(readableRoots.length > 0 ? { readableRoots } : {}),
    executable: resolveCommandExecutable(command),
    args: [...args],
    cwd: worktree,
    env,
    timeoutMs,
    // R4-013: scheduler cancellation/deadline propagates into the backend
    // (process-group kill + descendant retirement), never a fire-and-forget race.
    ...(signal !== undefined ? { signal } : {}),
  })
  return {
    exitCode: resolved.exitCode,
    output: resolved.output,
    policyDigest: resolved.policyDigest,
  }
}

async function handleTeamRun(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const file = readFlag(args, "--file")
  if (!file) {
    io.writeError("usage: bashwink team run --file <team.json> [--repo <dir>]\n")
    return 2
  }
  const spec = readJsonFile(path.resolve(ctx.cwd, file)) as TeamSpec
  // R4-001 (round 5): an empty team refuses before any state creation --
  // `[].every(...)` vacuously succeeding is not a successful run.
  if (!Array.isArray(spec.children) || spec.children.length === 0) {
    io.writeError(
      "team spec declares no children; refusing (empty teams produce no work and no state)\n",
    )
    return 1
  }
  // R4-001: complete child schemas before ANY authority logic or spawn.
  for (const c of spec.children) {
    const schemaProblems = envelopeSchemaProblems(c)
    if (schemaProblems.length > 0)
      throw new Error(
        `envelope '${(c as Partial<ChildEnvelope>).id ?? "?"}' malformed: ${schemaProblems.join("; ")}`,
      )
  }
  // R4-001/R4-022 (round 5): executor shape validates BEFORE any state
  // creation or allocation -- a malformed executor never leaves a ledger
  // or worktree behind.
  {
    const executorProgramFlag = readFlag(args, "--executor-program")
    const ex = spec.executor as { kind?: unknown; command?: unknown; args?: unknown } | undefined
    const hasProgram = executorProgramFlag !== undefined && executorProgramFlag.length > 0
    const hasShell =
      ex !== undefined &&
      ex.kind === "shell" &&
      typeof ex.command === "string" &&
      (ex.command as string).length > 0 &&
      Array.isArray(ex.args) &&
      (ex.args as unknown[]).every((a) => typeof a === "string")
    if (!hasProgram && !hasShell) {
      io.writeError(
        'spec executor refused: provide --executor-program <file> or executor {kind:"shell", command, args} in the spec (validated before allocation)\n',
      )
      return 1
    }
    if (hasShell && !Array.isArray(ex!.args || [])) {
      io.writeError("spec executor args must be an array (validated before allocation)\n")
      return 1
    }
  }
  const repoDir = path.resolve(ctx.cwd, readFlag(args, "--repo") ?? ctx.cwd)
  // R4-010: pin the base BEFORE allocation/execution; every observation
  // below diffs against this recorded commit, never a moved live HEAD.
  const pinnedBase = baseCommitOf(repoDir)
  const parent = intersectParent(trustedParentFor(ctx), spec.parent)
  const chain = new EvidenceChain()
  // BW-097: the run's durable ledger — scheduler reserves/settles through it,
  // `team budget` reads the same file. A resumed run reopens it (pending
  // holds survive; nothing is double-spent).
  const runId = readFlag(args, "--run") ?? `team-${Date.now()}`
  const ledger = openRunLedger(
    ctx,
    runId,
    parent,
    spec.children.map((c) => c.id),
  )
  // BW-100: persisted board with the coordinator + child ids as members.
  const boardMembers = ["coordinator", "parent", ...spec.children.map((c) => c.id)]
  const board = loadFileBoard(ctx, runId, boardMembers)
  const worktrees: { worktree: string; branch?: string }[] = []
  const executorProgram = readFlag(args, "--executor-program")
  const executor = async (input: {
    envelope: ChildEnvelope
    worktree: string | null
    branch: string | null
    signal?: AbortSignal
  }) => {
    const { envelope, worktree } = input
    const signal = input.signal
    if (executorProgram !== undefined) {
      // R4-001: the CHILD grant must carry execute_code itself. A
      // parent-only grant never authorizes program dispatch (the old &&
      // guard let the parent alone permit it).
      if (!envelope.tools.includes("execute_code"))
        throw new Error(
          `child '${envelope.id}' lacks execute_code in its own grant (program executor refused; parent grant alone never suffices)`,
        )
      // Deterministic production executor: run the declared program file sandboxed
      // (BW-098) with the child's goal as its input; the artifact carries real evidence.
      if (ctx.config === undefined)
        throw new Error("team run requires a saved config for execute_code")
      const programText = readFileSync(path.resolve(ctx.cwd, executorProgram), "utf8")
      const record = await executeCodeIsolated({
        config: ctx.config,
        programId: envelope.id,
        programText,
        ...(signal !== undefined ? { signal } : {}),
        runtimePath: nodeBinaryPath(),
        timeoutMs: envelope.budget.timeoutMs,
      })
      chain.append(envelope.id, "execute_code", JSON.stringify(record))
      // R4-010: sandboxed programs cannot write the project tree (scratch
      // only), so changed paths come from the worktree observation; the
      // program's own exit is NOT the test result — declared checks run
      // against the resulting tree.
      const changedPaths = worktree !== null ? observedChangedPaths(worktree, pinnedBase) : []
      const checks =
        worktree !== null
          ? await runChecksAndReobserve(
              requireConfig(ctx),
              envelope,
              worktree,
              pinnedBase,
              envelope.budget.timeoutMs,
              signal,
            )
          : envelope.mode === "read"
            ? // R4-010 (round 3): read-only verifier -- declared checks run
              // confined against the repo tree at the pinned base with
              // ZERO writable roots. The kernel denies any write; the
              // re-observation drift check still applies.
              await runChecksAndReobserve(
                requireConfig(ctx),
                envelope,
                repoDir,
                pinnedBase,
                envelope.budget.timeoutMs,
                signal,
              )
            : null
      const checksPassed = checks !== null && checks.failedCheck === null && !checks.drifted
      // R4-010: a nonzero program exit NEVER yields 'done', even with
      // passing checks; the patch identity is over the observed diff.
      const programOk = record.outcome === "completed" && record.exitCode === 0
      const measuredOutput = record.output ?? ""
      const artifact: ChildArtifact = {
        childId: envelope.id,
        changedPaths,
        patchId: worktree !== null ? patchDigest(observedDiffText(worktree, pinnedBase)) : null,
        commitId: null,
        testExitCode: checks === null ? null : checks.failedCheck === null ? 0 : checks.exitCode,
        ...(checks !== null ? { checkRecords: checks.checkRecords } : {}),
        ...(checks !== null ? { observedTreeDigest: checks.observedTreeDigest } : {}),
        knownRisks: [
          ...(programOk ? [] : [`program exit ${String(record.exitCode)}`]),
          ...(checksPassed
            ? []
            : [`declared check failed: ${checks?.failedCheck ?? "(no worktree)"}`]),
          ...(checks?.drifted
            ? ["declared check modified the tested tree (re-observation drift)"]
            : []),
        ],
        claim: programOk && checksPassed ? "done" : "failed",
        // R4-005: measured usage -- one request, the program's own output
        // estimate. Cost is a measurement: absent means unpriced, and the
        // settlement refuses to book it as free under a hard cap.
        requestsUsed: 1,
        tokensUsed: estimateTokens(programText) + estimateTokens(measuredOutput),
        stepsUsed: 1,
        ...(envelope.budget.maxCostUsd === 0 ? { costUsd: 0 } : {}),
      }
      // R4-004: per-actor evidence chain linked into the coordinator index.
      recordChildEvent(ledger, envelope.id, "execute_code", {
        outcome: record.outcome,
        exitCode: record.exitCode,
        changedPaths,
        testExitCode: artifact.testExitCode,
        checkRecords: artifact.checkRecords ?? [],
      })
      return artifact
    }
    if (spec.executor?.kind === "shell") {
      assertShellDispatchAllowed(envelope, worktree, repoDir)
      // {{childId}} / {{worktree}} placeholders bind per-child data the spec cannot name
      // statically (e.g. node worker.cjs {{childId}} writes src/dir<child-specific>/).
      const subst = (s: string): string =>
        s.replaceAll("{{childId}}", envelope.id).replaceAll("{{worktree}}", worktree ?? repoDir)
      const env = {
        ...scrubbedChildEnv(envelope),
        // R4-014 (round 3): sender-specific board identity for the worker.
        // The worker posts/waits as ITSELF only (its own actor + token),
        // never via a shared coordinator credential.
        BASHWINK_BOARD_RUN: runId,
        BASHWINK_BOARD_ACTOR: envelope.id,
        BASHWINK_BOARD_TOKEN: boardTokenFor(ctx, runId, envelope.id) ?? "",
      }
      // R4-001: confined dispatch only. No host fallback -- a refusal here
      // fails the child with zero launches.
      let r: { status: number | null; stdout: string; stderr: string }
      try {
        const confined = await confinedShell(
          ctx,
          envelope,
          worktree ?? repoDir,
          spec.executor.command,
          spec.executor.args.map(subst),
          env,
          envelope.budget.timeoutMs,
          signal,
        )
        r = {
          status: confined.exitCode,
          stdout: confined.output,
          stderr: "",
        }
        chain.append(envelope.id, "confined-dispatch", `policyDigest=${confined.policyDigest}`)
      } catch (error) {
        const reason =
          error instanceof NativeBackendUnavailable
            ? `confined dispatch refused: ${error.reason}`
            : `confined dispatch failed: ${error instanceof Error ? error.message : String(error)}`
        // R4-004: a refusal is coordinator-authored truth -- record it in
        // the child's chain (zero launches) instead of leaving no evidence.
        recordChildEvent(ledger, envelope.id, "shell-refused", { reason, launches: 0 })
        throw new Error(reason)
      }
      const changedPaths = worktree !== null ? observedChangedPaths(worktree, pinnedBase) : []
      // R4-010: the worker's own exit is work evidence, not the test result.
      // Declared checks run independently against the resulting tree, then
      // the tree is re-observed -- a check that modified it invalidates
      // the artifact instead of silently joining the patch.
      const checks =
        worktree !== null
          ? await runChecksAndReobserve(
              requireConfig(ctx),
              envelope,
              worktree,
              pinnedBase,
              envelope.budget.timeoutMs,
              signal,
            )
          : envelope.mode === "read"
            ? // R4-010 (round 3): read-only verifier -- declared checks run
              // confined against the repo tree at the pinned base with
              // ZERO writable roots. The kernel denies any write; the
              // re-observation drift check still applies.
              await runChecksAndReobserve(
                requireConfig(ctx),
                envelope,
                repoDir,
                pinnedBase,
                envelope.budget.timeoutMs,
                signal,
              )
            : null
      const checksPassed = checks !== null && checks.failedCheck === null && !checks.drifted
      const artifact: ChildArtifact = {
        childId: envelope.id,
        changedPaths,
        // R4-010: exact patch identity over the observed diff bytes (paths
        // alone never satisfy the writer gate).
        patchId: worktree !== null ? patchDigest(observedDiffText(worktree, pinnedBase)) : null,
        commitId: null,
        testExitCode: checks === null ? null : checks.failedCheck === null ? 0 : checks.exitCode,
        ...(checks !== null ? { checkRecords: checks.checkRecords } : {}),
        ...(checks !== null ? { observedTreeDigest: checks.observedTreeDigest } : {}),
        knownRisks: [
          ...(checksPassed
            ? []
            : [`declared check failed: ${checks?.failedCheck ?? "(no worktree)"}`]),
          ...(checks?.drifted
            ? ["declared check modified the tested tree (re-observation drift)"]
            : []),
          ...(r.status === 0
            ? []
            : [`worker exit ${String(r.status)}: ${(r.stdout ?? "").slice(0, 300)}`]),
        ],
        claim: r.status === 0 && checksPassed ? "done" : "failed",
        // R4-005: measured usage; cost stays absent unless explicitly free.
        requestsUsed: 1,
        tokensUsed: estimateTokens(r.stdout ?? ""),
        stepsUsed: 1,
        ...(envelope.budget.maxCostUsd === 0 ? { costUsd: 0 } : {}),
      }
      chain.append(envelope.id, "shell", (r.stdout ?? "") + (r.stderr ?? ""))
      // R4-004: per-actor evidence chain linked into the coordinator index.
      recordChildEvent(ledger, envelope.id, "shell", {
        exitCode: r.status,
        changedPaths,
        testExitCode: artifact.testExitCode,
        checkRecords: artifact.checkRecords ?? [],
      })
      return artifact
    }
    throw new Error("team run requires --executor-program <file> or a shell executor in the spec")
  }
  const results = await scheduleChildren(spec.children, parent, {
    repoDir,
    baseCommit: pinnedBase,
    executor,
    // R4-022 (round 5): grant/config/source preparation BEFORE the claim.
    prepare: ({ envelope, worktree }) => {
      if (executorProgram !== undefined) {
        if (!envelope.tools.includes("execute_code"))
          throw new Error(
            `child '${envelope.id}' lacks execute_code in its own grant (program executor refused; parent grant alone never suffices)`,
          )
        if (ctx.config === undefined)
          throw new Error("team run requires a saved config for execute_code")
        // Source loads now (zero-launch if missing) rather than after claim.
        readFileSync(path.resolve(ctx.cwd, executorProgram), "utf8")
      } else if (spec.executor?.kind === "shell") {
        assertShellDispatchAllowed(envelope, worktree, repoDir)
        if (ctx.config === undefined)
          throw new Error("team dispatch requires a saved config (refusing to invent authority)")
      }
    },
    ledger,
    board,
    console: loadTeamConsole(ctx, runId),
    // R4-014: external CLI posts reach this run's waiters cross-process.
    boardRefresh: () => board.refresh(),
    // R4-005: shared run ceilings from the validated parent grant.
    maxTotalSteps: parent.budget.maxSteps,
    deadlineMs: parent.budget.timeoutMs,
  })
  const stateDir = phase4Dir(ctx.dataDir, runId)
  // BW-100: persist the board after the run so a later CLI invocation sees the
  // exact posts the scheduler delivered.
  saveBoard(ctx, runId, board, boardMembers)
  // R4-004/R4-010: undispatched children (blocked/rejected/cancelled)
  // get coordinator-authored events first -- otherwise verification
  // throws and a failed run's results are never persisted.
  recordUndispatchedOutcomes(ledger, results)
  const actorCheck = ledger.verifyActors(spec.children.map((c) => c.id))
  if (!actorCheck.ok)
    throw new Error(`actor evidence verification failed: ${actorCheck.reason ?? "unknown"}`)
  for (const r of results) {
    if (r.worktree !== undefined)
      worktrees.push({
        worktree: r.worktree,
        ...(r.branch !== undefined ? { branch: r.branch } : {}),
      })
  }
  writeResultsPreservingPrior(stateDir, results)
  writeJsonFile(path.join(stateDir, "evidence-chain.json"), chain.all())
  for (const r of results) {
    io.write(
      `${r.envelope.id}: ${r.status}${r.reasons.length > 0 ? ` (${r.reasons.join("; ")})` : ""}\n`,
    )
  }
  const allOk = results.every((r) => r.status === "succeeded")
  // Worktrees stay for integration/inspection; release is an explicit team integrate step.
  void worktrees
  return allOk ? 0 : 1
}

/**
 * R4-010: the pinned base commit for a run's worktrees. Resolution failure
 * passes `undefined` through as an explicit error at observation time —
 * never silently diffs against the wrong base.
 */
/**
 * R4-004: record one lifecycle event in a child's exclusive evidence chain
 * and link the new head into the coordinator index immediately — the index
 * is the authority `verifyActors` checks on reopen/resume, so linking must
 * happen during the run, not as an afterthought.
 */
function recordChildEvent(
  ledger: RunLedger,
  childId: string,
  tool: string,
  payload: Record<string, unknown>,
): void {
  // R4-024: a malformed actor id must never reach a filename. Its
  // diagnostic lives in the coordinator-owned results record (which
  // already carries envelope id + reasons); only canonical ids get
  // actor evidence files.
  if (!RUN_ID_SAFE.test(childId)) return
  const recorder = ledger.actorRecorder(childId)
  const file = path.join(ledger.dir, `evidence-${childId}.jsonl`)
  recorder.recordTool("after", { id: `${childId}:${tool}`, tool, sessionID: ledger.runId }, payload)
  ledger.linkActorHead(childId, file, recorder.head, recorder.length)
  // R4-004: bind the actor's session on first link (idempotent thereafter;
  // a conflicting rebind refuses inside bindActorSession).
  ledger.bindActorSession(childId, ledger.runId)
}

/**
 * R4-004/R4-010: coordinator-authored evidence for children that never
 * dispatched (blocked dependency, rejected envelope, cancelled). Without
 * a linked event, verifyActors(expected) threw AFTER scheduling and
 * results.json was never persisted -- a failed run vanished entirely.
 * These events are authored by the coordinator, never by the child.
 */
/**
 * R4-003 (round 5): resume merges prior results instead of overwriting --
 * completed outcomes from a crashed/interrupted attempt survive a second
 * invocation; the new attempt's records win only for children it actually
 * re-ran (fresh status this invocation).
 */
function writeResultsPreservingPrior(stateDir: string, results: readonly ChildResult[]): void {
  const file = path.join(stateDir, "results.json")
  let merged = [...results]
  if (existsSync(file)) {
    try {
      const prior = readJsonFile(file) as ChildResult[]
      const priorById = new Map(prior.map((r) => [r.envelope.id, r]))
      merged = results.map((r) => {
        const prev = priorById.get(r.envelope.id)
        // Prior SUCCEEDED outcomes are terminal evidence -- a resume that
        // re-ran nothing for this child (still blocked/rejected shape)
        // keeps the prior success + artifact.
        if (prev !== undefined && prev.status === "succeeded" && r.status !== "succeeded")
          return prev
        return r
      })
      // Prior children absent from this attempt are preserved (run resume
      // with a subset spec never erases recorded outcomes).
      for (const prev of prior)
        if (!merged.some((r) => r.envelope.id === prev.envelope.id)) merged.push(prev)
    } catch {
      // Unreadable prior results: the fresh records stand (never crash a run).
    }
  }
  writeJsonFile(file, merged)
}

function recordUndispatchedOutcomes(ledger: RunLedger, results: readonly ChildResult[]): void {
  for (const r of results) {
    if (r.artifact !== undefined) continue
    // R4-004 (round 5): launches derive from the LEDGER's dispatch proof,
    // never a hardcoded 0 -- an artifact-less outcome after a real start
    // (dispatch exception) records launches truthfully.
    const rec = ledger.reservations().find((x) => x.callId.endsWith(`:${r.envelope.id}:reserve`))
    const launches = rec?.dispatchedAt !== undefined ? 1 : 0
    recordChildEvent(ledger, r.envelope.id, `undispatched:${r.status}`, {
      status: r.status,
      reasons: [...r.reasons],
      launches,
      dispatchedAt: rec?.dispatchedAt ?? null,
    })
  }
}

/** R4-005: same token estimate the broker uses for measured settlement. */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4))
}

/**
 * R4-010/R4-011: digest of the observed tree at a moment in time -- HEAD
 * commit plus the full dirty diff (committed-into-branch + uncommitted +
 * untracked names). Integration re-derives this and refuses same-path
 * content drift that a path list alone cannot see.
 */
function observedTreeDigestOf(worktree: string, baseCommit: string): string {
  const head = gitOut(worktree, ["rev-parse", "HEAD"])
  const headText = head.status === 0 ? head.stdout.trim() : "(head-unresolved)"
  return patchDigest(`${headText}\n${observedDiffText(worktree, baseCommit)}`)
}

/**
 * R4-010: run declared checks and re-observe the tree. A check that
 * modifies the tested tree invalidates the artifact (scope drift is
 * reported, never silently absorbed into the patch identity).
 */
async function runChecksAndReobserve(
  config: StandaloneConfig,
  envelope: ChildEnvelope,
  worktree: string,
  baseCommit: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  readonly checkRecords: readonly { readonly check: string; readonly exitCode: number | null }[]
  readonly failedCheck: string | null
  readonly exitCode: number | null
  readonly drifted: boolean
  readonly observedTreeDigest: string
}> {
  // R4-010 (round 4): drift is re-observed after EVERY check -- a check
  // that mutates the tree and a later check that restores it must not
  // evade detection by netting to zero across the whole list.
  let expectedDigest = observedTreeDigestOf(worktree, baseCommit)
  let drifted = false
  const records: { check: string; exitCode: number | null }[] = []
  let failedCheck: string | null = null
  let exitCode: number | null = 0
  for (const check of envelope.testChecks) {
    if (/[;|&$<>"'`\\]/.test(check)) {
      records.push({ check, exitCode: null })
      failedCheck = failedCheck ?? check
      exitCode = exitCode ?? null
      continue
    }
    const parts = check.trim().split(/\s+/).filter(Boolean)
    if (parts.length === 0) {
      records.push({ check, exitCode: null })
      failedCheck = failedCheck ?? check
      exitCode = exitCode ?? null
      continue
    }
    // R4-013: a cancelled run stops BETWEEN checks too -- no check starts
    // after the operator/deadline decision.
    if (signal?.aborted) {
      records.push({ check, exitCode: null })
      failedCheck = failedCheck ?? check
      exitCode = exitCode ?? null
      continue
    }
    const [command, ...args] = parts as [string, ...string[]]
    let status: number | null
    try {
      const confined = await runConfinedCommand({
        config,
        workDir: worktree,
        writableRoots: envelope.writablePaths.map((rel) => path.resolve(worktree, rel)),
        readableRoots: [
          ...new Set([
            ...envelope.readablePaths.map((rel) => path.resolve(worktree, rel)),
            ...envelope.writablePaths.map((rel) => path.resolve(worktree, rel)),
          ]),
        ],
        executable: resolveCommandExecutable(command),
        args,
        cwd: worktree,
        env: scrubbedChildEnv(envelope),
        timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      })
      status = confined.exitCode
    } catch {
      status = null
    }
    records.push({ check, exitCode: status })
    {
      const nowDigest = observedTreeDigestOf(worktree, baseCommit)
      if (nowDigest !== expectedDigest) drifted = true
      else expectedDigest = nowDigest
    }
    if (status !== 0 && failedCheck === null) {
      failedCheck = check
      exitCode = status
    }
  }
  return {
    checkRecords: records,
    failedCheck,
    exitCode: failedCheck === null ? 0 : exitCode,
    drifted,
    observedTreeDigest: expectedDigest,
  }
}

function baseCommitOf(repoDir: string): string {
  const r = gitOut(repoDir, ["rev-parse", "HEAD"])
  if (r.status !== 0 || r.stdout.trim() === "")
    throw new Error(
      `cannot resolve base commit in ${repoDir}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
    )
  return r.stdout.trim()
}

/**
 * R4-001 (partial): child processes run with a scrubbed environment — PATH
 * and locale only, plus explicitly granted credential names (env var names,
 * never values from the parent env). The spec's shell command still runs,
 * but it cannot inherit ambient secrets the envelope never granted.
 */
/** R4-001: resolve a bare command name via the scrubbed PATH; absolute paths pass through. */
function resolveCommandExecutable(command: string): string {
  if (command.includes("/")) return command
  const dirs = (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, command)
    try {
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      /* keep searching */
    }
  }
  return command
}

function requireConfig(ctx: Phase4CliContext): StandaloneConfig {
  if (ctx.config === undefined)
    throw new Error("declared checks require a saved config (refusing to run unconfined)")
  return ctx.config
}

/**
 * R4-010 (round 2): exact content identity vs the pinned base --
 * tracked diff WITH binary bytes, plus every untracked file's exact
 * bytes, mode and symlink target. Filenames alone are not identity:
 * editing an existing untracked file must change the digest.
 */
function observedDiffText(worktree: string, baseCommit: string): string {
  const committed = gitOut(worktree, ["diff", "--binary", "--no-color", baseCommit])
  if (committed.status !== 0)
    throw new Error(
      `patch collection failed (diff vs base): ${(committed.stderr || committed.stdout).trim().slice(0, 300)}`,
    )
  const untracked = gitOut(worktree, ["ls-files", "--others", "--exclude-standard", "-z"])
  if (untracked.status !== 0)
    throw new Error(
      `patch collection failed (untracked list): ${(untracked.stderr || untracked.stdout).trim().slice(0, 300)}`,
    )
  const files = untracked.stdout.split("\0").filter(Boolean).sort()
  const chunks: string[] = [committed.stdout]
  for (const rel of files) {
    const abs = path.join(worktree, rel)
    try {
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        chunks.push(`U ${rel} symlink -> ${readlinkSync(abs)}`)
      } else if (st.isFile()) {
        const bytes = readFileSync(abs)
        chunks.push(
          `U ${rel} mode=${(st.mode & 0o777).toString(8)} bytes=${bytes.length} sha=${patchDigest(bytes.toString("latin1"))}`,
        )
      } else {
        chunks.push(`U ${rel} non-file mode=${(st.mode & 0o777).toString(8)}`)
      }
    } catch (error) {
      throw new Error(
        `patch collection failed (untracked '${rel}'): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return chunks.join("\n")
}

function scrubbedChildEnv(envelope: ChildEnvelope): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ["PATH", "LANG", "LC_ALL", "TZ", "TMPDIR"]) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  for (const cred of envelope.credentials) {
    // R4-014 (round 5): board bearer keys are NEVER ambient-copied --
    // they travel only as explicit coordinator-set env entries merged
    // by the dispatch sites below. Any other credential name rides
    // only when the envelope itself declares it.
    if (
      cred === "BASHWINK_BOARD_RUN" ||
      cred === "BASHWINK_BOARD_ACTOR" ||
      cred === "BASHWINK_BOARD_TOKEN"
    )
      continue
    const value = process.env[cred]
    if (value !== undefined) env[cred] = value
  }
  return env
}

/**
 * R4-010: observe a child's real changes against the PINNED BASE (committed
 * AND uncommitted), fail-closed. `git status` alone misses committed edits;
 * `git diff <base>` catches both but rename/copy lines need both paths.
 * Collection failure is an error, never an empty list.
 */
function observedChangedPaths(worktree: string, baseCommit: string): string[] {
  // R4-010 (round 5): NUL-delimited output -- paths containing newlines
  // or spaces are unambiguous (no trim/split heuristics).
  const committed = gitOut(worktree, ["diff", "--name-only", "-z", baseCommit])
  if (committed.status !== 0)
    throw new Error(
      `changed-path collection failed (diff vs base): ${(committed.stderr || committed.stdout).trim().slice(0, 300)}`,
    )
  const committedPaths = committed.stdout.split("\0").filter(Boolean)
  const uncommitted = gitOut(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  if (uncommitted.status !== 0)
    throw new Error(
      `changed-path collection failed (status): ${(uncommitted.stderr || uncommitted.stdout).trim().slice(0, 300)}`,
    )
  // Porcelain -z: entries are `XY <path>\0` (rename: `XY <path>\0<orig>\0`).
  const statusPaths: string[] = []
  const entries = uncommitted.stdout.split("\0")
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    statusPaths.push(entry.slice(3))
    if (xy.includes("R") || xy.includes("C")) i += 1 // orig path consumes next field
  }
  return [...new Set([...committedPaths, ...statusPaths])].sort()
}

/**
 * R4-011: verify a recorded child against the base the RUN pinned.
 * The branch must descend from the recorded base, the observed diff
 * paths must match the artifact, the artifact's tree digest must match
 * the currently observed tree (same-path content drift refuses), and
 * the recorded patch identity must match the diff bytes.
 */
function verifyChildPatch(
  repoDir: string,
  recordedBase: string,
  result: ChildResult,
): { readonly ok: boolean; readonly problems: readonly string[] } {
  const problems: string[] = []
  if (result.status !== "succeeded")
    return { ok: false, problems: [`child status is '${result.status}'`] }
  if (result.branch === undefined) return { ok: false, problems: ["result records no branch"] }
  if (result.baseCommit === undefined)
    return {
      ok: false,
      problems: ["result records no pinned base (caller-supplied base never trusted)"],
    }
  if (result.baseCommit !== recordedBase)
    problems.push(
      `recorded base ${result.baseCommit.slice(0, 12)} != run base ${recordedBase.slice(0, 12)} (stale selection refused)`,
    )
  const artifact = result.artifact
  if (artifact === undefined)
    return { ok: false, problems: [...problems, "result records no artifact"] }
  const ancestor = gitOut(repoDir, ["merge-base", "--is-ancestor", recordedBase, result.branch])
  if (ancestor.status !== 0)
    problems.push(
      `branch '${result.branch}' does not descend from base ${recordedBase.slice(0, 12)} (drifted or foreign)`,
    )
  // R4-011 (round 5): compare against WORKTREE content when it survives
  // (uncommitted worker output is genuine -- branch diffs cannot
  // reproduce it). Fall back to the branch diff only when the worktree
  // is gone (then the patch-digest check below binds committed bytes).
  let observed: readonly string[]
  const wt = result.worktree
  if (wt !== undefined && existsSync(wt)) {
    try {
      observed = observedChangedPaths(wt, recordedBase)
    } catch (error) {
      problems.push(
        `worktree changed-path collection failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return { ok: false, problems }
    }
  } else {
    const diff = gitOut(repoDir, ["diff", "--name-only", "-z", recordedBase, result.branch])
    if (diff.status !== 0) {
      problems.push(
        `cannot diff '${result.branch}' vs base: ${(diff.stderr || diff.stdout).trim().slice(0, 200)}`,
      )
      return { ok: false, problems }
    }
    observed = diff.stdout
      .split("\0")
      .map((l) => l.trim())
      .filter(Boolean)
      .sort()
  }
  const claimed = [...(artifact.changedPaths ?? [])].sort()
  if (JSON.stringify(observed) !== JSON.stringify(claimed))
    problems.push(
      `content drift: observed paths [${observed.join(", ")}] != artifact paths [${claimed.join(", ")}]`,
    )
  // R4-011: content identity. The recorded patch digest must match the
  // current branch diff bytes, and the recorded tree digest must match
  // the currently observed worktree -- changing an already-listed file
  // (same paths, different bytes) refuses.
  const worktree = result.worktree
  if (worktree !== undefined && existsSync(worktree)) {
    try {
      const currentDiffDigest = patchDigest(observedDiffText(worktree, recordedBase))
      if (
        artifact.patchId !== null &&
        artifact.patchId !== undefined &&
        artifact.patchId !== currentDiffDigest
      )
        problems.push(
          "patch identity mismatch: recorded patchId != current observed diff (content drifted since the run)",
        )
      if (artifact.observedTreeDigest !== undefined) {
        const currentTreeDigest = observedTreeDigestOf(worktree, recordedBase)
        if (artifact.observedTreeDigest !== currentTreeDigest)
          problems.push(
            "tree drift: recorded observedTreeDigest != current tree (content changed since the run)",
          )
      }
    } catch (error) {
      problems.push(
        `re-observation failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  } else if (worktree !== undefined) {
    // R4-011 (round 3): worktree gone. The recorded patchId was taken over
    // worktree bytes (including uncommitted/untracked content), which a
    // branch diff CANNOT reproduce -- comparing different representations
    // proved nothing. Refuse unless the branch diff (same --binary form)
    // reproduces the recorded digest exactly (fully committed content).
    const branchDiff = gitOut(repoDir, [
      "diff",
      "--binary",
      "--no-color",
      recordedBase,
      result.branch,
    ])
    if (branchDiff.status !== 0) {
      problems.push(
        "worktree gone and branch diff unavailable (cannot reproduce recorded patch identity)",
      )
    } else if (artifact.patchId !== null && artifact.patchId !== undefined) {
      const branchDigest = patchDigest(branchDiff.stdout)
      if (artifact.patchId !== branchDigest)
        problems.push(
          "patch identity not reproducible from branch (worktree content was uncommitted or drifted; refusing unverifiable integration)",
        )
    }
  }
  return { ok: problems.length === 0, problems }
}

async function handleTeamIntegrate(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const runId = readFlag(args, "--run")
  const repoDir = path.resolve(ctx.cwd, readFlag(args, "--repo") ?? ".")
  const callerBase = readFlag(args, "--base")
  if (!runId) {
    io.writeError(
      "usage: bashwink team integrate --run <id> [--repo <dir>] [--preview] [--approve <childId>]...\n",
    )
    return 2
  }
  const resultsFile = path.join(phase4Dir(ctx.dataDir, runId), "results.json")
  if (!existsSync(resultsFile)) {
    io.writeError(`no team results for run '${runId}'\n`)
    return 1
  }
  const results = readJsonFile(resultsFile) as ChildResult[]
  // R4-004/R4-011 (round 6): integration REQUIRES a verifiable run
  // ledger -- absence is not a pass. Forged results against a missing or
  // unverifiable ledger refuse here, before any merge.
  {
    const ledgerDir = phase4Dir(ctx.dataDir, runId)
    if (!RunLedger.exists(ledgerDir)) {
      io.writeError(
        `no run ledger for '${runId}': cannot verify actor evidence (refusing integration on unverified results)\n`,
      )
      return 1
    }
    try {
      const ledger = RunLedger.open({ dir: ledgerDir })
      const expected = (readJsonFile(resultsFile) as ChildResult[]).map((r) => r.envelope.id)
      ledger.verifyActors(expected)
    } catch (error) {
      io.writeError(
        `run ledger verification failed for '${runId}': ${error instanceof Error ? error.message : String(error)} (refusing integration on unverified evidence)\n`,
      )
      return 1
    }
  }

  // R4-011: the run's recorded pinned base is authoritative. A
  // caller-supplied --base must match it exactly; otherwise the whole
  // integration refuses (stale selections never merge).
  // R4-011 (round 3): the recorded repository is part of the binding --
  // results recorded against a DIFFERENT repo refuse here.
  // R4-011 (round 5): EVERY result must record a repository -- a mixed
  // set discards nothing; any missing or foreign value refuses.
  if (results.some((r) => typeof r.repoDir !== "string" || r.repoDir.length === 0)) {
    io.writeError(
      "results include records with no repository; refusing integration (incomplete metadata)\n",
    )
    return 1
  }
  const recordedRepos = [
    ...new Set(results.map((r) => r.repoDir).filter((q): q is string => typeof q === "string")),
  ]
  if (recordedRepos.length > 0) {
    const canonRepo = (() => {
      try {
        return realpathSync(repoDir)
      } catch {
        return path.resolve(repoDir)
      }
    })()
    for (const rec of recordedRepos) {
      const canonRec = (() => {
        try {
          return realpathSync(rec)
        } catch {
          return path.resolve(rec)
        }
      })()
      if (canonRec !== canonRepo) {
        io.writeError(
          `results were recorded against repo '${rec}', not '${repoDir}' (foreign-run integration refused)\n`,
        )
        return 1
      }
    }
  }
  const recordedBases = [
    ...new Set(results.map((r) => r.baseCommit).filter((b): b is string => typeof b === "string")),
  ]
  if (recordedBases.length === 0) {
    io.writeError(
      "results record no pinned base; refusing integration (results predate pinned-base recording)\n",
    )
    return 1
  }
  if (recordedBases.length > 1) {
    io.writeError(
      `results record multiple pinned bases (${recordedBases.join(", ")}); refusing integration\n`,
    )
    return 1
  }
  const base = recordedBases[0]!
  if (callerBase !== undefined && callerBase !== base) {
    io.writeError(
      `supplied --base ${callerBase.slice(0, 12)} does not match the run's recorded base ${base.slice(0, 12)} (stale selection refused)\n`,
    )
    return 1
  }

  // R4-011 step 1: verify every succeeded child's exact patch vs the
  // recorded base (content digest included).
  const verified = new Map<string, { readonly ok: boolean; readonly problems: readonly string[] }>()
  for (const r of results) {
    if (r.status !== "succeeded") continue
    verified.set(r.envelope.id, verifyChildPatch(repoDir, base, r))
  }
  const approved = new Set<string>()
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--approve" && args[i + 1] !== undefined) approved.add(args[i + 1]!)
  }
  const preview = args.includes("--preview")

  io.write(`base ${base.slice(0, 12)} (recorded) — patch verification:\n`)
  let anyDrift = false
  let anyApprovedDrift = false
  for (const r of results) {
    if (r.status !== "succeeded") {
      io.write(`  ${r.envelope.id}: skipped (status ${r.status})\n`)
      continue
    }
    const v = verified.get(r.envelope.id)!
    if (!v.ok) {
      anyDrift = true
      if (approved.has(r.envelope.id)) anyApprovedDrift = true
    }
    io.write(
      `  ${r.envelope.id}: ${v.ok ? "patch verified" : `REFUSED (${v.problems.join("; ")})`}${approved.has(r.envelope.id) ? " [approved]" : ""}\n`,
    )
  }
  // R4-011: a mixed approved set with a drifted member refuses outright
  // -- never silently merge the remainder and report success.
  if (anyApprovedDrift) {
    io.writeError("approved set contains drifted children; refusing to merge a partial set\n")
    return 1
  }

  if (preview) {
    io.write("preview only — nothing merged. Re-run with --approve <childId> per child to apply.\n")
    return anyDrift ? 1 : 0
  }
  // R4-011 (round 5): unknown or non-succeeded approved ids refuse --
  // they must never silently disappear from the selection.
  {
    const badApproved = [...approved].filter(
      (id) => !results.some((r) => r.envelope.id === id && r.status === "succeeded"),
    )
    if (badApproved.length > 0) {
      io.writeError(
        `approved ids do not name succeeded children: [${badApproved.join(", ")}] (refusing incomplete selection)\n`,
      )
      return 1
    }
  }
  const mergeable = results.filter(
    (r) =>
      r.status === "succeeded" &&
      verified.get(r.envelope.id)?.ok === true &&
      approved.has(r.envelope.id),
  )
  if (mergeable.length === 0) {
    io.writeError(
      "nothing approved-and-verified to merge; use --preview, then --approve <childId>\n",
    )
    return 1
  }
  const integration = integrateChildren({ repoDir, baseCommit: base, children: mergeable })
  io.write(`integration worktree: ${integration.worktree}\n`)
  io.write(`merged: ${integration.merged.join(", ") || "none"}\n`)
  for (const c of integration.conflicts) io.write(`conflict ${c.childId}: ${c.reason}\n`)
  if (integration.conflicts.length > 0) return 1

  // R4-011 step 2: run the approved children's declared checks in the
  // integrated tree. A failing check prevents success (tree stays for
  // inspection; nothing is force-applied to the main checkout).
  const checkFailures: {
    readonly childId: string
    readonly check: string
    readonly exitCode: number | null
  }[] = []
  for (const r of mergeable) {
    if (!integration.merged.includes(r.envelope.id)) continue
    const checks = await runChecksAndReobserve(
      requireConfig(ctx),
      r.envelope,
      integration.worktree,
      base,
      r.envelope.budget.timeoutMs,
    )
    if (checks.failedCheck !== null)
      checkFailures.push({
        childId: r.envelope.id,
        check: checks.failedCheck,
        exitCode: checks.exitCode,
      })
  }
  // R4-011: capture the integrated tree identity + actual outcomes.
  let integratedTreeDigest: string | null = null
  try {
    integratedTreeDigest = observedTreeDigestOf(integration.worktree, base)
  } catch {
    integratedTreeDigest = null
  }
  // R4-011 (round 5): an unavailable integrated-tree digest forces
  // failure -- integrated identity is never optional.
  if (integratedTreeDigest === null) {
    io.writeError(
      "integrated tree digest unavailable; refusing to record a successful integration\n",
    )
    return 1
  }
  const stateDir = phase4Dir(ctx.dataDir, runId)
  writeJsonFile(path.join(stateDir, "integration.json"), {
    base,
    merged: integration.merged,
    conflicts: integration.conflicts,
    checkFailures,
    worktree: integration.worktree,
    integratedTreeDigest,
    mergedPatchIds: mergeable.map((r) => ({
      childId: r.envelope.id,
      patchId: r.artifact?.patchId ?? null,
      observedTreeDigest: r.artifact?.observedTreeDigest ?? null,
    })),
  })
  if (checkFailures.length > 0) {
    for (const f of checkFailures) io.write(`post-merge check failed (${f.childId}): ${f.check}\n`)
    return 1
  }
  io.write("integrated checks passed\n")
  return 0
}

// Worktree allocation/release primitives as CLI (BW-034).
async function handleTeamWorktree(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const sub = args[0]
  const repoDir = path.resolve(ctx.cwd, readFlag(args, "--repo") ?? ".")
  const childId = readFlag(args, "--child")
  if (sub === "allocate") {
    if (!childId) {
      io.writeError(
        "usage: bashwink team worktree allocate --child <id> [--repo <dir>] [--base <commit>]\n",
      )
      return 2
    }
    const base = readFlag(args, "--base")
    try {
      const a = allocateWorktree({
        repoDir,
        childId,
        ...(base !== undefined ? { baseCommit: base } : {}),
      })
      io.write(`worktree ${a.worktree} branch ${a.branch}\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (sub === "release") {
    const worktree = readFlag(args, "--worktree")
    if (!worktree) {
      io.writeError(
        "usage: bashwink team worktree release --worktree <path> [--branch <name>] [--force]\n",
      )
      return 2
    }
    const branch = readFlag(args, "--branch")
    try {
      releaseWorktree({
        repoDir,
        worktree: path.resolve(ctx.cwd, worktree),
        force: args.includes("--force"),
        ...(branch !== undefined ? { branch } : {}),
      })
      io.write(`released ${worktree}\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  io.writeError("usage: bashwink team worktree allocate|release ...\n")
  return 2
}

// ---------------------------------------------------------------------------
// team board (BW-100) + team console (BW-101) + team budget (BW-097)
// ---------------------------------------------------------------------------

/**
 * R4-002/R4-014: ownership-token lock for board.json transactions. Same
 * protocol as RunLedger: O_EXCL create + random token; takeover ONLY when
 * the recorded owner pid is positively dead (re-read + re-check before
 * removal); release removes only our own token. A live-but-slow owner is
 * waited on (10s), never evicted by age.
 */
function boardLockPath(file: string): string {
  return `${file}.lock`
}

/**
 * R4-002 (round 3): board lock uses the SAME ownership-safe protocol as
 * the run ledger -- ESRCH-only death classification and atomic
 * rename-claim recovery (exactly one recoverer wins; a live successor
 * is never removed). An incompletely initialized lock (empty/garbled
 * token) is NOT dead by default.
 */
// R4-002 (round 5): the board lock is the same shared ownership-safe
// primitive as the ledger and recorder locks (bw-evidence file-lock).
// Handles are kept in a map keyed by board file so the existing
// acquire/release call sites stay shaped the same.
const boardLockHandles = new Map<string, { release(): void }>()

function acquireBoardLock(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const handle = acquireFileLock(boardLockPath(file), { timeoutMs: 10_000 })
  boardLockHandles.set(file, handle)
  return handle.token
}

function releaseBoardLock(file: string, _token: string): void {
  const handle = boardLockHandles.get(file)
  if (handle !== undefined) {
    boardLockHandles.delete(file)
    handle.release()
  }
}

function boardFileOf(ctx: Phase4CliContext, runId: string): string {
  return path.join(phase4Dir(ctx.dataDir, runId), "board.json")
}

interface BoardDiskState {
  readonly members: readonly string[]
  readonly posts: readonly BoardPost[]
}

/** Read + validate the persisted board (canonical run-bound schema). */
function readBoardDisk(file: string, runId: string): BoardDiskState | null {
  if (!existsSync(file)) return null
  const data = readJsonFile(file) as PersistedBoard & { posts?: unknown }
  if (data.version !== 1 || data.runId !== runId)
    throw new Error(
      `persisted board at ${file} does not belong to run '${runId}' (refusing foreign/legacy board)`,
    )
  if (!Array.isArray(data.members) || !Array.isArray(data.posts))
    throw new Error(`persisted board at ${file} is malformed (members/posts must be arrays)`)
  const posts = data.posts as BoardPost[]
  for (let i = 0; i < posts.length; i += 1) {
    const post = posts[i] as BoardPost
    if (post.seq !== i + 1)
      throw new Error(
        `persisted board sequence corrupted at index ${i} (seq ${post.seq}, expected ${i + 1})`,
      )
  }
  return { members: data.members, posts }
}

/**
 * R4-014: durable board write -- tmp file + fsync + atomic rename + dir
 * fsync, so a crash mid-save never leaves a torn board.json.
 */
function persistBoardDisk(file: string, record: PersistedBoard): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
  const fd = openSync(
    tmp,
    fsConstants2.O_CREAT | fsConstants2.O_WRONLY | fsConstants2.O_TRUNC,
    0o600,
  )
  try {
    writeSync(fd, `${JSON.stringify(record, null, 2)}\n`, null, "utf8")
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
  try {
    const dfd = openSync(path.dirname(file), "r")
    try {
      fsyncSync(dfd)
    } finally {
      closeSync(dfd)
    }
  } catch {
    /* dir fsync unsupported */
  }
}

/**
 * R4-014: transactionally append ONE authenticated post. The lock spans
 * disk reload + sequence allocation + durable persist, so concurrent CLI
 * processes serialize: no lost posts, no duplicate seqs. Identical replay
 * returns the existing post; conflicting id reuse refuses.
 */
function appendBoardPost(
  ctx: Phase4CliContext,
  runId: string,
  members: readonly string[],
  input: {
    readonly id: string
    readonly sender: string
    readonly text: string
    readonly mentions?: readonly string[]
  },
): BoardPost {
  const file = boardFileOf(ctx, runId)
  const token = acquireBoardLock(file)
  try {
    const disk = readBoardDisk(file, runId)
    const memberSet = new Set(disk?.members ?? members)
    // The live-board validation rules (sender/mention membership, bounds)
    // run against a scratch board seeded from disk -- one authority.
    const board = new MessageBoard(runId, memberSet)
    for (const p of disk?.posts ?? []) board.ingest(p)
    const post = board.post({
      id: input.id,
      sender: input.sender,
      text: input.text,
      mentions: input.mentions ?? [],
    })
    const record: PersistedBoard = {
      version: 1,
      runId,
      members: [...memberSet],
      posts: board.all().map((p) => ({ ...p, text: sanitizeSecretText(p.text) })),
    }
    persistBoardDisk(file, record)
    return post
  } finally {
    releaseBoardLock(file, token)
  }
}

function loadBoard(ctx: Phase4CliContext, runId: string, members: readonly string[]): MessageBoard {
  const file = path.join(phase4Dir(ctx.dataDir, runId), "board.json")
  if (!existsSync(file)) return new MessageBoard(runId, new Set(members))
  const data = readJsonFile(file) as PersistedBoard
  // R4-014: canonical run-bound record -- a board persisted for another
  // run (or a legacy shape without runId) refuses instead of silently
  // rebasing onto this run's identity.
  if (data.version !== 1 || data.runId !== runId)
    throw new Error(
      `persisted board at ${file} does not belong to run '${runId}' (refusing to load a foreign/legacy board)`,
    )
  const board = new MessageBoard(runId, new Set(data.members))
  for (const p of data.posts)
    board.post({
      id: p.id,
      sender: p.sender,
      text: p.text,
      mentions: p.mentions,
      at: p.at,
      seq: p.seq,
    })
  void members
  return board
}

function saveBoard(
  ctx: Phase4CliContext,
  runId: string,
  board: MessageBoard,
  members: readonly string[],
): void {
  // R4-014: locked merge-on-save -- reload disk state INSIDE the lock,
  // union by post id (conflicts refuse), persist durably. A scheduler
  // finishing after a CLI post cannot clobber it, and vice versa.
  const file = boardFileOf(ctx, runId)
  const token = acquireBoardLock(file)
  try {
    const disk = readBoardDisk(file, runId)
    const byId = new Map<string, BoardPost>()
    for (const p of disk?.posts ?? []) byId.set(p.id, p)
    for (const p of board.all()) {
      // R4-014 (round 5): canonicalize (redact) BEFORE comparison -- the
      // persisted copy is redacted, so comparing raw against it would
      // false-conflict on every secret-bearing replay.
      const canonical = { ...p, text: sanitizeSecretText(p.text) }
      const existing = byId.get(p.id)
      if (existing !== undefined && !boardPostEqual(existing, canonical))
        throw new Error(
          `board post '${p.id}' conflicts with the persisted copy (refusing to overwrite)`,
        )
      byId.set(p.id, canonical)
    }
    const merged = [...byId.values()].sort((a, b) => a.seq - b.seq)
    for (let i = 0; i < merged.length; i += 1)
      if (merged[i]!.seq !== i + 1)
        throw new Error(
          `board sequence corrupted after merge at index ${i} (seq ${merged[i]!.seq})`,
        )
    const memberSet = new Set<string>([...members, ...(disk?.members ?? [])])
    const record: PersistedBoard = {
      version: 1,
      runId,
      members: [...memberSet],
      posts: merged.map((p) => ({ ...p, text: sanitizeSecretText(p.text) })),
    }
    persistBoardDisk(file, record)
  } finally {
    releaseBoardLock(file, token)
  }
}

/**
 * R4-014: per-actor board tokens. Created with the board (0600 file); a CLI
 * post must present the sender's token — `--from mallory` alone proves
 * nothing. Tokens are bearer credentials for this run only.
 */
function boardTokensFile(ctx: Phase4CliContext, runId: string): string {
  return path.join(phase4Dir(ctx.dataDir, runId), "board-tokens.json")
}

function ensureBoardTokens(
  ctx: Phase4CliContext,
  runId: string,
  members: readonly string[],
): Map<string, string> {
  const file = boardTokensFile(ctx, runId)
  // R4-014 (round 5): ONE locked transaction -- board membership and
  // credentials provision atomically. Concurrent creators serialize on
  // the board lock; the loser re-reads and reuses the winner's set
  // (never a second competing write). A later call naming MORE members
  // than provisioned extends under the same lock (new actors get fresh
  // tokens; existing tokens never rotate), so a first-list with a
  // partial set can never strand later workers with empty tokens.
  const lockToken = acquireBoardLock(file)
  try {
    if (existsSync(file)) {
      const data = readJsonFile(file) as { tokens: Record<string, string> }
      const tokens = new Map(Object.entries(data.tokens))
      let extended = false
      for (const m of members) {
        if (!tokens.has(m)) {
          tokens.set(m, `tok-${randomBytes(24).toString("hex")}`)
          extended = true
        }
      }
      if (extended) {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(
          file,
          `${JSON.stringify({ tokens: Object.fromEntries(tokens) }, null, 2)}\n`,
          {
            mode: 0o600,
          },
        )
      }
      return tokens
    }
    const tokens = new Map<string, string>()
    for (const m of members) tokens.set(m, `tok-${randomBytes(24).toString("hex")}`)
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify({ tokens: Object.fromEntries(tokens) }, null, 2)}\n`, {
      mode: 0o600,
    })
    return tokens
  } finally {
    releaseBoardLock(file, lockToken)
  }
}

function boardTokenFor(ctx: Phase4CliContext, runId: string, actor: string): string | undefined {
  const file = boardTokensFile(ctx, runId)
  if (!existsSync(file)) return undefined
  const data = readJsonFile(file) as { tokens: Record<string, string> }
  return data.tokens[actor]
}

async function handleTeamBoard(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const runId = readFlag(args, "--run")
  if (!runId) {
    io.writeError("usage: bashwink team board --run <id> post|list ...\n")
    return 2
  }
  const sub = args.find((a) => a === "post" || a === "list")
  const membersFlag = readFlag(args, "--members")
  const existingFile = path.join(phase4Dir(ctx.dataDir, runId), "board.json")
  let members: string[]
  if (existsSync(existingFile)) {
    members = (readJsonFile(existingFile) as { members: readonly string[] }).members as string[]
  } else {
    members =
      membersFlag !== undefined
        ? membersFlag
            .split(",")
            .map((m) => m.trim())
            .filter(Boolean)
        : ["coordinator"]
  }
  // R4-014 (round 4): provisioning is atomic with first board touch --
  // any subcommand (list included) mints the run's per-actor tokens, so
  // workers/operator never face an unprovisioned board.
  ensureBoardTokens(ctx, runId, members)
  // Board members are persisted; a first post with --members registers the run's members.
  if (sub === "post") {
    const from = readFlag(args, "--from")
    const text = readFlag(args, "--text")
    const id = readFlag(args, "--id") ?? `post-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
    if (!from || !text) {
      io.writeError(
        "usage: bashwink team board --run <id> post --from <member> --token <token> --text <text> [--mention <member>]... [--members a,b,c]\n",
      )
      return 2
    }
    // R4-014: sender identity is authenticated by the run's per-actor token,
    // not by naming a member. First post mints tokens for the member set.
    const tokens = ensureBoardTokens(ctx, runId, members)
    const expected = tokens.get(from) ?? boardTokenFor(ctx, runId, from)
    const presented = readFlag(args, "--token")
    if (expected === undefined) {
      io.writeError(`unknown board actor '${from}' (not a member of run '${runId}')\n`)
      return 1
    }
    if (presented === undefined || presented !== expected) {
      io.writeError(`board authentication failed for '${from}': missing or wrong token\n`)
      return 1
    }
    try {
      // R4-014: locked transactional append -- reload + allocate seq +
      // durable persist atomically, so concurrent posters never lose a
      // post or duplicate a sequence number.
      const post = appendBoardPost(ctx, runId, members, {
        id,
        sender: from,
        text,
        mentions: readRepeated(args, "--mention"),
      })
      io.write(`posted #${post.seq} ${post.id} from ${post.sender}\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (sub === "list") {
    const board = loadBoard(ctx, runId, members)
    for (const p of board.all()) {
      io.write(
        `#${p.seq} ${p.sender}: ${p.text}${p.mentions.length > 0 ? ` (mentions ${p.mentions.join(", ")})` : ""}\n`,
      )
    }
    return 0
  }
  io.writeError("usage: bashwink team board --run <id> post|list ...\n")
  return 2
}

async function handleTeamConsole(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const runId = readFlag(args, "--run")
  if (!runId) {
    io.writeError("usage: bashwink team console --run <id> show|pause|resume|cancel\n")
    return 2
  }
  const sub = args.find((a) => ["show", "pause", "resume", "cancel"].includes(a))
  const consoleFile = path.join(phase4Dir(ctx.dataDir, runId), "console.json")
  const state = existsSync(consoleFile)
    ? (readJsonFile(consoleFile) as { paused: boolean; cancelled: boolean })
    : { paused: false, cancelled: false }
  const teamConsole = new TeamConsole(runId)
  if (state.paused) teamConsole.control("pause")
  if (state.cancelled) teamConsole.control("cancel")
  if (sub === "show") {
    const resultsFile = path.join(phase4Dir(ctx.dataDir, runId), "results.json")
    const results = existsSync(resultsFile) ? (readJsonFile(resultsFile) as ChildResult[]) : []
    const boardFile = path.join(phase4Dir(ctx.dataDir, runId), "board.json")
    const boardPosts = existsSync(boardFile)
      ? (readJsonFile(boardFile) as { posts: readonly unknown[] }).posts.length
      : 0
    const budget = loadBudget(ctx, runId)
    const snap = teamConsole.snapshot({
      results,
      evidenceHead: null,
      boardPosts,
      budgetUsed: budget !== undefined ? budget.usage() : { requests: 0, tokens: 0, costUsd: 0 },
    })
    io.write(`${JSON.stringify(snap, null, 2)}\n`)
    return 0
  }
  if (sub === "pause" || sub === "resume" || sub === "cancel") {
    teamConsole.control(sub)
    const after = teamConsole.snapshot({
      results: [],
      evidenceHead: null,
      boardPosts: 0,
      budgetUsed: { requests: 0, tokens: 0, costUsd: 0 },
    })
    writeJsonFile(consoleFile, { paused: after.paused, cancelled: after.cancelled })
    io.write(`${sub}: paused=${after.paused} cancelled=${after.cancelled}\n`)
    return 0
  }
  io.writeError("usage: bashwink team console --run <id> show|pause|resume|cancel\n")
  return 2
}

/**
 * R4-005: ledger limits derive from the PARENT GRANT of the run being
 * scheduled — never a global default. A run with no parent grant in its spec
 * (budget-only CLI use) must pass explicit limits via `team budget --create`
 * flags; `openRunLedger` without limits refuses to invent a budget.
 */
function limitsFromParent(parent: ParentGrant): SharedBudget {
  return {
    maxRequests: parent.budget.maxRequests,
    maxTokens: parent.budget.maxTokens,
    maxCostUsd: parent.budget.maxCostUsd ?? -1,
  }
}

/**
 * BW-097: the ONE durable ledger a run's CLI surface and scheduler share.
 * Located under the same phase4 run dir the other handlers use. On first
 * creation the limits are fixed from the parent grant (R4-005) and can never
 * be silently widened afterward — a mismatched parent on reopen refuses.
 */
function openRunLedger(
  ctx: Phase4CliContext,
  runId: string,
  parent?: ParentGrant,
  expectedActors?: readonly string[],
): RunLedger {
  const dir = phase4Dir(ctx.dataDir, runId)
  if (RunLedger.exists(dir)) {
    const existing = RunLedger.open({ dir })
    // R4-024: the directory name must not be allowed to stand in for the
    // ledger's own identity.
    if (existing.snapshot().runId !== runId)
      throw new Error(
        `ledger at ${dir} belongs to run '${existing.snapshot().runId}', not '${runId}' (refusing foreign open)`,
      )
    // R4-004: declare the run's actor set once (refuses if it differs).
    if (expectedActors !== undefined) existing.declareExpectedActors(expectedActors)
    if (parent !== undefined) {
      const want = limitsFromParent(parent)
      const have = existing.snapshot().limits
      if (
        want.maxRequests !== have.maxRequests ||
        want.maxTokens !== have.maxTokens ||
        want.maxCostUsd !== have.maxCostUsd
      )
        throw new Error(
          `ledger limits for run '${runId}' were fixed at creation (${JSON.stringify(have)}) and cannot change to ${JSON.stringify(want)}`,
        )
    }
    return existing
  }
  if (parent === undefined)
    throw new Error(
      `no ledger exists for run '${runId}' and no parent grant was supplied to fix its limits (refusing to invent a budget)`,
    )
  return RunLedger.create({
    dir,
    runId,
    limits: limitsFromParent(parent),
    ...(expectedActors !== undefined ? { expectedActors: [...expectedActors] } : {}),
  })
}

/**
 * BW-101: load the persisted operator console for a run as a LIVE control
 * source (R4-013): `refresh()` re-reads console.json so pauses/cancels
 * issued by other CLI processes (or the TUI) gate this scheduler's next
 * dispatch and abort in-flight children via onControl notification.
 */
class FileTeamConsole extends TeamConsole {
  private readonly file: string
  private lastSeen = ""

  constructor(runId: string, file: string) {
    super(runId)
    this.file = file
    this.refresh()
  }

  override refresh(): void {
    let raw = ""
    try {
      raw = readFileSync(this.file, "utf8")
    } catch {
      return
    }
    if (raw === this.lastSeen) return
    this.lastSeen = raw
    let state: { paused?: boolean; cancelled?: boolean }
    try {
      state = JSON.parse(raw) as { paused?: boolean; cancelled?: boolean }
    } catch {
      return
    }
    // Reconcile through control() so listeners fire on change — but only
    // fire when the effective state actually changed (control() with the
    // same value would spuriously notify).
    const before = this.snapshot({
      results: [],
      evidenceHead: null,
      boardPosts: 0,
      budgetUsed: { requests: 0, tokens: 0, costUsd: 0 },
    })
    if (state.paused === true && !before.paused) this.control("pause")
    else if (state.paused === false && before.paused) this.control("resume")
    if (state.cancelled === true && !before.cancelled) this.control("cancel")
  }
}

/**
 * R4-014: file-backed board for long-running schedulers. `refresh()`
 * re-reads board.json and ingests any posts appended by OTHER processes
 * (CLI posters, sibling runs) into the in-memory board -- notifying
 * targeted waiters exactly once per new post. The scheduler's control
 * watcher calls refresh() alongside console refresh; waiters also
 * self-refresh before blocking (see MessageBoard.waitForMention users).
 *
 * Replay safety: identical replays are no-ops (ingest dedupe), so a
 * refresh racing a local post never double-delivers. A conflicting or
 * gapped disk board refuses the refresh loudly instead of corrupting
 * the live board.
 */
class FileMessageBoard extends MessageBoard {
  private readonly ctx: Phase4CliContext
  private readonly runIdValue: string

  constructor(ctx: Phase4CliContext, runId: string, members: readonly string[]) {
    super(runId, new Set(members))
    this.ctx = ctx
    this.runIdValue = runId
    this.refresh()
  }

  /** Ingest disk posts beyond the in-memory sequence. Returns count added. */
  override refresh(): number {
    const file = boardFileOf(this.ctx, this.runIdValue)
    let disk: BoardDiskState | null
    try {
      disk = readBoardDisk(file, this.runIdValue)
    } catch (error) {
      // A torn/foreign board must not wedge a running scheduler's waiters:
      // surface nothing here -- the next successful persist (saveBoard)
      // re-validates under lock. Waiters keep waiting on explicit stall
      // recovery (operator re-post) rather than a corrupt wake.
      void error
      return 0
    }
    if (disk === null) return 0
    let added = 0
    for (const post of disk.posts) {
      if (post.seq <= this.all().length) continue
      this.ingest(post)
      added += 1
    }
    return added
  }
}

function loadFileBoard(
  ctx: Phase4CliContext,
  runId: string,
  members: readonly string[],
): MessageBoard {
  // R4-014 (round 4): tokens are provisioned ATOMICALLY with the board
  // at run creation -- workers receive their own token in env from the
  // first dispatch, instead of whichever CLI post happens to mint it.
  ensureBoardTokens(ctx, runId, members)
  return new FileMessageBoard(ctx, runId, members)
}

function loadTeamConsole(ctx: Phase4CliContext, runId: string): TeamConsole {
  const file = path.join(phase4Dir(ctx.dataDir, runId), "console.json")
  return new FileTeamConsole(runId, file)
}

function loadBudget(
  ctx: Phase4CliContext,
  runId: string,
): { usage(): { requests: number; tokens: number; costUsd: number } } | undefined {
  const dir = phase4Dir(ctx.dataDir, runId)
  if (!RunLedger.exists(dir)) return undefined
  try {
    return RunLedger.open({ dir })
  } catch {
    return undefined
  }
}

/**
 * BW-099 production caller: `team delegate --file <team.json> [--run <id>]`
 * plans delegation (single vs parallel, serialized overlaps, widened-grant
 * rejections) and prints each child's isolated brief. With `--run` it also
 * executes accepted children through runDelegated (ledger + board wired).
 */
async function handleTeamDelegate(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const file = readFlag(args, "--file")
  if (!file) {
    io.writeError("usage: bashwink team delegate --file <team.json> [--run <id>] [--repo <dir>]\n")
    return 2
  }
  const spec = readJsonFile(path.resolve(ctx.cwd, file)) as TeamSpec
  // R4-001 (round 6): an empty team refuses in delegate too -- `[].every()`
  // is a vacuous success, not a run.
  if (!Array.isArray(spec.children) || spec.children.length === 0) {
    io.writeError(
      "team spec declares no children; refusing (empty teams produce no work and no state)\n",
    )
    return 1
  }
  // R4-001 (round 6): executor shape validates before preview or state
  // creation -- missing args or non-string args refuse outright.
  {
    const ex = spec.executor as { kind?: unknown; command?: unknown; args?: unknown } | undefined
    if (ex !== undefined) {
      if (ex.kind !== "shell") {
        io.writeError('spec executor kind must be "shell" (validated before preview/allocation)\n')
        return 1
      }
      if (typeof ex.command !== "string" || (ex.command as string).length === 0) {
        io.writeError(
          "spec executor command must be a non-empty string (validated before preview/allocation)\n",
        )
        return 1
      }
      if (!Array.isArray(ex.args) || ex.args.some((a) => typeof a !== "string")) {
        io.writeError(
          "spec executor args must be an array of strings (missing or non-string args refused before preview/allocation)\n",
        )
        return 1
      }
    }
  }
  for (const c of spec.children) {
    const schemaProblems = envelopeSchemaProblems(c)
    if (schemaProblems.length > 0)
      throw new Error(
        `envelope '${(c as Partial<ChildEnvelope>).id ?? "?"}' malformed: ${schemaProblems.join("; ")}`,
      )
  }
  const parent = intersectParent(trustedParentFor(ctx), spec.parent)
  const runId = readFlag(args, "--run")
  const wantsRun = runId !== undefined
  try {
    if (!wantsRun) {
      // R4-015: preview uses the SAME plan execution will use -- including
      // the run ledger's current usage when one exists for --run-less
      // previews keyed by an existing run dir is not applicable, so fall
      // back to parent-budget feasibility against envelope ceilings
      // (budgetFeasibleChildren consults the parent when no ledger).
      const plan = planDelegation({ parent, children: spec.children })
      for (const b of plan.briefs) {
        io.write(
          `--- brief ${b.childId} (${b.mode}${b.serializedAfter ? `, serialized after ${b.serializedAfter}` : ""}) ---\n`,
        )
        io.write(b.prompt)
      }
      for (const r of plan.rejections) {
        io.writeError(`rejected ${r.childId}: ${r.reasons.join("; ")}\n`)
      }
      return plan.rejections.length > 0 ? 1 : 0
    }
    const ledger = openRunLedger(
      ctx,
      runId,
      parent,
      spec.children.map((c) => c.id),
    )
    const boardMembers = ["coordinator", "parent", ...spec.children.map((c) => c.id)]
    const board = loadFileBoard(ctx, runId, boardMembers)
    const repoDir = path.resolve(ctx.cwd, readFlag(args, "--repo") ?? ".")
    // R4-010: pin the base before any delegation dispatch.
    const pinnedBase = baseCommitOf(repoDir)
    const executor = async (input: {
      envelope: ChildEnvelope
      worktree: string | null
      branch: string | null
      brief?: string | null
      signal?: AbortSignal
    }): Promise<ChildArtifact> => {
      const signal = input.signal
      if (spec.executor?.kind !== "shell")
        throw new Error("team delegate --run requires a shell executor in the spec")
      if (input.brief === undefined || input.brief === null || input.brief.trim().length === 0)
        throw new Error(
          `delegation brief missing for child '${input.envelope.id}' — refusing to dispatch without its isolated prompt`,
        )
      // R4-015: the child's OWN brief is substituted as {{brief}} / env
      // BASHWINK_CHILD_BRIEF. No sibling brief is ever in scope here.
      const briefText = input.brief
      assertShellDispatchAllowed(input.envelope, input.worktree, repoDir)
      const subst = (s: string): string =>
        s
          .replaceAll("{{childId}}", input.envelope.id)
          .replaceAll("{{worktree}}", input.worktree ?? repoDir)
          .replaceAll("{{brief}}", briefText)
      const childEnv = {
        ...scrubbedChildEnv(input.envelope),
        BASHWINK_CHILD_BRIEF: briefText,
        BASHWINK_CHILD_ID: input.envelope.id,
        BASHWINK_BOARD_RUN: runId,
        BASHWINK_BOARD_ACTOR: input.envelope.id,
        BASHWINK_BOARD_TOKEN: boardTokenFor(ctx, runId, input.envelope.id) ?? "",
      }
      let r: { status: number | null; stdout: string; stderr: string }
      try {
        const confined = await confinedShell(
          ctx,
          input.envelope,
          input.worktree ?? repoDir,
          spec.executor.command,
          spec.executor.args.map(subst),
          childEnv,
          input.envelope.budget.timeoutMs,
          signal,
        )
        r = { status: confined.exitCode, stdout: confined.output, stderr: "" }
      } catch (error) {
        const reason =
          error instanceof NativeBackendUnavailable
            ? `confined dispatch refused: ${error.reason}`
            : `confined dispatch failed: ${error instanceof Error ? error.message : String(error)}`
        recordChildEvent(ledger, input.envelope.id, "shell-refused", { reason, launches: 0 })
        throw new Error(reason)
      }
      // R4-010: observed paths vs pinned base + independently run checks,
      // re-observed after checks (a check that modifies the tree drifts).
      const changedPaths =
        input.worktree !== null ? observedChangedPaths(input.worktree, pinnedBase) : []
      const checks =
        input.worktree !== null
          ? await runChecksAndReobserve(
              requireConfig(ctx),
              input.envelope,
              input.worktree,
              pinnedBase,
              input.envelope.budget.timeoutMs,
              signal,
            )
          : input.envelope.mode === "read"
            ? // R4-015/R4-010 (round 4): delegated read verifier -- checks
              // run confined against the repo at the pinned base with
              // zero writable roots (same path as team run).
              await runChecksAndReobserve(
                requireConfig(ctx),
                input.envelope,
                repoDir,
                pinnedBase,
                input.envelope.budget.timeoutMs,
                signal,
              )
            : null
      const checksPassed = checks !== null && checks.failedCheck === null && !checks.drifted
      const artifact: ChildArtifact = {
        childId: input.envelope.id,
        changedPaths,
        patchId:
          input.worktree !== null
            ? patchDigest(observedDiffText(input.worktree, pinnedBase))
            : null,
        commitId: null,
        testExitCode: checks === null ? null : checks.failedCheck === null ? 0 : checks.exitCode,
        ...(checks !== null ? { checkRecords: checks.checkRecords } : {}),
        ...(checks !== null ? { observedTreeDigest: checks.observedTreeDigest } : {}),
        knownRisks: [
          ...(checksPassed
            ? []
            : [`declared check failed: ${checks?.failedCheck ?? "(no worktree)"}`]),
          ...(checks?.drifted
            ? ["declared check modified the tested tree (re-observation drift)"]
            : []),
          ...(r.status === 0
            ? []
            : [`worker exit ${String(r.status)}: ${(r.stdout ?? "").slice(0, 300)}`]),
        ],
        claim: r.status === 0 && checksPassed ? "done" : "failed",
        // R4-005: measured usage; cost absent unless explicitly free.
        requestsUsed: 1,
        tokensUsed: estimateTokens(r.stdout ?? ""),
        stepsUsed: 1,
        ...(input.envelope.budget.maxCostUsd === 0 ? { costUsd: 0 } : {}),
      }
      // R4-004: per-actor evidence chain linked into the coordinator index.
      recordChildEvent(ledger, input.envelope.id, "shell", {
        exitCode: r.status,
        changedPaths,
        testExitCode: artifact.testExitCode,
        checkRecords: artifact.checkRecords ?? [],
        briefDigest: patchDigest(briefText),
      })
      return artifact
    }
    const { plan, results } = await runDelegated({
      parent,
      children: spec.children,
      repoDir,
      baseCommit: pinnedBase,
      ledger,
      board,
      executor,
      prepare: ({ envelope, worktree }) => {
        if (spec.executor?.kind === "shell") assertShellDispatchAllowed(envelope, worktree, repoDir)
        if (ctx.config === undefined)
          throw new Error("team dispatch requires a saved config (refusing to invent authority)")
      },
      console: loadTeamConsole(ctx, runId),
      boardRefresh: () => board.refresh(),
      // R4-005: shared ceilings propagate through the delegation path too.
      maxTotalSteps: parent.budget.maxSteps,
      deadlineMs: parent.budget.timeoutMs,
    })
    saveBoard(ctx, runId, board, boardMembers)
    // R4-004/R4-010: undispatched outcomes get coordinator events before
    // verification, so blocked children never erase the run's results.
    recordUndispatchedOutcomes(ledger, results)
    const actorCheck = ledger.verifyActors(spec.children.map((c) => c.id))
    if (!actorCheck.ok)
      throw new Error(`actor evidence verification failed: ${actorCheck.reason ?? "unknown"}`)
    const stateDir = phase4Dir(ctx.dataDir, runId)
    writeResultsPreservingPrior(stateDir, results)
    for (const r of results) {
      io.write(
        `${r.envelope.id}: ${r.status}${r.reasons.length > 0 ? ` (${r.reasons.join("; ")})` : ""}\n`,
      )
    }
    for (const r of plan.rejections)
      io.writeError(`rejected ${r.childId}: ${r.reasons.join("; ")}\n`)
    return results.every((r) => r.status === "succeeded") ? 0 : 1
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

async function handleTeamBudget(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const runId = readFlag(args, "--run")
  if (!runId) {
    io.writeError(
      "usage: bashwink team budget --run <id> reserve|settle|release|show|reconcile ...\n",
    )
    return 2
  }
  const sub = args.find((a) => ["reserve", "settle", "release", "show", "reconcile"].includes(a))
  const num = (flag: string): number => {
    const v = readFlag(args, flag)
    const n = v === undefined ? NaN : Number(v)
    if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be a non-negative number`)
    return n
  }
  let ledger: RunLedger
  try {
    // R4-005: first creation REQUIRES explicit --max-requests/--max-tokens
    // (and --max-cost for a priced run); the CLI never invents a budget.
    const dir = phase4Dir(ctx.dataDir, runId)
    if (!RunLedger.exists(dir)) {
      const maxRequests = readFlag(args, "--max-requests")
      const maxTokens = readFlag(args, "--max-tokens")
      const maxCost = readFlag(args, "--max-cost")
      if (maxRequests === undefined || maxTokens === undefined) {
        io.writeError(
          "usage: bashwink team budget --run <id> --max-requests <n> --max-tokens <n> [--max-cost <usd>] reserve|... (first creation fixes the limits)\n",
        )
        return 2
      }
      const limits: SharedBudget = {
        maxRequests: num("--max-requests"),
        maxTokens: num("--max-tokens"),
        maxCostUsd: maxCost === undefined ? -1 : num("--max-cost"),
      }
      ledger = RunLedger.create({ dir, runId, limits })
    } else {
      ledger = openRunLedger(ctx, runId)
    }
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  const reserveResult = (id: string) => ledger.reservations().find((r) => r.callId === id)
  try {
    if (sub === "reserve") {
      const childId = readFlag(args, "--child")
      // R09/C17: automatic identity is a fresh UUID per logical reservation
      // (wall-clock ids collide for distinct same-millisecond calls and the
      // ledger rightly refuses the replay). Explicit --call ids remain the
      // idempotency key for transport retries.
      const callId = readFlag(args, "--call") ?? `cli:${childId ?? "unknown"}:${randomUUID()}`

      if (!childId || !idSafeToken(childId)) {
        io.writeError(
          "usage: bashwink team budget --run <id> reserve --child <id> --requests <n> --tokens <n> [--cost <usd>] [--call <id>]\n",
        )
        return 2
      }
      const costRaw = readFlag(args, "--cost")
      // R4-005: under a hard cost cap, omitted --cost is unknown pricing,
      // never free. An explicitly priced 0 (--cost 0, local models) books.
      if (costRaw === undefined && ledger.snapshot().limits.maxCostUsd >= 0) {
        io.writeError(
          "refusing reserve without --cost under a hard cost cap (unknown pricing is not free)\n",
        )
        return 1
      }
      const result = ledger.reserve({
        actorId: childId,
        callId,
        amount: {
          requests: num("--requests"),
          tokens: num("--tokens"),
          costUsd: costRaw !== undefined ? Number(costRaw) : 0,
        },
      })
      if (!result.ok) {
        io.writeError(`${result.reason ?? "reservation refused"}\n`)
        return 1
      }
      io.write(`reserved ${callId} for ${childId}\n`)
      return 0
    }
    if (sub === "settle") {
      const id = readFlag(args, "--reservation")
      if (!id || reserveResult(id) === undefined) {
        io.writeError(`unknown reservation '${id ?? ""}'\n`)
        return 1
      }
      const costRaw = readFlag(args, "--cost")
      if (costRaw === undefined && ledger.snapshot().limits.maxCostUsd >= 0) {
        const rec = ledger.reservations().find((r) => r.callId === id)
        if (rec !== undefined && rec.reserved.costUsd > 0) {
          io.writeError(
            "refusing settle without --cost for a cost-reserved call (unknown pricing is not free)\n",
          )
          return 1
        }
      }
      const result = ledger.settle(id, {
        requests: num("--requests"),
        tokens: num("--tokens"),
        costUsd: costRaw !== undefined ? Number(costRaw) : 0,
      })
      if (!result.ok) {
        io.writeError(`${result.reason ?? "settlement refused"}\n`)
        return 1
      }
      io.write(`settled ${id}\n`)
      return 0
    }
    if (sub === "release") {
      const id = readFlag(args, "--reservation")
      if (!id || reserveResult(id) === undefined) {
        io.writeError(`unknown reservation '${id ?? ""}'\n`)
        return 1
      }
      const result = ledger.release(id, "confirmed unused (operator release)")
      if (!result.ok) {
        io.writeError(`${result.reason ?? "release refused"}\n`)
        return 1
      }
      io.write(`released ${id}\n`)
      return 0
    }
    if (sub === "reconcile") {
      // R4-003: recovery view. Dispatched-but-unsettled holds are the
      // crash-after-effect set: they keep their holds until reconciled
      // (settle with measured usage or markUncertain) and are NEVER
      // silently freed or re-dispatched. Undispatched pending holds are
      // safe to release with a confirmation.
      try {
        const dir2 = phase4Dir(ctx.dataDir, runId)
        if (!RunLedger.exists(dir2)) {
          io.writeError(`no ledger for run '${runId}'\n`)
          return 1
        }
        const reconcileLedger = RunLedger.open({ dir: dir2 })
        const uncertain = reconcileLedger.uncertainHolds()
        const pending = reconcileLedger.undispatched()
        io.write(`uncertain holds (reconcile before resuming): ${uncertain.length}\n`)
        for (const r of uncertain)
          io.write(
            `  ${r.callId} actor=${r.actorId} state=${r.state} reserved=${JSON.stringify(r.reserved)} dispatchedAt=${r.dispatchedAt ?? "?"}\n`,
          )
        io.write(`pending undispatched (safe to release with confirmation): ${pending.length}\n`)
        for (const r of pending)
          io.write(`  ${r.callId} actor=${r.actorId} reserved=${JSON.stringify(r.reserved)}\n`)
        return 0
      } catch (error) {
        io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
        return 1
      }
    }
    if (sub === "show") {
      const reservations = ledger.reservations().map((r) => ({
        id: r.callId,
        childId: r.actorId,
        requests: r.reserved.requests,
        tokens: r.reserved.tokens,
        costUsd: r.reserved.costUsd,
        settled: r.state === "settled",
        state: r.state,
      }))
      io.write(`${JSON.stringify({ usage: ledger.usage(), reservations }, null, 2)}\n`)
      return 0
    }
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  io.writeError("usage: bashwink team budget --run <id> reserve|settle|release|show ...\n")
  return 2
}

function idSafeToken(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}

// ---------------------------------------------------------------------------
// handoff (BW-078)
// ---------------------------------------------------------------------------

async function handleHandoff(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const sub = args[0]
  if (sub === "write") {
    const runId = readFlag(args, "--run")
    const phase = readFlag(args, "--phase")
    const goal = readFlag(args, "--goal")
    const contract = readFlag(args, "--contract")
    if (!runId || !phase || !goal || !contract) {
      io.writeError(
        "usage: bashwink handoff write --run <id> --phase <p> --goal <g> --contract <state> [--repo <dir>] [--out <file>] [--evidence-head <digest>] [--done <item>]... [--pending <item>]... [--next <item>]... [--risk <item>]...\n",
      )
      return 2
    }
    try {
      const repoFlag = readFlag(args, "--repo")
      const repoDir = repoFlag !== undefined ? path.resolve(ctx.cwd, repoFlag) : ctx.cwd
      // R4-003 (round 5): a baton without a pinned base refuses -- the
      // write resolves the repo base or fails, never persists unbound.
      let repoBase: string
      try {
        repoBase = baseCommitOf(repoDir)
      } catch (error) {
        io.writeError(
          `cannot pin repository base in '${repoDir}': ${error instanceof Error ? error.message : String(error)} (refusing to write an unbound baton)\n`,
        )
        return 1
      }
      const baton: HandoffBaton = createHandoff({
        runId,
        repoDir: path.resolve(repoDir),
        baseCommit: repoBase,
        phase,
        goal,
        contractState: contract,
        evidenceHead: readFlag(args, "--evidence-head") ?? null,
        completed: readRepeated(args, "--done"),
        pending: readRepeated(args, "--pending"),
        nextActions: readRepeated(args, "--next"),
        openRisks: readRepeated(args, "--risk"),
      })
      const out =
        readFlag(args, "--out") ?? path.join(phase4Dir(ctx.dataDir, runId), "handoff.json")
      writeHandoff(out, baton)
      io.write(`handoff written to ${out} (digest ${baton.digest.slice(0, 16)}…)\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (sub === "show") {
    const file = readFlag(args, "--file")
    const runId = readFlag(args, "--run")
    const target =
      file !== undefined
        ? path.resolve(ctx.cwd, file)
        : runId !== undefined
          ? path.join(phase4Dir(ctx.dataDir, runId), "handoff.json")
          : undefined
    if (target === undefined) {
      io.writeError("usage: bashwink handoff show --file <baton.json> | --run <id>\n")
      return 2
    }
    try {
      const baton = readHandoff(target)
      io.write(`${JSON.stringify(baton, null, 2)}\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (sub === "consume") {
    // R4-003: recovery consumes the baton -- validates run/repo/evidence
    // binding and prints the pending work the resumed run must do.
    const runId = readFlag(args, "--run")
    const file = readFlag(args, "--file")
    const repoFlag = readFlag(args, "--repo")
    const target =
      file !== undefined
        ? path.resolve(ctx.cwd, file)
        : runId !== undefined
          ? path.join(phase4Dir(ctx.dataDir, runId), "handoff.json")
          : undefined
    if (target === undefined || runId === undefined) {
      io.writeError(
        "usage: bashwink handoff consume --run <id> [--file <baton.json>] [--repo <dir>]\n",
      )
      return 2
    }
    try {
      const baton = readHandoff(target)
      let currentHead: string | null = undefined as unknown as string | null
      const ledgerDir = phase4Dir(ctx.dataDir, runId)
      if (RunLedger.exists(ledgerDir)) {
        const ledger = RunLedger.open({ dir: ledgerDir })
        const actors = ledger.snapshot().actors
        const heads = Object.values(actors).map((a) => a.head)
        currentHead = heads.length > 0 ? heads.sort().join(",") : null
      }
      const consumed = consumeHandoff(baton, {
        runId,
        ...(repoFlag !== undefined ? { repoDir: path.resolve(ctx.cwd, repoFlag) } : {}),
        ...(currentHead !== undefined ? { evidenceHead: currentHead } : {}),
      })
      io.write(`${JSON.stringify(consumed, null, 2)}\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  io.writeError("usage: bashwink handoff write|show|consume ...\n")
  return 2
}

// ---------------------------------------------------------------------------
// skills audit / review (BW-072, BW-102)
// ---------------------------------------------------------------------------

/**
 * R4-018 (round 3): corroborate a program run record against TRUSTED
 * storage. A caller-supplied JSON alone proves nothing -- the run must
 * exist as a saved run summary (or phase4 team run) under this profile,
 * and the supplied record's identity fields must match it.
 */
function corroborateProgramRun(
  ctx: Phase4CliContext,
  run: import("./execute-code.ts").ProgramRunRecord,
): void {
  // R4-024 (round 6): a caller-controlled programId must never steer a
  // filesystem lookup. Shared identifier guard + containment before any
  // path construction.
  if (typeof run.programId !== "string" || !idSafeToken(run.programId))
    throw new Error(
      `program id '${String(run.programId)}' is not a canonical identifier (lookup refused)`,
    )
  const stored = loadRunRecord(ctx.dataDir, run.programId)
  // R4-018 (round 4): existence is not corroboration -- parse the stored
  // team results and require THIS program identity among completed
  // outcomes. An empty or unrelated results.json refuses.
  let phase4Run = false
  try {
    const phase4Root = path.resolve(ctx.dataDir, "phase4")
    const resultsFile = path.resolve(phase4Root, run.programId, "results.json")
    const rel = path.relative(phase4Root, resultsFile)
    if (rel.startsWith("..") || path.isAbsolute(rel))
      throw new Error(
        `program id '${run.programId}' escapes the phase4 state root (lookup refused)`,
      )
    if (existsSync(resultsFile)) {
      const parsed = JSON.parse(readFileSync(resultsFile, "utf8")) as unknown
      if (Array.isArray(parsed)) {
        phase4Run = parsed.some((r) => {
          if (r === null || typeof r !== "object") return false
          const rec = r as {
            status?: unknown
            envelope?: { id?: unknown }
            artifact?: { childId?: unknown }
          }
          const identity =
            (rec.envelope?.id as string | undefined) ??
            (rec.artifact?.childId as string | undefined)
          return identity === run.programId && rec.status === "succeeded"
        })
      }
    }
  } catch {
    phase4Run = false
  }
  if (stored === undefined && !phase4Run)
    throw new Error(
      `program run '${run.programId}' not corroborated by stored completed results (fabricated run records refused; retain only runs this profile recorded with this identity)`,
    )
  if (stored !== undefined && stored.outcome !== "completed")
    throw new Error(
      `stored run '${run.programId}' outcome is '${stored.outcome}', not completed (retention refused)`,
    )
}

async function handleSkills(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const sub = args[0]
  if (sub === "audit") {
    const dir = readFlag(args, "--dir")
    if (!dir) {
      io.writeError(
        "usage: bashwink skills audit --dir <toolDir> [--expected <digest>] [--kind skill|mcp]\n",
      )
      return 2
    }
    const kindRaw = readFlag(args, "--kind") ?? "skill"
    if (kindRaw !== "skill" && kindRaw !== "mcp") {
      io.writeError("--kind must be skill or mcp\n")
      return 2
    }
    try {
      const fingerprint = fingerprintToolDir({
        name: path.basename(path.resolve(ctx.cwd, dir)),
        kind: kindRaw,
        dir: path.resolve(ctx.cwd, dir),
      })
      const audit = auditTool({ fingerprint, expectedDigest: readFlag(args, "--expected") ?? null })
      io.write(`${JSON.stringify({ ...audit, files: fingerprint.files }, null, 2)}\n`)
      io.write(`allowed: ${isToolAllowed(audit)}\n`)
      return isToolAllowed(audit) ? 0 : 1
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (sub === "review") {
    const programFile = readFlag(args, "--program-file")
    const runRecordFile = readFlag(args, "--run-record")
    if (!programFile || !runRecordFile) {
      io.writeError(
        "usage: bashwink skills review --program-file <file> --run-record <programRun.json>\n",
      )
      return 2
    }
    try {
      const programText = readFileSync(path.resolve(ctx.cwd, programFile), "utf8")
      const run = readJsonFile(path.resolve(ctx.cwd, runRecordFile)) as ProgramRunRecord
      corroborateProgramRun(ctx, run)
      const review = reviewGeneratedProgram({ programId: run.programId, programText, run })
      io.write(`${JSON.stringify(review, null, 2)}\n`)
      return review.candidate ? 0 : 1
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  // BW-026/027/077/102: durable candidate store (propose -> accept -> evaluate
  // -> promote -> load-for-use; revoke/delete for rollback).
  if (
    sub === "propose" ||
    sub === "list" ||
    sub === "show" ||
    sub === "accept" ||
    sub === "evaluate" ||
    sub === "promote" ||
    sub === "revoke" ||
    sub === "delete" ||
    sub === "load"
  ) {
    return handleSkillStore(sub, args, ctx, io)
  }
  // BW-072: enforced fingerprint trust at load time (approve pins a digest;
  // check-load refuses changed/untrusted tools).
  if (sub === "approve" || sub === "check-load") {
    return handleToolTrust(sub, args, ctx, io)
  }
  io.writeError(
    "usage: bashwink skills audit|review|propose|list|show|accept|evaluate|promote|revoke|delete|load|approve|check-load ...\n",
  )
  return 2
}

function toolTrust(ctx: Phase4CliContext): ToolTrustStore {
  return new ToolTrustStore(ToolTrustStore.fileFor(ctx.dataDir))
}

async function handleToolTrust(
  sub: string,
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const dir = readFlag(args, "--dir")
  const name = readFlag(args, "--name")
  const kindRaw = readFlag(args, "--kind") ?? "skill"
  if (!dir || !name || (kindRaw !== "skill" && kindRaw !== "mcp")) {
    io.writeError(
      `usage: bashwink skills ${sub} --dir <toolDir> --name <name> [--kind skill|mcp] [--by <approver>]\n`,
    )
    return 2
  }
  const kind = kindRaw as "skill" | "mcp"
  const absDir = path.resolve(ctx.cwd, dir)
  const capabilitiesRaw = readFlag(args, "--capabilities")
  const capabilities =
    capabilitiesRaw !== undefined
      ? capabilitiesRaw
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean)
      : undefined
  const store = toolTrust(ctx)
  try {
    if (sub === "approve") {
      const by = readFlag(args, "--by") ?? ""
      const record = store.approve({
        name,
        kind,
        dir: absDir,
        approvedBy: by,
        ...(capabilities !== undefined ? { capabilities } : {}),
      })
      io.write(
        `approved ${name} (${kind}) digest=${record.approvedDigest.slice(0, 16)} by ${record.approvedBy}\n`,
      )
      return 0
    }
    const decision = store.decideLoad({
      name,
      kind,
      dir: absDir,
      ...(capabilities !== undefined ? { capabilities } : {}),
    })
    io.write(`${JSON.stringify(decision, null, 2)}\n`)
    io.write(`allowed: ${decision.allowed}\n`)
    if (!decision.allowed) {
      try {
        store.assertLoadable({
          name,
          kind,
          dir: absDir,
          ...(capabilities !== undefined ? { capabilities } : {}),
        })
      } catch (error) {
        io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    return decision.allowed ? 0 : 1
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

function skillStore(ctx: Phase4CliContext): SkillCandidateStore {
  return new SkillCandidateStore(path.join(ctx.dataDir, "phase4", "skills"))
}

function readSkillJsonFlag(args: readonly string[], flag: string): unknown {
  const raw = readFlag(args, flag)
  if (raw === undefined) throw new Error(`${flag} is required`)
  return JSON.parse(raw) as unknown
}

async function handleSkillStore(
  sub: string,
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const store = skillStore(ctx)
  try {
    if (sub === "list") {
      io.write(
        `${JSON.stringify(
          store.list().map((c) => ({
            id: c.id,
            state: c.state,
            origin: c.proposal.origin,
            trust: classifySkillTrust(c.proposal.origin),
            reviewed: c.proposal.trust === "reviewed",
            digest: c.contentDigest.slice(0, 16),
          })),
          null,
          2,
        )}\n`,
      )
      return 0
    }
    if (sub === "propose") {
      const originRaw = readFlag(args, "--origin") ?? "repo-local"
      if (
        originRaw !== "local-verified" &&
        originRaw !== "repo-local" &&
        originRaw !== "external"
      ) {
        io.writeError("--origin must be local-verified|repo-local|external\n")
        return 2
      }
      const origin = originRaw as SkillOrigin
      // BW-102: --apply retains a REVIEWED generated program as a candidate.
      // The review (phase4-audit) must pass every check; anything else refuses.
      if (args.includes("--apply")) {
        const programFile = readFlag(args, "--program-file")
        const runRecordFile = readFlag(args, "--run-record")
        if (!programFile || !runRecordFile) {
          io.writeError(
            "usage: bashwink skills propose --apply --program-file <file> --run-record <programRun.json> --input <json>\n",
          )
          return 2
        }
        const input = readSkillJsonFlag(args, "--input") as {
          name: string
          title: string
          objective: string
          steps: readonly string[]
          originRuns: readonly string[]
        }
        const programText = readFileSync(path.resolve(ctx.cwd, programFile), "utf8")
        const run = readJsonFile(path.resolve(ctx.cwd, runRecordFile)) as ProgramRunRecord
        // R4-018: retention requires (a) a corroborated stored run and
        // (b) explicit operator consent -- fabricated records and
        // silent retention both refuse.
        corroborateProgramRun(ctx, run)
        if (!args.includes("--retain-consent")) {
          io.writeError(
            "retention refused: explicit --retain-consent is required to retain a generated program as a skill candidate\n",
          )
          return 1
        }
        const review = reviewGeneratedProgram({ programId: run.programId, programText, run })
        if (!review.candidate) {
          io.writeError(
            `program review failed; retention refused (${review.checks
              .filter((c) => !c.ok)
              .map((c) => c.id)
              .join(", ")})\n`,
          )
          return 1
        }
        const { createHash } = await import("node:crypto")
        const reviewDigest = createHash("sha256")
          .update(JSON.stringify(review.checks), "utf8")
          .digest("hex")
        const record = store.createFromProgram({
          name: input.name,
          title: input.title,
          objective: input.objective,
          steps: input.steps,
          programText,
          reviewDigest,
          runRef: `run:${run.programId}`,
          originRuns: input.originRuns,
          verifiedRun: {
            programId: run.programId,
            outcome: run.outcome,
            exitCode: run.exitCode,
            policyDigest: run.policyDigest,
            outputDigest: run.outputDigest,
          },
        })
        io.write(`candidate ${record.id} retained from reviewed program (state=${record.state})\n`)
        return 0
      }
      const input = readSkillJsonFlag(args, "--input") as {
        name: string
        title: string
        objective: string
        steps: readonly string[]
        prerequisites?: readonly string[]
        caveats?: readonly string[]
        originRuns: readonly string[]
      }
      const record = store.create({ ...input, origin })
      io.write(`proposed ${record.id} (state=${record.state}, trust=${record.proposal.trust})\n`)
      return 0
    }
    const id = readFlag(args, "--id")
    if (!id) {
      io.writeError(`usage: bashwink skills ${sub} --id <candidate-id> ...\n`)
      return 2
    }
    if (sub === "show") {
      const record = store.get(id)
      if (record === undefined) {
        io.writeError(`unknown skill candidate '${id}'\n`)
        return 1
      }
      io.write(`${JSON.stringify(record, null, 2)}\n`)
      return 0
    }
    if (sub === "accept" || sub === "promote") {
      const reviewer = readFlag(args, "--reviewer") ?? ""
      const evidence = readRepeated(args, "--evidence")
      const record =
        sub === "accept"
          ? store.accept(id, { reviewer, evidence })
          : store.promote(id, { reviewer, evidence })
      io.write(
        `${sub === "accept" ? "accepted" : "promoted"} ${record.id} (state=${record.state})\n`,
      )
      return 0
    }
    if (sub === "evaluate") {
      const tasks = readSkillJsonFlag(args, "--tasks") as readonly EvalTask[]
      // R4-017: production evaluation resolves every evidence pointer to
      // a recorded run under this profile's phase4 state (a run dir with
      // results or a ledger index). Unresolvable pointers refuse before
      // any outcome is booked.
      const resolveSkillEvidence = (pointer: string): boolean => {
        const m = /^run:([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/.exec(pointer.trim())
        if (m === null) return false
        const runDir = path.join(ctx.dataDir, "phase4", m[1]!)
        // R4-017 (round 4): existence is not evidence -- the recorded
        // results must PARSE and contain at least one completed child
        // outcome for a real actor in this run. An empty [] file (or a
        // ledger index alone) resolves nothing.
        try {
          const resultsFile = path.join(runDir, "results.json")
          if (!existsSync(resultsFile)) return false
          const parsed = JSON.parse(readFileSync(resultsFile, "utf8")) as unknown
          if (!Array.isArray(parsed) || parsed.length === 0) return false
          // R4-017 (round 5): only a SUCCEEDED outcome resolves a
          // successful-observation pointer.
          // R4-017 (round 6): a bare status string is not evidence --
          // the succeeded ids must be VERIFIED against the run's ledger
          // evidence chain (verifyActors), so an unrelated child's
          // handwritten "succeeded" record resolves nothing.
          const succeededIds = parsed
            .filter(
              (
                r,
              ): r is {
                status: string
                envelope?: { id?: unknown }
                artifact?: { childId?: unknown }
              } =>
                r !== null &&
                typeof r === "object" &&
                (r as { status?: unknown }).status === "succeeded",
            )
            .map(
              (r) =>
                (r.envelope?.id as string | undefined) ??
                (r.artifact?.childId as string | undefined) ??
                "",
            )
            .filter((id) => id.length > 0)
          if (succeededIds.length === 0) return false
          const ledgerDir = path.join(ctx.dataDir, "phase4", m[1]!)
          if (!RunLedger.exists(ledgerDir)) return false
          const ledger = RunLedger.open({ dir: ledgerDir })
          // verifyActors throws unless every nr is linked + chain valid.
          ledger.verifyActors(succeededIds)
          return true
        } catch {
          return false
        }
      }
      const report = store.evaluate(id, tasks, resolveSkillEvidence)
      io.write(`${JSON.stringify(report, null, 2)}\n`)
      return report.decision === "promote-candidate" ? 0 : 1
    }
    if (sub === "revoke") {
      const reason = readFlag(args, "--reason") ?? ""
      const record = store.revoke(id, reason)
      io.write(`revoked ${record.id}: ${record.revokedReason ?? ""}\n`)
      return 0
    }
    if (sub === "delete") {
      store.delete(id)
      io.write(`deleted ${id}\n`)
      return 0
    }
    if (sub === "load") {
      // R4-016: the trust gate is MANDATORY at consumption. Omitting
      // --dir defaults to the store directory itself (never a bypass):
      // the loaded record's canonical source must be the approved dir.
      const loadDir = readFlag(args, "--dir") ?? store.dir
      const capabilitiesRaw = readFlag(args, "--capabilities")
      const loaded = store.loadForUse(id, {
        trustStore: toolTrust(ctx),
        dir: path.resolve(ctx.cwd, loadDir),
        ...(capabilitiesRaw !== undefined
          ? {
              capabilities: capabilitiesRaw
                .split(",")
                .map((c) => c.trim())
                .filter(Boolean),
            }
          : {}),
      })
      io.write(`${loaded.content}`)
      io.write(
        `[skill ${id} digest=${loaded.digest.slice(0, 16)} trust=${loaded.trust} untrusted=true]\n`,
      )
      return 0
    }
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  io.writeError(`usage: bashwink skills ${sub} ...\n`)
  return 2
}

// ---------------------------------------------------------------------------
// debug ledger (BW-079)
// ---------------------------------------------------------------------------

function ledgerFile(ctx: Phase4CliContext, runId?: string): string {
  // R4-019: ONE persistent store per workspace, shared by the CLI and the
  // task loop. The task loop scopes hypotheses by (runId, canonical
  // workspace path) INSIDE the ledger; the file key is the workspace hash
  // so operator diagnosis and loop-recorded opens meet in one scope.
  void runId
  const key = createHash("sha256").update(path.resolve(ctx.cwd)).digest("hex").slice(0, 16)
  return path.join(ctx.dataDir, "phase4", `debug-ledger-${key}.json`)
}

function debugWorkspaceKey(ctx: Phase4CliContext): string {
  // R4-019: hypotheses carry the CANONICAL workspace path (the exact
  // string the task loop stamps), never a hash -- hashes and paths can
  // never compare equal, which is how the old scopes missed each other.
  try {
    return realpathSync(ctx.cwd)
  } catch {
    return path.resolve(ctx.cwd)
  }
}

function loadLedger(ctx: Phase4CliContext, runId?: string): PersistentDebugLedger {
  void runId
  return new PersistentDebugLedger({ file: ledgerFile(ctx) })
}

function saveLedger(ctx: Phase4CliContext, ledger: HypothesisLedger, runId?: string): void {
  void runId
  void ctx
  void ledger
  // PersistentDebugLedger persists on every mutation; nothing to flush.
}

async function handleDebug(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  if (args[0] !== "ledger") {
    io.writeError("usage: bashwink debug ledger add|evidence|confirm|refute|root-cause|show ...\n")
    return 2
  }
  const runIdFlag = readFlag(args, "--run")
  if (runIdFlag === undefined || runIdFlag.trim() === "") {
    io.writeError(
      "usage: bashwink debug ledger --run <run-id> add|evidence|confirm|refute|root-cause|show ...\n",
    )
    return 2
  }
  // `--run <id>` occupies tokens after `ledger`: the subcommand follows it.
  const sub = args[args.indexOf(runIdFlag) + 1]
  const ledger = loadLedger(ctx, runIdFlag)
  try {
    if (sub === "add") {
      const id = readFlag(args, "--id")
      const claim = readFlag(args, "--claim")
      if (!id || !claim) {
        io.writeError(
          "usage: bashwink debug ledger add --id <id> --claim <text> [--test <distinguishing test>]\n",
        )
        return 2
      }
      const test = readFlag(args, "--test")
      const alternative = readFlag(args, "--alternative")
      ledger.add({
        id,
        claim,
        ...(test !== undefined ? { distinguishingTest: test } : {}),
        runId: runIdFlag,
        workspace: debugWorkspaceKey(ctx),
        ...(alternative !== undefined ? { alternativeId: alternative } : {}),
      })
      saveLedger(ctx, ledger, runIdFlag)
      io.write(`hypothesis ${id} open\n`)
      return 0
    }
    if (sub === "evidence") {
      const id = readFlag(args, "--id")
      const pointer = readFlag(args, "--pointer")
      if (!id || !pointer) {
        io.writeError("usage: bashwink debug ledger evidence --id <id> --pointer <ref>\n")
        return 2
      }
      // R4-019 (round 3): attaching a probe: pointer RECORDS the
      // observation (the operator ran the probe or cites its recorded
      // output -- detail required, nonempty). Confirmation later
      // resolves against these records, never bare strings.
      const detail = readFlag(args, "--detail")
      // R4-019 (round 6): scope check FIRST -- a foreign-run/foreign-workspace
      // operation must refuse before ANY mutation (the old order recorded
      // the observation into the shared pointer before validating scope).
      {
        const t = ledger.all().find((h) => h.id === id)
        if (t === undefined || t.runId !== runIdFlag || t.workspace !== debugWorkspaceKey(ctx)) {
          io.writeError(
            `hypothesis '${id}' is not in run '${runIdFlag}' scope (foreign-run operation refused)\n`,
          )
          return 1
        }
      }
      const working = ledger
      if (pointer.startsWith("probe:") && working instanceof PersistentDebugLedger) {
        if (detail === undefined || detail.trim().length === 0) {
          io.writeError(
            "usage: bashwink debug ledger evidence --id <id> --pointer probe:<ref> --detail <observed result>\n",
          )
          return 2
        }
        working.recordObservation(pointer, detail)
      }
      ledger.attachEvidence(id, pointer)
      saveLedger(ctx, ledger, runIdFlag)
      io.write(`evidence attached to ${id}\n`)
      return 0
    }
    if (sub === "confirm") {
      const id = readFlag(args, "--id")
      if (!id) {
        io.writeError(
          "usage: bashwink debug ledger confirm --id <id> [--test <distinguishing test>]\n",
        )
        return 2
      }
      // R4-019 (round 4): operations are scoped to the requested run --
      // a hypothesis from another run/workspace refuses here.
      const target = ledger.all().find((h) => h.id === id)
      if (
        target === undefined ||
        target.runId !== runIdFlag ||
        target.workspace !== debugWorkspaceKey(ctx)
      ) {
        io.writeError(
          `hypothesis '${id}' is not in run '${runIdFlag}' scope (foreign-run operation refused)\n`,
        )
        return 1
      }
      // The auto-opened triggering hypothesis carries no distinguishing
      // test; the operator names it here (confirm() requires one).
      const test = readFlag(args, "--test")
      if (test !== undefined) ledger.setDistinguishingTest(id, test)
      ledger.confirm(id)
      saveLedger(ctx, ledger, runIdFlag)
      io.write(`hypothesis ${id} confirmed\n`)
      return 0
    }
    if (sub === "refute") {
      const id = readFlag(args, "--id")
      const reason = readFlag(args, "--reason")
      if (!id || !reason) {
        io.writeError("usage: bashwink debug ledger refute --id <id> --reason <text>\n")
        return 2
      }
      {
        const t = ledger.all().find((h) => h.id === id)
        if (t === undefined || t.runId !== runIdFlag || t.workspace !== debugWorkspaceKey(ctx)) {
          io.writeError(
            `hypothesis '${id}' is not in run '${runIdFlag}' scope (foreign-run operation refused)\n`,
          )
          return 1
        }
      }
      ledger.refute(id, reason)
      saveLedger(ctx, ledger, runIdFlag)
      io.write(`hypothesis ${id} refuted\n`)
      return 0
    }
    if (sub === "root-cause") {
      // R4-019 (round 6): root-cause resolves ONLY over this run+workspace
      // scope -- hypotheses from other scopes never participate.
      const declared = ledger.declareRootCause({
        runId: runIdFlag,
        workspace: debugWorkspaceKey(ctx),
      })
      io.write(`${JSON.stringify(declared, null, 2)}\n`)
      return declared.rootCauseId !== null ? 0 : 1
    }
    if (sub === "show") {
      io.write(`${JSON.stringify({ hypotheses: ledger.all() }, null, 2)}\n`)
      return 0
    }
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  io.writeError("usage: bashwink debug ledger add|evidence|confirm|refute|root-cause|show ...\n")
  return 2
}

// ---------------------------------------------------------------------------
// sandbox suite (BW-074)
// ---------------------------------------------------------------------------

async function handleSandbox(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  if (args[0] !== "suite") {
    io.writeError("usage: bashwink sandbox suite\n")
    return 2
  }
  if (ctx.config === undefined) {
    io.writeError("sandbox suite requires a saved config (run bashwink setup)\n")
    return 1
  }
  try {
    const report = await runSandboxNetworkCredentialSuite({ config: ctx.config })
    io.write(`${JSON.stringify(report, null, 2)}\n`)
    return report.networkAndCredentialSafe && report.enforced ? 0 : 1
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export async function runPhase4Command(
  argv: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  // R4-001: refuse (exit 1) instead of propagating authority/validation
  // throws as unhandled rejections. Handlers that already catch their own
  // errors are unaffected; the wrapper covers pre-validation throws.
  try {
    return await runPhase4CommandInner(argv, ctx, io)
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

async function runPhase4CommandInner(
  argv: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const [first, second] = argv
  if (first === "team") {
    if (second === "validate") return handleTeamValidate(argv.slice(2), ctx, io)
    if (second === "run") return handleTeamRun(argv.slice(2), ctx, io)
    if (second === "integrate") return handleTeamIntegrate(argv.slice(2), ctx, io)
    if (second === "worktree") return handleTeamWorktree(argv.slice(2), ctx, io)
    if (second === "board") return handleTeamBoard(argv.slice(2), ctx, io)
    if (second === "console") return handleTeamConsole(argv.slice(2), ctx, io)
    if (second === "budget") return handleTeamBudget(argv.slice(2), ctx, io)
    if (second === "delegate") return handleTeamDelegate(argv.slice(2), ctx, io)
    io.writeError(
      "usage: bashwink team validate|run|integrate|worktree|board|console|budget|delegate ...\n",
    )
    return 2
  }
  if (first === "handoff") return handleHandoff(argv.slice(1), ctx, io)
  if (first === "skills") return handleSkills(argv.slice(1), ctx, io)
  if (first === "debug") return handleDebug(argv.slice(1), ctx, io)
  if (first === "sandbox") return handleSandbox(argv.slice(1), ctx, io)
  io.writeError(`unknown Phase 4 command '${first ?? ""}'\n`)
  return 2
}

export const PHASE4_COMMANDS: readonly string[] = ["team", "handoff", "skills", "debug", "sandbox"]

// Re-exported for the terminal integration tests / successor harness.
export { validateChildArtifact }
