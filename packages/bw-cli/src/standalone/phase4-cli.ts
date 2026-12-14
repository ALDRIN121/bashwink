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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  MessageBoard,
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
import { executeCodeIsolated, nodeBinaryPath } from "./execute-code.ts"
import {
  HypothesisLedger,
  TeamConsole,
  auditTool,
  fingerprintToolDir,
  isToolAllowed,
  reviewGeneratedProgram,
} from "./phase4-audit.ts"
import {
  BudgetLedger,
  EvidenceChain,
  createHandoff,
  readHandoff,
  runSandboxNetworkCredentialSuite,
  writeHandoff,
  type HandoffBaton,
  type SharedBudget,
} from "./phase4-support.ts"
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
}

function phase4Dir(dataDir: string, runId: string): string {
  // runId arrives from argv; keep it inside the phase4 tree.
  const safe = runId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128) || "run"
  return path.join(dataDir, "phase4", safe)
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
  return {
    tools: ["list_files", "read_file", "edit_file", "run_command", "execute_code"],
    writablePaths: ["."],
    readablePaths: ["."],
    network: false,
    credentials: [],
    budget: { maxRequests: 10_000, maxTokens: 10_000_000, maxSteps: 200, timeoutMs: 1_800_000 },
    model: config?.model ?? " unspecified",
  }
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
  const problems: string[] = []
  const shape = envelope as Partial<ChildEnvelope>
  if (typeof shape.id !== "string" || shape.id.length === 0)
    problems.push("envelope id is required")
  if (!Array.isArray(shape.tools)) problems.push("envelope tools must be an array")
  if (!Array.isArray(shape.readablePaths)) problems.push("envelope readablePaths must be an array")
  if (!Array.isArray(shape.writablePaths)) problems.push("envelope writablePaths must be an array")
  if (!Array.isArray(shape.credentials)) problems.push("envelope credentials must be an array")
  if (!Array.isArray(shape.testChecks)) problems.push("envelope testChecks must be an array")
  if (shape.budget === undefined || typeof shape.budget !== "object")
    problems.push("envelope budget is required")
  if (problems.length > 0) {
    io.writeError(`envelope malformed:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`)
    return 1
  }
  const parentFile = readFlag(args, "--parent")
  const parent = parentFile
    ? (readJsonFile(path.resolve(ctx.cwd, parentFile)) as ParentGrant)
    : defaultParentGrant(ctx.config)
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
  const repoDir = readFlag(args, "--repo") ?? ctx.cwd
  const parent = spec.parent ?? defaultParentGrant(ctx.config)
  const chain = new EvidenceChain()
  const worktrees: { worktree: string; branch?: string }[] = []
  const executorProgram = readFlag(args, "--executor-program")
  const executor = async (input: {
    envelope: ChildEnvelope
    worktree: string | null
    branch: string | null
  }) => {
    const { envelope, worktree } = input
    if (executorProgram !== undefined) {
      // Deterministic production executor: run the declared program file sandboxed
      // (BW-098) with the child's goal as its input; the artifact carries real evidence.
      if (ctx.config === undefined)
        throw new Error("team run requires a saved config for execute_code")
      const programText = readFileSync(path.resolve(ctx.cwd, executorProgram), "utf8")
      const record = await executeCodeIsolated({
        config: ctx.config,
        programId: envelope.id,
        programText,
        runtimePath: nodeBinaryPath(),
        timeoutMs: envelope.budget.timeoutMs,
      })
      chain.append(envelope.id, "execute_code", JSON.stringify(record))
      const changedPaths = worktree !== null ? changedPathsOf(worktree) : []
      const artifact: ChildArtifact = {
        childId: envelope.id,
        changedPaths,
        patchId: patchDigest(programText),
        commitId: null,
        testExitCode: record.exitCode,
        knownRisks: [],
        claim: record.outcome === "completed" && record.exitCode === 0 ? "done" : "failed",
        requestsUsed: 1,
        tokensUsed: 0,
        stepsUsed: 1,
      }
      return artifact
    }
    if (spec.executor?.kind === "shell") {
      // {{childId}} / {{worktree}} placeholders bind per-child data the spec cannot name
      // statically (e.g. node worker.cjs {{childId}} writes src/dir<child-specific>/).
      const subst = (s: string): string =>
        s.replaceAll("{{childId}}", envelope.id).replaceAll("{{worktree}}", worktree ?? repoDir)
      const r = spawnSync(spec.executor.command, spec.executor.args.map(subst), {
        cwd: worktree ?? repoDir,
        encoding: "utf8",
        timeout: envelope.budget.timeoutMs,
      })
      const changedPaths = worktree !== null ? changedPathsOf(worktree) : []
      const artifact: ChildArtifact = {
        childId: envelope.id,
        changedPaths,
        patchId: null,
        commitId: null,
        testExitCode: r.status,
        knownRisks: [],
        claim: r.status === 0 ? "done" : "failed",
        requestsUsed: 1,
        tokensUsed: 0,
        stepsUsed: 1,
      }
      chain.append(envelope.id, "shell", (r.stdout ?? "") + (r.stderr ?? ""))
      return artifact
    }
    throw new Error("team run requires --executor-program <file> or a shell executor in the spec")
  }
  const results = await scheduleChildren(spec.children, parent, { repoDir, executor })
  const stateDir = phase4Dir(ctx.dataDir, readFlag(args, "--run") ?? `team-${Date.now()}`)
  for (const r of results) {
    if (r.worktree !== undefined)
      worktrees.push({
        worktree: r.worktree,
        ...(r.branch !== undefined ? { branch: r.branch } : {}),
      })
  }
  writeJsonFile(path.join(stateDir, "results.json"), results)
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

function changedPathsOf(worktree: string): string[] {
  // --untracked-files=all expands untracked directories into individual files;
  // the default porcelain collapses them to `src/`, which falsely reads as an
  // out-of-scope change and fails the artifact gate for in-scope writes.
  const r = gitOut(worktree, ["status", "--porcelain", "--untracked-files=all"])
  if (r.status !== 0) return []
  return r.stdout
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
}

async function handleTeamIntegrate(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const runId = readFlag(args, "--run")
  const repoDir = path.resolve(ctx.cwd, readFlag(args, "--repo") ?? ".")
  const base = readFlag(args, "--base")
  if (!runId || !base) {
    io.writeError("usage: bashwink team integrate --run <id> --base <commit> [--repo <dir>]\n")
    return 2
  }
  const resultsFile = path.join(phase4Dir(ctx.dataDir, runId), "results.json")
  if (!existsSync(resultsFile)) {
    io.writeError(`no team results for run '${runId}'\n`)
    return 1
  }
  const results = readJsonFile(resultsFile) as ChildResult[]
  const integration = integrateChildren({ repoDir, baseCommit: base, children: results })
  io.write(`integration worktree: ${integration.worktree}\n`)
  io.write(`merged: ${integration.merged.join(", ") || "none"}\n`)
  for (const c of integration.conflicts) io.write(`conflict ${c.childId}: ${c.reason}\n`)
  return integration.conflicts.length === 0 ? 0 : 1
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

function loadBoard(ctx: Phase4CliContext, runId: string, members: readonly string[]): MessageBoard {
  const file = path.join(phase4Dir(ctx.dataDir, runId), "board.json")
  if (!existsSync(file)) return new MessageBoard(runId, new Set(members))
  const data = readJsonFile(file) as {
    members: readonly string[]
    posts: readonly {
      id: string
      sender: string
      text: string
      mentions: readonly string[]
      at?: string
    }[]
  }
  const board = new MessageBoard(runId, new Set(data.members))
  for (const p of data.posts)
    board.post({
      id: p.id,
      sender: p.sender,
      text: p.text,
      mentions: p.mentions,
      ...(p.at !== undefined ? { at: p.at } : {}),
    })
  return board
}

function saveBoard(
  ctx: Phase4CliContext,
  runId: string,
  board: MessageBoard,
  members: readonly string[],
): void {
  writeJsonFile(path.join(phase4Dir(ctx.dataDir, runId), "board.json"), {
    members,
    posts: board
      .all()
      .map((p) => ({ id: p.id, sender: p.sender, text: p.text, mentions: p.mentions, at: p.at })),
  })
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
  const board = loadBoard(ctx, runId, members)
  // Board members are persisted; a first post with --members registers the run's members.
  if (sub === "post") {
    const from = readFlag(args, "--from")
    const text = readFlag(args, "--text")
    const id = readFlag(args, "--id") ?? `post-${board.all().length + 1}`
    if (!from || !text) {
      io.writeError(
        "usage: bashwink team board --run <id> post --from <member> --text <text> [--mention <member>]... [--members a,b,c]\n",
      )
      return 2
    }
    try {
      const post = board.post({ id, sender: from, text, mentions: readRepeated(args, "--mention") })
      saveBoard(ctx, runId, board, members)
      io.write(`posted #${post.seq} ${post.id} from ${post.sender}\n`)
      return 0
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (sub === "list") {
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

const DEFAULT_BUDGET: SharedBudget = {
  maxRequests: 100_000,
  maxTokens: 50_000_000,
  maxCostUsd: 100,
}

function loadBudget(ctx: Phase4CliContext, runId: string): BudgetLedger | undefined {
  const file = path.join(phase4Dir(ctx.dataDir, runId), "budget.json")
  if (!existsSync(file)) return undefined
  const data = readJsonFile(file) as {
    budget: SharedBudget
    reservations: readonly {
      id: string
      childId: string
      requests: number
      tokens: number
      costUsd: number
      settled: boolean
    }[]
  }
  const ledger = new BudgetLedger(data.budget)
  for (const r of data.reservations) {
    if (r.settled) {
      const res = ledger.reserve({
        childId: r.childId,
        requests: r.requests,
        tokens: r.tokens,
        costUsd: r.costUsd,
      })
      ledger.settle(res.id, { requests: r.requests, tokens: r.tokens, costUsd: r.costUsd })
    } else {
      ledger.reserve({
        childId: r.childId,
        requests: r.requests,
        tokens: r.tokens,
        costUsd: r.costUsd,
      })
    }
  }
  return ledger
}

function saveBudget(ctx: Phase4CliContext, runId: string, ledger: BudgetLedger): void {
  // Persist by re-deriving from a snapshot file we maintain alongside: simplest correct
  // approach is to store the reservations we created via the CLI in budget-state.json.
  const file = path.join(phase4Dir(ctx.dataDir, runId), "budget.json")
  const existing = existsSync(file)
    ? (readJsonFile(file) as { reservations: unknown[] })
    : { reservations: [] }
  void existing
  writeJsonFile(file, {
    budget: ledger.budget,
    usage: ledger.usage(),
    reservations: readBudgetState(ctx, runId),
  })
}

function readBudgetState(ctx: Phase4CliContext, runId: string): readonly unknown[] {
  const file = path.join(phase4Dir(ctx.dataDir, runId), "budget-state.json")
  return existsSync(file) ? (readJsonFile(file) as readonly unknown[]) : []
}

function writeBudgetState(ctx: Phase4CliContext, runId: string, state: readonly unknown[]): void {
  writeJsonFile(path.join(phase4Dir(ctx.dataDir, runId), "budget-state.json"), state)
}

async function handleTeamBudget(
  args: readonly string[],
  ctx: Phase4CliContext,
  io: Phase4CliIO,
): Promise<number> {
  const runId = readFlag(args, "--run")
  if (!runId) {
    io.writeError("usage: bashwink team budget --run <id> reserve|settle|release|show ...\n")
    return 2
  }
  const sub = args.find((a) => ["reserve", "settle", "release", "show"].includes(a))
  const state = [...readBudgetState(ctx, runId)] as {
    id: string
    childId: string
    requests: number
    tokens: number
    costUsd: number
    settled: boolean
  }[]
  const ledger = new BudgetLedger(DEFAULT_BUDGET)
  // Replay state in order so ids match persisted reservations.
  for (const r of state) {
    if (r.settled) {
      const res = ledger.reserve({
        childId: r.childId,
        requests: r.requests,
        tokens: r.tokens,
        costUsd: r.costUsd,
      })
      ledger.settle(res.id, { requests: r.requests, tokens: r.tokens, costUsd: r.costUsd })
    } else {
      ledger.reserve({
        childId: r.childId,
        requests: r.requests,
        tokens: r.tokens,
        costUsd: r.costUsd,
      })
    }
  }
  const num = (flag: string): number => {
    const v = readFlag(args, flag)
    const n = v === undefined ? NaN : Number(v)
    if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be a non-negative number`)
    return n
  }
  try {
    if (sub === "reserve") {
      const childId = readFlag(args, "--child")
      if (!childId) {
        io.writeError(
          "usage: bashwink team budget --run <id> reserve --child <id> --requests <n> --tokens <n> [--cost <usd>]\n",
        )
        return 2
      }
      const costRaw = readFlag(args, "--cost")
      const reservation = ledger.reserve({
        childId,
        requests: num("--requests"),
        tokens: num("--tokens"),
        ...(costRaw !== undefined ? { costUsd: Number(costRaw) } : {}),
      })
      state.push({
        id: reservation.id,
        childId,
        requests: reservation.requests,
        tokens: reservation.tokens,
        costUsd: reservation.costUsd,
        settled: false,
      })
      writeBudgetState(ctx, runId, state)
      saveBudget(ctx, runId, ledger)
      io.write(`reserved ${reservation.id} for ${childId}\n`)
      return 0
    }
    if (sub === "settle") {
      const id = readFlag(args, "--reservation")
      const entry = state.find((r) => r.id === id)
      if (!id || entry === undefined) {
        io.writeError(`unknown reservation '${id ?? ""}'\n`)
        return 1
      }
      const costRaw = readFlag(args, "--cost")
      ledger.settle(id, {
        requests: num("--requests"),
        tokens: num("--tokens"),
        ...(costRaw !== undefined ? { costUsd: Number(costRaw) } : {}),
      })
      entry.settled = true
      entry.requests = num("--requests")
      entry.tokens = num("--tokens")
      if (costRaw !== undefined) entry.costUsd = Number(costRaw)
      writeBudgetState(ctx, runId, state)
      saveBudget(ctx, runId, ledger)
      io.write(`settled ${id}\n`)
      return 0
    }
    if (sub === "release") {
      const id = readFlag(args, "--reservation")
      const idx = state.findIndex((r) => r.id === id)
      if (!id || idx === -1) {
        io.writeError(`unknown reservation '${id ?? ""}'\n`)
        return 1
      }
      ledger.release(id)
      state.splice(idx, 1)
      writeBudgetState(ctx, runId, state)
      saveBudget(ctx, runId, ledger)
      io.write(`released ${id}\n`)
      return 0
    }
    if (sub === "show") {
      io.write(`${JSON.stringify({ usage: ledger.usage(), reservations: state }, null, 2)}\n`)
      return 0
    }
  } catch (error) {
    io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  io.writeError("usage: bashwink team budget --run <id> reserve|settle|release|show ...\n")
  return 2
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
        "usage: bashwink handoff write --run <id> --phase <p> --goal <g> --contract <state> [--out <file>] [--evidence-head <digest>] [--done <item>]... [--pending <item>]... [--next <item>]... [--risk <item>]...\n",
      )
      return 2
    }
    try {
      const baton: HandoffBaton = createHandoff({
        runId,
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
        readFlag(args, "--out") ??
        path.join(ctx.dataDir, "phase4", runId.replace(/[^A-Za-z0-9_-]/g, "_"), "handoff.json")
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
          ? path.join(ctx.dataDir, "phase4", runId.replace(/[^A-Za-z0-9_-]/g, "_"), "handoff.json")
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
  io.writeError("usage: bashwink handoff write|show ...\n")
  return 2
}

// ---------------------------------------------------------------------------
// skills audit / review (BW-072, BW-102)
// ---------------------------------------------------------------------------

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
      const review = reviewGeneratedProgram({ programId: run.programId, programText, run })
      io.write(`${JSON.stringify(review, null, 2)}\n`)
      return review.candidate ? 0 : 1
    } catch (error) {
      io.writeError(`${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  io.writeError("usage: bashwink skills audit|review ...\n")
  return 2
}

// ---------------------------------------------------------------------------
// debug ledger (BW-079)
// ---------------------------------------------------------------------------

function ledgerFile(ctx: Phase4CliContext): string {
  return path.join(ctx.dataDir, "phase4", "debug-ledger.json")
}

function loadLedger(ctx: Phase4CliContext): HypothesisLedger {
  const ledger = new HypothesisLedger()
  const file = ledgerFile(ctx)
  if (!existsSync(file)) return ledger
  const data = readJsonFile(file) as {
    hypotheses: readonly {
      id: string
      claim: string
      distinguishingTest: string | null
      status: string
      evidencePointers: readonly string[]
    }[]
  }
  for (const h of data.hypotheses) {
    ledger.add({
      id: h.id,
      claim: h.claim,
      ...(h.distinguishingTest !== null ? { distinguishingTest: h.distinguishingTest } : {}),
    })
    for (const pointer of h.evidencePointers) {
      if (!pointer.startsWith("refuted:")) ledger.attachEvidence(h.id, pointer)
    }
    if (h.status === "confirmed") ledger.confirm(h.id)
    else if (h.status === "refuted") {
      const reason =
        h.evidencePointers.find((p) => p.startsWith("refuted:"))?.slice("refuted: ".length) ??
        "refuted"
      ledger.refute(h.id, reason)
    }
  }
  return ledger
}

function saveLedger(ctx: Phase4CliContext, ledger: HypothesisLedger): void {
  writeJsonFile(ledgerFile(ctx), { hypotheses: ledger.all() })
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
  const sub = args[1]
  const ledger = loadLedger(ctx)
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
      ledger.add({ id, claim, ...(test !== undefined ? { distinguishingTest: test } : {}) })
      saveLedger(ctx, ledger)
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
      ledger.attachEvidence(id, pointer)
      saveLedger(ctx, ledger)
      io.write(`evidence attached to ${id}\n`)
      return 0
    }
    if (sub === "confirm") {
      const id = readFlag(args, "--id")
      if (!id) {
        io.writeError("usage: bashwink debug ledger confirm --id <id>\n")
        return 2
      }
      ledger.confirm(id)
      saveLedger(ctx, ledger)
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
      ledger.refute(id, reason)
      saveLedger(ctx, ledger)
      io.write(`hypothesis ${id} refuted\n`)
      return 0
    }
    if (sub === "root-cause") {
      const declared = ledger.declareRootCause()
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
  const [first, second] = argv
  if (first === "team") {
    if (second === "validate") return handleTeamValidate(argv.slice(2), ctx, io)
    if (second === "run") return handleTeamRun(argv.slice(2), ctx, io)
    if (second === "integrate") return handleTeamIntegrate(argv.slice(2), ctx, io)
    if (second === "worktree") return handleTeamWorktree(argv.slice(2), ctx, io)
    if (second === "board") return handleTeamBoard(argv.slice(2), ctx, io)
    if (second === "console") return handleTeamConsole(argv.slice(2), ctx, io)
    if (second === "budget") return handleTeamBudget(argv.slice(2), ctx, io)
    io.writeError("usage: bashwink team validate|run|integrate|worktree|board|console|budget ...\n")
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
