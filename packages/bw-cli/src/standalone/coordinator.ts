/**
 * Phase 4 multi-agent coordinator (BW-033..BW-038, BW-073, BW-099, BW-100):
 *
 *  - BW-033 child-task envelope: goal, path scopes, test checks, model, budget, steps,
 *    cancellation and deliverable schema. Invalid privilege escalation and exhausted budget
 *    requests are rejected BEFORE spawn.
 *  - BW-034 worktree per writer: each edit child gets a distinct Git worktree + branch
 *    (`bashwink/child/<id>`); two writers can never share one writable checkout.
 *  - BW-035 coordinator scheduler: task DAG with dependency ordering, maximum two writers
 *    running at once, timeout/step/cost enforcement, stop and failure propagation.
 *  - BW-036 child artifact contract: changed paths, patch/commit id, test exit code and known
 *    risks are required; a "done" claim without evidence fails the gate.
 *  - BW-037 integration coordinator: conflicting worktrees never overwrite each other; the
 *    integrated tree is re-tested before any merge is proposed, and merge needs approval.
 *  - BW-073 capability subset: a child envelope's tools/paths/budgets must be a subset of the
 *    parent grant; anything wider is rejected before spawn.
 *  - BW-099 delegation decisions: independent work gets distinct scoped grants and prompts;
 *    overlapping write scopes serialize; recursive delegation is rejected.
 *  - BW-100 message board: ordered, bounded, run-scoped posts with authenticated senders.
 *
 * This module is deliberately executor-agnostic: the scheduler drives an injected
 * `ChildExecutor` (the task loop in production, deterministic fixtures in tests) so ordering,
 * caps and gates are provable without a provider.
 */

import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs"
import path from "node:path"
import type { RunLedger } from "./run-ledger.ts"
import type { TeamConsole } from "./phase4-audit.ts"

export const MAX_WRITERS = 2
export const MAX_CHILD_STEPS = 200
export const MAX_CHILDREN_PER_RUN = 16
export const MAX_BOARD_POSTS = 256
export const MAX_POST_BYTES = 8192

export type ChildMode = "read" | "write"

export interface BudgetEnvelope {
  readonly maxRequests: number
  readonly maxTokens: number
  readonly maxSteps: number
  readonly maxCostUsd?: number
  readonly timeoutMs: number
}

/** Parent authority a child envelope must be a subset of (BW-073). */
export interface ParentGrant {
  readonly tools: readonly string[]
  readonly writablePaths: readonly string[]
  readonly readablePaths: readonly string[]
  readonly network: boolean
  readonly credentials: readonly string[]
  readonly budget: BudgetEnvelope
  readonly model: string
}

export interface ChildEnvelope {
  readonly id: string
  readonly goal: string
  readonly mode: ChildMode
  readonly readablePaths: readonly string[]
  readonly writablePaths: readonly string[]
  readonly testChecks: readonly string[]
  readonly model: string
  readonly budget: BudgetEnvelope
  readonly tools: readonly string[]
  readonly network: boolean
  readonly credentials: readonly string[]
  readonly dependsOn?: readonly string[]
  readonly cancellable: boolean
  /** Delegation depth; roots are 0. Recursive delegation (a child delegating) is rejected. */
  readonly depth: number
}

/**
 * R4-010: one declared check's independently observed outcome, recorded at
 * the moment it ran. A bare aggregate exit code never satisfies the gate:
 * every declared check must appear here with its own exit code.
 */
export interface DeclaredCheckRecord {
  readonly check: string
  readonly exitCode: number | null
}

export interface ChildArtifact {
  readonly childId: string
  readonly changedPaths: readonly string[]
  readonly patchId: string | null
  readonly commitId: string | null
  readonly testExitCode: number | null
  /**
   * R4-010: exact per-check exit codes. Required (non-empty) whenever the
   * envelope declares checks; the gate compares them against the envelope.
   */
  readonly checkRecords?: readonly DeclaredCheckRecord[]
  /**
   * R4-010/R4-011: digest of the observed worktree tree (HEAD + dirty
   * state) at artifact time. Integration re-derives it and refuses any
   * same-path content drift the path list alone cannot see.
   */
  readonly observedTreeDigest?: string
  readonly knownRisks: readonly string[]
  /** The child's own claim; never trusted without the rest of the artifact. */
  readonly claim: "done" | "partial" | "failed"
  readonly requestsUsed: number
  readonly tokensUsed: number
  readonly stepsUsed: number
  /**
   * R4-005: measured USD cost actually spent. Absent means "unpriced" — the
   * ledger refuses to book it as free under a hard cost cap; explicit 0 is a
   * measurement (e.g. a local model), distinct from unknown.
   */
  readonly costUsd?: number
}

export type ChildStatus =
  "pending" | "running" | "succeeded" | "failed" | "rejected" | "cancelled" | "blocked"

export interface ChildResult {
  readonly envelope: ChildEnvelope
  readonly status: ChildStatus
  readonly worktree?: string
  readonly branch?: string
  readonly artifact?: ChildArtifact
  readonly reasons: readonly string[]
  /**
   * R4-010: the repository base the run pinned BEFORE allocation, recorded
   * on the result. Integration binds to this recorded base -- never to a
   * caller-supplied `--base` recomputed from a moved HEAD.
   */
  readonly baseCommit?: string
  /** R4-011: canonical repo dir the run executed against. */
  readonly repoDir?: string
}

export type ChildExecutor = (input: {
  readonly envelope: ChildEnvelope
  readonly worktree: string | null
  readonly branch: string | null
  readonly signal: AbortSignal
  /**
   * BW-097: durable reservation call id for this child, reserved BEFORE the
   * executor ran. Executors that spend budget settle it via the ledger;
   * callers that inject a ledger always receive one. Null when no ledger is
   * wired (legacy fixture mode).
   */
  readonly reservationCallId: string | null
  /**
   * R4-015: the validated isolated delegation brief for this child.
   * Production executors MUST deliver this prompt (and no sibling brief) to
   * the worker context. `null` only when the scheduler was invoked without
   * delegation planning (direct scheduleChildren callers such as team run,
   * which build their own per-child context from the envelope).
   */
  readonly brief: string | null
  /**
   * BW-100: the run's message board (when wired). Executors read mentions via
   * `wakeupsFor` and post questions; the scheduler aborts a waiting child's
   * signal once a post mentions it, replacing idle polling with a wakeup.
   */
  readonly board: MessageBoard | null
}) => Promise<ChildArtifact>

const idRe = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const modelRe = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

function escapesScope(base: string, rel: string): boolean {
  const normalized = path.posix.normalize(rel.replace(/\\/g, "/"))
  if (normalized.startsWith("../") || normalized === ".." || path.posix.isAbsolute(normalized))
    return true
  void base
  return false
}

function withinAny(scopes: readonly string[], rel: string): boolean {
  const target = path.posix.normalize(rel.replace(/\\/g, "/"))
  return scopes.some((scope) => {
    const s = path.posix.normalize(scope.replace(/\\/g, "/"))
    // "." (and "") denote the whole workspace: any in-scope relative path is within it.
    if (s === "." || s === "") return !target.startsWith("../") && target !== ".."
    return target === s || target.startsWith(s.endsWith("/") ? s : `${s}/`)
  })
}

/**
 * Validate a child envelope against its parent grant (BW-033 + BW-073 + BW-099).
 * Returns actionable refusal reasons; empty means spawnable. Every check runs BEFORE spawn.
 */
export function validateChildEnvelope(
  envelope: ChildEnvelope,
  parent: ParentGrant,
  siblings: readonly ChildEnvelope[] = [],
): string[] {
  const problems: string[] = []
  if (!idRe.test(envelope.id)) problems.push(`child id '${envelope.id}' is not a valid identifier`)
  if (siblings.some((s) => s.id === envelope.id && s !== envelope))
    problems.push(`duplicate child id '${envelope.id}' (ids must be unique per run)`)
  if (envelope.goal.trim().length === 0) problems.push("child goal must be non-empty")
  if (!modelRe.test(envelope.model)) problems.push(`child model '${envelope.model}' is malformed`)
  // R4-001: model authority is EXACT — a child runs the parent's model or a
  // model the parent grant explicitly names per-tool. "Parent has any tool"
  // never authorized a different model.
  if (envelope.model !== parent.model)
    problems.push(
      `child model '${envelope.model}' differs from parent model '${parent.model}' (exact model authority required)`,
    )
  if (!Number.isSafeInteger(envelope.depth) || envelope.depth !== 0)
    problems.push(
      `recursive delegation is rejected: only the root coordinator may spawn children (depth must be exactly 0, got ${String(envelope.depth)})`,
    )
  if (envelope.mode !== "write" && envelope.mode !== "read")
    problems.push(`child mode '${String(envelope.mode)}' must be 'write' or 'read'`)
  if (envelope.mode === "write" && envelope.writablePaths.length === 0)
    problems.push("write child must declare at least one writable path")
  if (envelope.mode === "read" && envelope.writablePaths.length > 0)
    problems.push("read-only child must not declare writable paths")

  for (const rel of [...envelope.readablePaths, ...envelope.writablePaths]) {
    // R4-001 (round 5): empty/blank scope strings refuse -- "" would
    // otherwise normalize to "." (whole workspace) downstream.
    if (rel.trim().length === 0)
      problems.push("empty path scope string (refusing implicit whole-workspace scope)")
    else if (escapesScope("", rel)) problems.push(`path '${rel}' escapes the workspace scope`)
  }
  for (const rel of envelope.writablePaths) {
    if (!withinAny(parent.writablePaths, rel))
      problems.push(`writable path '${rel}' is outside the parent grant (privilege escalation)`)
  }
  for (const rel of envelope.readablePaths) {
    if (!withinAny(parent.readablePaths, rel))
      problems.push(`readable path '${rel}' is outside the parent grant (privilege escalation)`)
  }
  for (const tool of envelope.tools) {
    if (!parent.tools.includes(tool))
      problems.push(`tool '${tool}' is not in the parent grant (privilege escalation)`)
  }
  if (envelope.network && !parent.network)
    problems.push("child requests network access the parent does not hold (privilege escalation)")
  for (const cred of envelope.credentials) {
    if (!parent.credentials.includes(cred))
      problems.push(`credential '${cred}' is not in the parent grant (privilege escalation)`)
  }

  const b = envelope.budget
  const pb = parent.budget
  // R4-001: finite budget fields — NaN/Infinity refuse. Request/token/step/
  // timeout budgets must be positive; a cost budget may be an explicit 0
  // (R4-005: priced-zero for local models is a measurement, distinct from
  // an absent/unpriced budget).
  const positiveFields: readonly (readonly [string, number])[] = [
    ["maxRequests", b.maxRequests],
    ["maxTokens", b.maxTokens],
    ["maxSteps", b.maxSteps],
    ["timeoutMs", b.timeoutMs],
  ]
  for (const [name, value] of positiveFields) {
    if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value))
      problems.push(`child budget ${name} must be finite and positive (got ${String(value)})`)
  }
  if (b.maxCostUsd !== undefined && (!Number.isFinite(b.maxCostUsd) || b.maxCostUsd < 0))
    problems.push("child cost budget must be finite and non-negative")
  if (b.maxRequests > pb.maxRequests) problems.push("child request budget exceeds the parent grant")
  if (b.maxTokens > pb.maxTokens) problems.push("child token budget exceeds the parent grant")
  if (b.maxSteps > pb.maxSteps || b.maxSteps > MAX_CHILD_STEPS)
    problems.push("child step budget exceeds the parent grant or the coordinator ceiling")
  if (b.timeoutMs > pb.timeoutMs) problems.push("child timeout exceeds the parent grant")
  if (b.maxCostUsd !== undefined && (pb.maxCostUsd === undefined || b.maxCostUsd > pb.maxCostUsd))
    problems.push("child cost budget exceeds the parent grant")
  if (envelope.testChecks.length === 0) problems.push("child must declare at least one test check")
  for (const check of envelope.testChecks)
    if (check.trim().length === 0) problems.push("empty test check string")

  // BW-099: overlapping write scopes between siblings serialize — the scheduler enforces it,
  // but a widened duplicate grant is still visible here as a warning-shaped problem only when
  // the caller asks for parallel execution. Overlap itself is handled by the scheduler.
  void siblings
  return problems
}

/** BW-099: two write children conflict when their writable scopes overlap. */
export function writeScopesOverlap(a: ChildEnvelope, b: ChildEnvelope): boolean {
  if (a.mode !== "write" || b.mode !== "write") return false
  return a.writablePaths.some((pa) =>
    b.writablePaths.some((pb) => withinAny([pa], pb) || withinAny([pb], pa)),
  )
}

function git(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 })
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
}

/**
 * BW-034: allocate a distinct worktree + branch per write child.
 * Refuses when the branch or worktree path already exists — two writers never share a checkout.
 */
export interface WorktreeAllocation {
  readonly childId: string
  readonly worktree: string
  readonly branch: string
  readonly repoDir: string
  readonly baseCommit: string | null
  readonly allocatedAt: string
}

export function allocateWorktree(input: {
  readonly repoDir: string
  readonly childId: string
  readonly baseCommit?: string
}): { readonly worktree: string; readonly branch: string } {
  if (!idRe.test(input.childId)) throw new Error(`invalid child id '${input.childId}'`)
  const branch = `bashwink/child/${input.childId}`
  const worktree = path.join(input.repoDir, ".bashwink-worktrees", input.childId)
  if (existsSync(worktree))
    throw new Error(`worktree already exists for child '${input.childId}': ${worktree}`)
  const existing = git(["branch", "--list", branch], input.repoDir)
  if (existing.stdout.trim().length > 0)
    throw new Error(`branch already exists for child '${input.childId}': ${branch}`)
  mkdirSync(path.dirname(worktree), { recursive: true, mode: 0o700 })
  const args = ["worktree", "add", "-b", branch, worktree]
  if (input.baseCommit !== undefined) args.push(input.baseCommit)
  const added = git(args, input.repoDir)
  if (added.status !== 0)
    throw new Error(
      `worktree allocation failed for '${input.childId}': ${(added.stderr || added.stdout).trim()}`,
    )
  const record: WorktreeAllocation = {
    childId: input.childId,
    worktree,
    branch,
    repoDir: path.resolve(input.repoDir),
    baseCommit: input.baseCommit ?? null,
    allocatedAt: new Date().toISOString(),
  }
  // R4-012 (round 3): the allocation record is DURABLE and REQUIRED --
  // if it cannot persist, allocation fails (and the just-created
  // worktree/branch are rolled back) rather than leaving an unverifiable
  // checkout that release() would later have to trust by name alone.
  const recordFile = path.join(path.dirname(worktree), `.allocation-${input.childId}.json`)
  try {
    writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  } catch (error) {
    git(["worktree", "remove", "--force", worktree], input.repoDir)
    git(["branch", "-D", branch], input.repoDir)
    throw new Error(
      `worktree allocation record could not persist for '${input.childId}' (rolled back): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { worktree, branch }
}

/** Remove a child worktree and branch after integration or failure (idempotent). */
/**
 * R4-012: release is ownership-checked. The worktree must be a coordinator
 * allocation (`.bashwink-worktrees/<childId>` under this repo) and the
 * branch must be the derived `bashwink/child/<id>` — an arbitrary path or
 * branch name is refused, never force-deleted. Unmerged commits on the
 * branch are preserved unless `--force` is explicit; a missing worktree
 * does NOT fall through to branch deletion.
 */
export function releaseWorktree(input: {
  readonly repoDir: string
  readonly worktree: string
  readonly branch?: string
  readonly force?: boolean
}): void {
  const repo = realpathSync(input.repoDir)
  const wtRaw = path.resolve(input.worktree)
  // A missing worktree path still resolves through the repo's realpath prefix
  // (the /var vs /private/var alias must not flip the ownership answer).
  const wtAliasFixed = existsSync(wtRaw)
    ? realpathSync(wtRaw)
    : wtRaw.startsWith("/var/")
      ? `/private${wtRaw}`
      : wtRaw
  const wt = wtAliasFixed
  const rel = path.relative(path.join(repo, ".bashwink-worktrees"), wt)
  const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(rel)
  if (!match)
    throw new Error(
      `refusing to release '${wt}': not a coordinator-owned child worktree under ${path.join(repo, ".bashwink-worktrees")}`,
    )
  const childId = match[1]!
  // R4-012: two coordinator layouts live under .bashwink-worktrees/:
  // per-child (`<childId>` → branch `bashwink/child/<childId>`) and the
  // integration worktree (`integration` → branch `bashwink/integration`).
  const expectedBranch =
    childId === "integration" ? "bashwink/integration" : `bashwink/child/${childId}`
  if (input.branch !== undefined && input.branch !== expectedBranch)
    throw new Error(
      `refusing to release branch '${input.branch}': does not match the worktree's coordinator branch '${expectedBranch}'`,
    )
  // R4-012: unmerged-work check BEFORE removing anything — a refused
  // release preserves both the worktree and its branch.
  const branch = expectedBranch
  const merged = git(["branch", "--merged"], input.repoDir)
  const isMerged =
    merged.status === 0 &&
    merged.stdout
      .split("\n")
      .map((l) => l.replace(/^[*+ ]+/, "").trim())
      .includes(branch)
  const branchExists = git(["branch", "--list", branch], input.repoDir).stdout.trim().length > 0
  if (branchExists && !isMerged && input.force !== true)
    throw new Error(
      `branch '${branch}' has unmerged work and --force was not given; preserved (nothing released)`,
    )
  // R4-012 (round 3): release requires the durable allocation record --
  // repo, worktree path, branch and base must match this release. A
  // hand-created clean worktree with matching names but no record (or a
  // mismatched record) is preserved, never removed.
  const recordFile = path.join(path.dirname(wt), `.allocation-${childId}.json`)
  let allocationRecord: WorktreeAllocation | null = null
  try {
    allocationRecord = JSON.parse(readFileSync(recordFile, "utf8")) as WorktreeAllocation
  } catch {
    allocationRecord = null
  }
  if (allocationRecord === null) {
    // Idempotent re-release: a fully released allocation (worktree,
    // branch and record all gone) is a successful no-op. Anything ELSE
    // without a record is an unrecorded checkout and is preserved.
    const anyBranch = git(["branch", "--list", branch], input.repoDir).stdout.trim().length > 0
    if (!existsSync(wt) && !anyBranch) return
    throw new Error(
      `refusing to release '${wt}': no durable allocation record at '${recordFile}' (unrecorded checkouts are preserved)`,
    )
  }
  // Compare canonical spellings: allocation recorded the path as given
  // (possibly the /var alias); release canonicalizes through the repo.
  const canonPath = (q: string): string => {
    try {
      return realpathSync(q)
    } catch {
      let cur = path.resolve(q)
      const parts: string[] = []
      for (;;) {
        try {
          return path.join(realpathSync(path.dirname(cur)), path.basename(cur), ...parts)
        } catch {
          const parent = path.dirname(cur)
          if (parent === cur) return path.resolve(q)
          parts.unshift(path.basename(cur))
          cur = parent
        }
      }
    }
  }
  if (
    allocationRecord.childId !== childId ||
    allocationRecord.branch !== branch ||
    canonPath(allocationRecord.worktree) !== canonPath(wt) ||
    canonPath(allocationRecord.repoDir) !== canonPath(repo)
  )
    throw new Error(
      `refusing to release '${wt}': allocation record mismatch (record child='${allocationRecord.childId}', branch='${allocationRecord.branch}'; not this allocation)`,
    )
  const worktreeExists = existsSync(wt)
  // R4-012: a MISSING worktree with its branch still present is a recovery
  // case, not a cleanup case. Never delete the branch out from under a
  // worktree someone removed by hand — preserve both for recovery unless
  // the caller explicitly forces (attributable destructive cleanup).
  if (!worktreeExists && branchExists) {
    if (input.force !== true)
      throw new Error(
        `refusing to delete branch '${branch}': its worktree '${wt}' is missing (preserved for recovery; pass force:true only for attributable destructive cleanup)`,
      )
    // force with missing worktree: prune stale worktree metadata, then
    // delete the branch (the only path that reaches here is explicit).
    git(["worktree", "prune"], input.repoDir)
  }
  if (worktreeExists) {
    // R4-012: verify the ACTUAL branch git has registered at this worktree
    // matches the expected coordinator branch. A replacement checkout under
    // the expected directory (another branch, or none) is NOT ours to remove.
    const registered = git(["rev-parse", "--abbrev-ref", "HEAD"], wt)
    const actualBranch = registered.status === 0 ? registered.stdout.trim() : ""
    if (actualBranch !== branch)
      throw new Error(
        `refusing to release '${wt}': git registers branch '${actualBranch || "(detached)"}' there, not coordinator branch '${branch}' (replacement checkout preserved)`,
      )
    const removed = git(
      ["worktree", "remove", ...(input.force ? ["--force"] : []), wt],
      input.repoDir,
    )
    if (removed.status !== 0)
      throw new Error(
        `worktree release failed for ${wt}: ${(removed.stderr || removed.stdout).trim()}`,
      )
  }
  if (branchExists) {
    // R4-012: non-forced deletion by default. -d refuses unmerged work at
    // the git level too; -D only under explicit attributable force (above).
    const deleted = git(["branch", input.force ? "-D" : "-d", branch], input.repoDir)
    if (deleted.status !== 0)
      throw new Error(
        `branch cleanup failed for '${branch}': ${(deleted.stderr || deleted.stdout).trim()}`,
      )
  }
  // Allocation fully released: the record is spent (a second release
  // refuses on the missing record, never double-deletes).
  try {
    rmSync(recordFile, { force: true })
  } catch {
    /* record removal is bookkeeping; the worktree/branch are gone */
  }
}

/**
 * BW-036: the artifact gate. A child's "done" claim is accepted only with a changed-path
 * listing inside its writable scope, test evidence, and budget accounting within the envelope.
 */
export function validateChildArtifact(envelope: ChildEnvelope, artifact: ChildArtifact): string[] {
  const problems: string[] = []
  if (artifact.childId !== envelope.id)
    problems.push("artifact child id does not match the envelope")
  if (artifact.claim === "done") {
    if (artifact.testExitCode === null)
      problems.push("a 'done' claim requires a recorded test exit code")
    else if (artifact.testExitCode !== 0)
      problems.push(`a 'done' claim with failing tests (exit ${artifact.testExitCode}) is rejected`)
    // R4-010: every declared check must carry its own recorded exit code.
    // A missing record (or a bare aggregate exit) never satisfies the gate.
    const records = artifact.checkRecords ?? []
    // R4-010 (round 5): exactly ONE record per declared check -- duplicates
    // or contradictory records sharing one success refuse.
    {
      const counts = new Map<string, number>()
      for (const r of records) counts.set(r.check, (counts.get(r.check) ?? 0) + 1)
      for (const [check, n] of counts)
        if (n > 1)
          problems.push(
            `declared check '${check}' has ${n} records (exactly one record per check required)`,
          )
      for (const r of records)
        if (!envelope.testChecks.includes(r.check))
          problems.push(`recorded check '${r.check}' was not declared`)
    }
    for (const check of envelope.testChecks) {
      const rec = records.find((r) => r.check === check)
      if (rec === undefined)
        problems.push(
          `declared check '${check}' has no recorded exit code (required for a 'done' claim)`,
        )
      else if (rec.exitCode !== 0)
        problems.push(
          `declared check '${check}' recorded exit ${String(rec.exitCode)} (required for a 'done' claim)`,
        )
    }
    if (records.length === 0 && envelope.testChecks.length > 0)
      problems.push(
        "a 'done' claim requires per-check exit records (aggregate exit alone never suffices)",
      )
    if (envelope.mode === "write") {
      // R4-010: a writer's done claim needs BOTH observed changes and an
      // exact patch/commit identity. Paths alone (a driftable claim) or a
      // self-minted patch id alone (an empty writer minting its own id)
      // never suffice.
      if (artifact.changedPaths.length === 0)
        problems.push("a write child's 'done' claim requires independently observed changed paths")
      if (artifact.patchId === null && artifact.commitId === null)
        problems.push("a write child's 'done' claim requires a patch or commit identity")
    }
  }
  for (const rel of artifact.changedPaths) {
    if (envelope.mode !== "write") problems.push(`read-only child reported a change to '${rel}'`)
    else if (!withinAny(envelope.writablePaths, rel))
      problems.push(`changed path '${rel}' is outside the child's writable scope`)
  }
  if (artifact.requestsUsed > envelope.budget.maxRequests)
    problems.push("child exceeded its request budget")
  if (artifact.tokensUsed > envelope.budget.maxTokens)
    problems.push("child exceeded its token budget")
  if (artifact.stepsUsed > envelope.budget.maxSteps) problems.push("child exceeded its step budget")
  // R4-005: a priced envelope requires a measured cost in the artifact —
  // absent cost is unpriced work, never a free pass.
  if (envelope.budget.maxCostUsd !== undefined && artifact.costUsd === undefined)
    problems.push("child reported no measured cost under a priced envelope (unpriced work refused)")
  if (
    artifact.costUsd !== undefined &&
    envelope.budget.maxCostUsd !== undefined &&
    artifact.costUsd > envelope.budget.maxCostUsd
  )
    problems.push("child exceeded its cost budget")
  return problems
}

export interface ScheduleOptions {
  readonly repoDir?: string
  readonly maxWriters?: number
  readonly executor: ChildExecutor
  /**
   * R4-022 (round 5): preparation hook run AFTER allocation but BEFORE the
   * dispatch claim. Production wires executor-grant validation, config
   * checks, source loading and backend preparation here -- failures are
   * positively zero-launch, so the hold releases and nothing is booked.
   * The claim (and with it, chargeable dispatch) happens only after
   * preparation succeeds.
   */
  readonly prepare?: (input: {
    readonly envelope: ChildEnvelope
    readonly worktree: string | null
    readonly branch: string | null
  }) => Promise<void> | void
  readonly baseCommit?: string
  /**
   * BW-097: durable shared budget. When present, the scheduler reserves each
   * child's full envelope budget (requests + tokens, side-effect-free upper
   * bound) BEFORE launch and settles from the artifact afterwards. A refused
   * reservation rejects the child without running it. When absent, scheduling
   * behaves exactly as before (fixture mode).
   */
  readonly ledger?: RunLedger
  /**
   * BW-100: persisted message board passed to executors so a child can read
   * mentions and post questions; the scheduler's wakeup loop aborts a waiting
   * child once its mention arrives. Optional.
   */
  readonly board?: MessageBoard
  /**
   * R4-014: cross-process board refresh hook, called by the scheduler's
   * active-work watcher (and before every dispatch) so posts appended by
   * other CLI processes reach in-memory waiters. Production passes the
   * file-backed board's refresh; in-memory boards leave it unset.
   */
  readonly boardRefresh?: () => void
  /**
   * R4-015: per-child isolated briefs keyed by child id. When supplied, each
   * executor invocation receives ONLY its own brief via `input.brief`.
   */
  readonly briefs?: ReadonlyMap<string, string>
  /**
   * BW-101: live operator control. `shouldSchedule() === false` holds new
   * launches (pause); `cancelled` aborts in-flight children. Checked at the
   * launch gate and on every completion, so a pause issued mid-run takes
   * effect before the next child dispatches — no stale action replays.
   */
  readonly console?: TeamConsole
  /**
   * R4-005: shared step ceiling across ALL children in the run (measured
   * stepsUsed summed). A launch that would exceed it is refused before
   * dispatch; a settled child that pushes the total over fails the gate.
   */
  readonly maxTotalSteps?: number
  /**
   * R4-005: shared run deadline (epoch ms). In-flight children are aborted
   * when it passes; pending children settle as cancelled -- active
   * cancellation, never a silent overrun.
   */
  readonly deadlineMs?: number
}

/**
 * BW-035 scheduler: dependency-ordered DAG execution, at most `maxWriters` (default 2) write
 * children at once; overlapping write scopes serialize even below the cap; a failed or rejected
 * dependency blocks its dependents; cancellation is cooperative via AbortSignal.
 */
export async function scheduleChildren(
  envelopes: readonly ChildEnvelope[],
  parent: ParentGrant,
  options: ScheduleOptions,
): Promise<ChildResult[]> {
  if (envelopes.length > MAX_CHILDREN_PER_RUN)
    throw new Error(`too many children in one run (${envelopes.length} > ${MAX_CHILDREN_PER_RUN})`)
  // R4-010: pin the repository base BEFORE any allocation or execution.
  // If the caller did not supply one, resolve HEAD now and stamp it on
  // every result -- the base can never be recomputed after execution from
  // a HEAD that moved while children were running.
  let pinnedBase = options.baseCommit
  if (pinnedBase === undefined && options.repoDir !== undefined) {
    const head = git(["rev-parse", "HEAD"], options.repoDir)
    if (head.status !== 0 || head.stdout.trim() === "")
      throw new Error(
        `cannot pin repository base in ${options.repoDir}: ${(head.stderr || head.stdout).trim().slice(0, 200)}`,
      )
    pinnedBase = head.stdout.trim()
  }
  const byId = new Map(envelopes.map((e) => [e.id, e]))
  const results = new Map<string, ChildResult>()
  const alloc = new Map<string, { worktree: string; branch: string }>()

  for (const envelope of envelopes) {
    const problems = validateChildEnvelope(envelope, parent, envelopes)
    if (problems.length > 0) {
      results.set(envelope.id, { envelope, status: "rejected", reasons: problems })
    }
  }

  const running = new Set<string>()
  const inFlight = new Map<string, Promise<void>>()
  // R4-005: shared step accounting (settled children) + run deadline.
  let settledSteps = 0
  // R4-005 (round 3): CONCURRENT step reservation. Admission counts
  // settled + in-flight reserved ceilings, so two disjoint children
  // cannot each reserve the entire step ceiling and start together.
  // A child's reservation is its envelope maxSteps, released (converted
  // to its measured stepsUsed) at settlement.
  const inflightReservedSteps = () => {
    let total = 0
    for (const id of running) total += byId.get(id)?.budget.maxSteps ?? 0
    return total
  }
  const deadlineAt = options.deadlineMs !== undefined ? Date.now() + options.deadlineMs : undefined
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  if (deadlineAt !== undefined) {
    deadlineTimer = setTimeout(
      () => {
        for (const controller of inFlightControllers.values()) controller.abort()
      },
      Math.max(0, options.deadlineMs ?? 0),
    )
    deadlineTimer.unref?.()
  }
  // BW-101: per-child abort controllers so operator cancel reaches runners.
  const inFlightControllers = new Map<string, AbortController>()
  const runnable = () => {
    const ready: ChildEnvelope[] = []
    for (const envelope of envelopes) {
      if (results.has(envelope.id)) continue
      // A child already in flight is not runnable again. Without this a fast
      // (synchronous) executor can complete between scans and — if its result was
      // never recorded — relaunch in a tight loop instead of settling blocked.
      if (running.has(envelope.id)) continue
      const deps = envelope.dependsOn ?? []
      const depResults = deps.map((d) => results.get(d))
      if (depResults.some((r) => r === undefined)) continue
      if (depResults.some((r) => r!.status !== "succeeded")) {
        results.set(envelope.id, {
          envelope,
          status: "blocked",
          reasons: [
            `dependency did not succeed: ${deps.filter((d) => results.get(d)?.status !== "succeeded").join(", ")}`,
          ],
        })
        continue
      }
      ready.push(envelope)
    }
    return ready
  }

  const runningWriters = () => [...running].filter((id) => byId.get(id)?.mode === "write").length
  const scopeConflict = (candidate: ChildEnvelope) =>
    [...running].some((id) => {
      const other = byId.get(id)
      return other !== undefined && writeScopesOverlap(candidate, other)
    })

  const launch = (envelope: ChildEnvelope) => {
    // BW-097: reserve the child's full upper-bound budget BEFORE any work is
    // dispatched. A refusal rejects the child without running it; the ledger
    // is the single authority on what the shared budget can still admit.
    //
    // R4-005: an unpriced child (no maxCostUsd in its envelope) under a ledger
    // with a finite cost cap is REFUSED, never booked as free — unknown cost
    // is not zero cost. An explicitly zero-cost child (local model) prices 0.
    let reservationCallId: string | null = null
    if (options.ledger !== undefined) {
      const callId = `${options.ledger.runId}:${envelope.id}:reserve`
      const limits = options.ledger.snapshot().limits
      const unpricedUnderCap = envelope.budget.maxCostUsd === undefined && limits.maxCostUsd >= 0
      const reservation = unpricedUnderCap
        ? {
            ok: false as const,
            reason: `child '${envelope.id}' declares no cost budget but the shared ledger has a hard cost cap (${limits.maxCostUsd}) — unpriced work is refused, not free`,
          }
        : options.ledger.reserve({
            actorId: envelope.id,
            callId,
            // R4-003 (round 6): the action identity binds the COMPLETE
            // dispatch surface (incl. credentials, network, deps, brief).
            actionDigest: dispatchIdentityDigest(
              envelope,
              options.repoDir,
              pinnedBase,
              options.briefs?.get(envelope.id) ?? null,
            ),
            amount: {
              requests: envelope.budget.maxRequests,
              tokens: envelope.budget.maxTokens,
              costUsd: envelope.budget.maxCostUsd ?? 0,
            },
          })
      if (!reservation.ok) {
        // R4-003: a terminal-state replay means this child's effect already
        // dispatched in a prior attempt — reconcile by refusing to dispatch
        // again; the reservation's hold/settlement stands as recorded.
        results.set(envelope.id, {
          envelope,
          status: "rejected",
          reasons: [
            reservation.alreadyDispatched === true
              ? `already dispatched in a prior attempt (${reservation.reason ?? "terminal reservation"}) — reconcile, re-dispatch refused`
              : `shared budget reservation refused: ${reservation.reason ?? "unknown"}`,
          ],
        })
        return
      }
      reservationCallId = callId
      // R4-022 (round 3): the dispatch claim moves to immediately before
      // the executor runs (below, after allocation). Claiming here stamped
      // dispatchedAt before allocation, so a pre-dispatch allocation
      // failure could never release its hold -- it stayed uncertain
      // despite zero executor calls.
    }
    running.add(envelope.id)
    // R4-022: claim the in-flight slot BEFORE the async body runs. An IIFE
    // executes synchronously to its first await, so a synchronous throw
    // (e.g. missing repoDir, failed worktree allocation) ran the finally
    // `inFlight.delete` BEFORE the registration on the next line — the
    // already-settled promise was then stored forever, the drain loop
    // raced it forever, and `inFlight.size === 0` never became true.
    // A deferred slot guarantees cleanup-after-registration always holds.
    let settleSlot!: () => void
    const promise = new Promise<void>((resolve) => {
      settleSlot = resolve
    })
    inFlight.set(envelope.id, promise)
    void (async () => {
      let worktree: string | null = null
      let branch: string | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      let timeoutFired = false
      // R4-013 (round 6): the catch path classifies operator cancellation
      // using the same controller the executor observed.
      let controllerRef: AbortController | undefined
      try {
        if (envelope.mode === "write") {
          if (options.repoDir === undefined)
            throw new Error("write children require a repoDir for worktree allocation")
          const a = allocateWorktree({
            repoDir: options.repoDir,
            childId: envelope.id,
            ...(pinnedBase !== undefined ? { baseCommit: pinnedBase } : {}),
          })
          worktree = a.worktree
          branch = a.branch
          alloc.set(envelope.id, a)
        }
        const controller = new AbortController()
        controllerRef = controller
        inFlightControllers.set(envelope.id, controller)
        // R4-014: mentions NEVER abort active work. The scheduler used to
        // abort a child's signal on any mention, killing productive
        // children mid-command. Wakeups are now targeted waits
        // (MessageBoard.waitForMention) that executors opt into; the
        // child signal is reserved for timeout + operator cancel.
        const timed = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timeoutFired = true
            controller.abort()
            reject(new Error(`child '${envelope.id}' exceeded its timeout budget`))
          }, envelope.budget.timeoutMs)
        })
        // The loser of the race must never surface as an unhandled rejection, and its
        // timer must not pin the event loop for the child's whole budget after the
        // executor already finished.
        timed.catch(() => {})
        // R4-022 (round 5): preparation (grant/config/source/backend)
        // runs BEFORE the claim -- its failures are known zero-launch and
        // the catch path releases the hold with no step charge.
        if (options.prepare !== undefined) await options.prepare({ envelope, worktree, branch })
        // R4-003/R4-022: exclusive first-dispatch transition immediately
        // before the effect. Allocation failures above never reach here,
        // so their holds stay releasable; a crash after this claim leaves
        // a dispatched-unsettled hold a resumed coordinator reconciles.
        if (options.ledger !== undefined && reservationCallId !== null) {
          const claim = options.ledger.claimDispatch(
            reservationCallId,
            dispatchIdentityDigest(
              envelope,
              options.repoDir,
              pinnedBase,
              options.briefs?.get(envelope.id) ?? null,
            ),
          )
          if (!claim.ok)
            throw new Error(
              `first-dispatch claim refused: ${claim.reason ?? "unknown"} -- reconcile, re-dispatch refused`,
            )
        }
        // R4-013 (round 4): DRAIN, don't race. The timeout timer aborts
        // the controller (the executor receives the signal and retires
        // its workload); the scheduler awaits the executor's actual
        // settlement before releasing the slot or finalizing -- the old
        // Promise.race finalized while a detached executor kept running.
        const executorPromise = options.executor({
          envelope,
          worktree,
          branch,
          signal: controller.signal,
          reservationCallId,
          brief: options.briefs?.get(envelope.id) ?? null,
          board: options.board ?? null,
        })
        executorPromise.catch(() => {})
        let artifact: ChildArtifact
        try {
          if (timeoutFired) throw new Error(`child '${envelope.id}' exceeded its timeout budget`)
          // R4-013 (round 5): the drain grace arms on ACTUAL ABORT, not
          // only when already aborted at invocation. An abort during
          // the await starts a bounded window; an executor that never
          // settles after abort finalizes as uncertain instead of
          // hanging the scheduler forever. The late settlement is
          // detached with a catch, never an unhandled rejection.
          const raced = await Promise.race([
            executorPromise.then((a) => ({ kind: "settled" as const, artifact: a })),
            new Promise<{ kind: "grace" }>((resolve) => {
              const arm = (): void => {
                const g = setTimeout(() => resolve({ kind: "grace" }), 10_000)
                g.unref?.()
              }
              if (controller.signal.aborted) arm()
              else controller.signal.addEventListener("abort", arm, { once: true })
            }),
          ])
          if (raced.kind === "grace")
            throw new Error(
              `child '${envelope.id}' executor did not retire within the drain grace after abort (finalizing as uncertain)`,
            )
          artifact = raced.artifact
          if (timeoutFired) throw new Error(`child '${envelope.id}' exceeded its timeout budget`)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        void timed
        // BW-097: settle from the artifact's measured usage. Settlement is
        // idempotent in the ledger, so a retried settle cannot double-count.
        // R4-003: a refused settlement (e.g. overrun) is surfaced in the
        // result, never silently booked or dropped.
        const settlementProblems: string[] = []
        // R4-013: cancellation/timeout abort has terminal precedence over
        // settlement too -- an aborted child's effect outcome is uncertain,
        // never booked as a clean settle on its say-so.
        if (
          controller.signal.aborted &&
          options.ledger !== undefined &&
          reservationCallId !== null
        ) {
          const rec = options.ledger.reservations().find((r) => r.callId === reservationCallId)
          if (rec?.dispatchedAt !== undefined && rec.state === "pending")
            options.ledger.markUncertain(
              reservationCallId,
              "child aborted while running; effect outcome reconciled as uncertain (R4-013)",
            )
          settlementProblems.push("settlement withheld: child aborted (reservation uncertain)")
        } else if (options.ledger !== undefined && reservationCallId !== null) {
          // R4-005: absent cost is unpriced work, never a zero booking.
          // Under a hard cost cap it marks the reservation uncertain
          // (hold retained) instead of settling at a manufactured 0.
          // Explicit 0 (measured free) settles normally.
          const ledgerLimits = options.ledger.snapshot().limits
          if (artifact.costUsd === undefined && ledgerLimits.maxCostUsd >= 0) {
            const uncertain = options.ledger.markUncertain(
              reservationCallId,
              `child '${envelope.id}' reported no measured cost under a hard cost cap; settlement refused (unknown pricing is not free)`,
            )
            settlementProblems.push(
              uncertain.ok
                ? "settlement refused: unpriced work under a hard cost cap (reservation marked uncertain, hold retained)"
                : `settlement refused: ${uncertain.reason ?? "unknown"}`,
            )
          } else {
            const settled = options.ledger.settle(reservationCallId, {
              requests: artifact.requestsUsed,
              tokens: artifact.tokensUsed,
              costUsd: artifact.costUsd ?? 0,
            })
            if (!settled.ok)
              settlementProblems.push(`settlement refused: ${settled.reason ?? "unknown"}`)
          }
        }
        settledSteps += artifact.stepsUsed
        const problems = [...validateChildArtifact(envelope, artifact), ...settlementProblems]
        if (options.maxTotalSteps !== undefined && settledSteps > options.maxTotalSteps)
          problems.push(
            `shared step ceiling exceeded: settled steps ${settledSteps} > cap ${options.maxTotalSteps} (R4-005)`,
          )
        const located = {
          ...(worktree !== null ? { worktree } : {}),
          ...(branch !== null ? { branch } : {}),
          ...(pinnedBase !== undefined ? { baseCommit: pinnedBase } : {}),
          ...(options.repoDir !== undefined ? { repoDir: path.resolve(options.repoDir) } : {}),
        }
        if (timeoutFired) {
          // Budget timeout (the child's own ceiling fired) is FAILED,
          // distinct from operator cancellation below.
          results.set(envelope.id, {
            envelope,
            status: "failed",
            ...located,
            artifact,
            reasons: [`child '${envelope.id}' exceeded its timeout budget`, ...problems],
          })
        } else if (controller.signal.aborted) {
          // R4-013: checked first -- an aborted child is cancelled even
          // when settlement was withheld (problems non-empty).
          results.set(envelope.id, {
            envelope,
            status: "cancelled",
            ...located,
            artifact,
            reasons: [
              "cancelled while running; executor signal abort took precedence over its claim",
              ...problems,
            ],
          })
        } else if (problems.length > 0) {
          results.set(envelope.id, {
            envelope,
            status: "failed",
            ...located,
            artifact,
            reasons: problems,
          })
        } else {
          results.set(envelope.id, {
            envelope,
            status: artifact.claim === "done" ? "succeeded" : "failed",
            ...located,
            artifact,
            reasons: artifact.claim === "done" ? [] : [`child reported '${artifact.claim}'`],
          })
        }
      } catch (error) {
        // BW-097/R4-022 (round 3): a reservation releases iff the ledger
        // itself proves zero dispatch (no dispatchedAt) -- allocation
        // failure, claim refusal, or executor-never-invoked. The old
        // `worktree === null` heuristic misclassified read children and
        // post-allocation failures. Only a stamped dispatch keeps the
        // hold (as uncertain).
        if (options.ledger !== undefined && reservationCallId !== null) {
          const rec = options.ledger.reservations().find((r) => r.callId === reservationCallId)
          const dispatched = rec?.dispatchedAt !== undefined
          if (!dispatched) {
            options.ledger.release(
              reservationCallId,
              `pre-dispatch failure, executor never invoked: ${error instanceof Error ? error.message : String(error)}`,
            )
          } else {
            options.ledger.markUncertain(
              reservationCallId,
              error instanceof Error ? error.message : String(error),
            )
          }
        }
        // R4-005 (round 5): charge by lifecycle transition, not outcome.
        // A failed/timed-out DISPATCHED child consumed its reservation
        // (book the ceiling); a zero-launch failure whose hold was
        // released books nothing. Keyed on the ledger's own dispatch
        // proof, never on the failure path alone.
        if (reservationCallId !== null) {
          const rec = options.ledger?.reservations().find((r) => r.callId === reservationCallId)
          if (rec?.dispatchedAt !== undefined) settledSteps += envelope.budget.maxSteps
        }
        // R4-013 (round 6): an operator-aborted child whose executor
        // REJECTED is still CANCELLED -- the rejection is a consequence of
        // the abort, not an independent failure. Timeout keeps failed.
        const operatorCancelled = controllerRef?.signal.aborted === true && !timeoutFired
        results.set(envelope.id, {
          envelope,
          status: operatorCancelled ? "cancelled" : "failed",
          ...(worktree !== null ? { worktree } : {}),
          ...(branch !== null ? { branch } : {}),
          ...(pinnedBase !== undefined ? { baseCommit: pinnedBase } : {}),
          ...(options.repoDir !== undefined ? { repoDir: path.resolve(options.repoDir) } : {}),
          reasons: [
            operatorCancelled
              ? `cancelled while running; executor rejected after abort (${error instanceof Error ? error.message : String(error)})`
              : timeoutFired
                ? `child '${envelope.id}' exceeded its timeout budget (${error instanceof Error ? error.message : String(error)})`
                : error instanceof Error
                  ? error.message
                  : String(error),
          ],
        })
      } finally {
        // R4-022: an executor that throws synchronously before the race's
        // own .finally runs still must not leave its budget timer armed.
        if (timer !== undefined) clearTimeout(timer)
        inFlightControllers.delete(envelope.id)
        running.delete(envelope.id)
        inFlight.delete(envelope.id)
        settleSlot()
      }
    })()
  }

  // R4-015: MAX_WRITERS is a hard ceiling — a caller-supplied cap above it
  // is clamped, never honored. Two writers is the product limit, always.
  const maxWriters = Math.min(options.maxWriters ?? MAX_WRITERS, MAX_WRITERS)
  if (!Number.isSafeInteger(maxWriters) || maxWriters < 1)
    throw new Error(`maxWriters must be a positive integer (got ${String(options.maxWriters)})`)
  // BW-101 cancel propagation (event-driven): subscribing to the console means
  // a cancel issued mid-run aborts in-flight children IMMEDIATELY, not at the
  // next completion. Unsubscribed when the run drains.
  const stopCancelWatch =
    options.console === undefined
      ? undefined
      : options.console.onControl((state) => {
          if (state.cancelled) {
            for (const controller of inFlightControllers.values()) controller.abort()
          }
        })
  try {
    // Deterministic loop: launch everything eligible under the caps, then await the first finish.
    for (;;) {
      // R4-013: refresh cross-process control state before every dispatch
      // decision. In-process consoles ignore this (no callback); the CLI's
      // file-backed console re-reads console.json here, so a pause issued by
      // another process holds the next launch.
      options.console?.refresh?.()
      options.boardRefresh?.()
      options.board?.refresh()
      let launched = true
      while (launched) {
        launched = false
        // BW-101 pause gate: while paused, launch nothing new. In-flight work
        // continues; a resume (same TeamConsole instance) re-opens the gate on
        // the next completion check.
        if (options.console !== undefined && !options.console.shouldSchedule()) break
        for (const envelope of runnable()) {
          if (envelope.mode === "write") {
            if (runningWriters() >= maxWriters) continue
            if (scopeConflict(envelope)) continue
          }
          // R4-005: shared deadline already passed -- refuse pre-dispatch.
          if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
            results.set(envelope.id, {
              envelope,
              status: "cancelled",
              ...(pinnedBase !== undefined ? { baseCommit: pinnedBase } : {}),
              ...(options.repoDir !== undefined ? { repoDir: path.resolve(options.repoDir) } : {}),
              reasons: ["run deadline reached before dispatch (shared deadline, R4-005)"],
            })
            continue
          }
          // R4-005: shared step ceiling -- refuse when settled steps plus
          // this child's declared ceiling would exceed the run cap.
          if (
            options.maxTotalSteps !== undefined &&
            settledSteps + inflightReservedSteps() + envelope.budget.maxSteps >
              options.maxTotalSteps
          ) {
            results.set(envelope.id, {
              envelope,
              status: "rejected",
              ...(pinnedBase !== undefined ? { baseCommit: pinnedBase } : {}),
              ...(options.repoDir !== undefined ? { repoDir: path.resolve(options.repoDir) } : {}),
              reasons: [
                `shared step ceiling (${options.maxTotalSteps}) would be exceeded by child '${envelope.id}' (settled ${settledSteps} + in-flight reserved ${inflightReservedSteps()} + envelope maxSteps ${envelope.budget.maxSteps}) -- refused before dispatch (R4-005)`,
              ],
            })
            continue
          }
          launch(envelope)
          launched = true
        }
      }
      if (inFlight.size === 0) {
        const pending = envelopes.filter((e) => !results.has(e.id))
        if (pending.length === 0) break
        const snap = options.console?.snapshot({
          results: [...results.values()],
          evidenceHead: null,
          boardPosts: 0,
          // R4-005: measured ledger totals -- never fabricated zeros.
          budgetUsed:
            options.ledger !== undefined
              ? options.ledger.usage()
              : [...results.values()].reduce(
                  (acc, r) => ({
                    requests: acc.requests + (r.artifact?.requestsUsed ?? 0),
                    tokens: acc.tokens + (r.artifact?.tokensUsed ?? 0),
                    costUsd: acc.costUsd + (r.artifact?.costUsd ?? 0),
                  }),
                  { requests: 0, tokens: 0, costUsd: 0 },
                ),
        })
        if (snap?.cancelled) {
          // R4-013: cancellation is terminal and BOUNDED — queued children
          // settle as cancelled instead of waiting forever.
          for (const envelope of pending) {
            results.set(envelope.id, {
              envelope,
              status: "cancelled",
              reasons: ["run cancelled by operator before dispatch"],
            })
          }
          break
        }
        if (deadlineAt !== undefined && Date.now() >= deadlineAt && pending.length > 0) {
          for (const envelope of pending) {
            results.set(envelope.id, {
              envelope,
              status: "cancelled",
              ...(pinnedBase !== undefined ? { baseCommit: pinnedBase } : {}),
              ...(options.repoDir !== undefined ? { repoDir: path.resolve(options.repoDir) } : {}),
              reasons: ["run deadline reached while queued (shared deadline, R4-005)"],
            })
          }
          break
        }
        if (
          options.console !== undefined &&
          !options.console.shouldSchedule() &&
          pending.length > 0
        ) {
          // Paused with work remaining and nothing running: wait for the
          // operator. The wait is bounded by the children's own timeouts —
          // but with nothing in flight there is no timer, so poll the
          // control source at a coarse interval (resume is an operator act,
          // not a hot path).
          await new Promise((r) => setTimeout(r, 100))
          options.console.refresh?.()
          continue
        }
        break
      }
      // R4-013: while work is in flight, an external (file-backed) control
      // watcher refreshes cross-process pause/cancel so a pause issued
      // during a long command is honored at the NEXT dispatch gate and an
      // external cancel aborts in-flight children promptly -- not only
      // when the first child happens to finish. In-process consoles are
      // already current; refresh() is a no-op for them.
      const watchRace = (async (): Promise<void> => {
        while (inFlight.size > 0) {
          await new Promise((r) => setTimeout(r, 50))
          options.console?.refresh?.()
          // R4-014: external board posts reach waiting children promptly.
          options.boardRefresh?.()
          options.board?.refresh()
          if (
            options.console?.snapshot({
              results: [],
              evidenceHead: null,
              boardPosts: 0,
              budgetUsed: { requests: 0, tokens: 0, costUsd: 0 },
            }).cancelled
          ) {
            // Cancel takes terminal precedence: abort everything in flight.
            // (onControl normally fires this synchronously; the watcher is
            // the cross-process backstop.)
            for (const controller of inFlightControllers.values()) controller.abort()
            return
          }
        }
      })()
      await Promise.race([...inFlight.values(), watchRace])
      // BW-101 cancel propagation is event-driven (onControl subscription
      // above); the completion path needs no polling check.
    }
  } finally {
    stopCancelWatch?.()
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
  }
  // Anything still unresolved has an unsatisfiable dependency (cycle or missing id).
  for (const envelope of envelopes) {
    if (!results.has(envelope.id)) {
      const missing = (envelope.dependsOn ?? []).filter((d) => !byId.has(d))
      results.set(envelope.id, {
        envelope,
        status: "blocked",
        reasons: [
          missing.length > 0
            ? `unknown dependency: ${missing.join(", ")}`
            : "dependency cycle or unsatisfiable ordering",
        ],
      })
    }
  }
  void alloc
  return envelopes.map((e) => results.get(e.id)!)
}

/**
 * BW-037: integrate child branches into an integration worktree. Conflicting patches are
 * reported, never force-applied; the caller reruns tests in the integrated checkout and merges
 * only after approval. Returns the integration worktree path and per-child outcomes.
 */
export function integrateChildren(input: {
  readonly repoDir: string
  readonly baseCommit: string
  readonly children: readonly ChildResult[]
}): {
  readonly worktree: string
  readonly merged: readonly string[]
  readonly conflicts: readonly { readonly childId: string; readonly reason: string }[]
} {
  const worktree = path.join(input.repoDir, ".bashwink-worktrees", "integration")
  if (existsSync(worktree)) throw new Error(`integration worktree already exists: ${worktree}`)
  mkdirSync(path.dirname(worktree), { recursive: true, mode: 0o700 })
  const added = git(
    ["worktree", "add", "-b", "bashwink/integration", worktree, input.baseCommit],
    input.repoDir,
  )
  if (added.status !== 0)
    throw new Error(`integration worktree failed: ${(added.stderr || added.stdout).trim()}`)
  // R4-012 (round 3): the integration allocation carries the same durable
  // record discipline as child allocations (release verifies it).
  try {
    writeFileSync(
      path.join(path.dirname(worktree), `.allocation-integration.json`),
      `${JSON.stringify(
        {
          childId: "integration",
          worktree,
          branch: "bashwink/integration",
          repoDir: path.resolve(input.repoDir),
          baseCommit: input.baseCommit,
          allocatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    )
  } catch (error) {
    git(["worktree", "remove", "--force", worktree], input.repoDir)
    git(["branch", "-D", "bashwink/integration"], input.repoDir)
    throw new Error(
      `integration allocation record could not persist (rolled back): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const merged: string[] = []
  const conflicts: { childId: string; reason: string }[] = []
  for (const child of input.children) {
    if (child.status !== "succeeded" || child.branch === undefined) continue
    // R4-011 (round 4): freeze the VERIFIED content. When the child's
    // worktree still exists, commit its current state to an immutable
    // commit and merge THAT -- a branch ref that moved after preview
    // (committed or uncommitted drift) merges nothing new. When the
    // worktree is gone, only an unchanged branch tip whose diff
    // reproduces the recorded patch (verifyChildPatch enforced that at
    // the CLI layer) may merge, by branch name.
    // R4-011 (round 5): FREEZE OR REFUSE. The verified content is the
    // child's WORKTREE (uncommitted output included -- branch-diff
    // identity checks refuse genuine uncommitted writers before this
    // point, so verification at the CLI layer compares worktree
    // content). Freeze commits that exact content; ANY failure refuses
    // the child outright -- silent fallback to the mutable branch is
    // deleted. A child with no surviving worktree merges only when the
    // CLI layer proved the branch diff reproduces the recorded patch.
    const artifact = child.artifact
    let mergeTarget: string
    if (child.worktree !== undefined && existsSync(child.worktree)) {
      const staged = git(["add", "-A"], child.worktree)
      if (staged.status !== 0) {
        conflicts.push({
          childId: child.envelope.id,
          reason: `freeze staging failed: ${(staged.stderr || staged.stdout).trim().slice(0, 300)} (refusing unverified content)`,
        })
        continue
      }
      const committed = git(
        ["commit", "-q", "--allow-empty", "-m", `bashwink-freeze:${child.envelope.id}`],
        child.worktree,
      )
      if (committed.status !== 0) {
        conflicts.push({
          childId: child.envelope.id,
          reason: `freeze commit failed: ${(committed.stderr || committed.stdout).trim().slice(0, 300)} (refusing unverified content)`,
        })
        continue
      }
      const head = git(["rev-parse", "HEAD"], child.worktree)
      if (head.status !== 0 || head.stdout.trim().length === 0) {
        conflicts.push({
          childId: child.envelope.id,
          reason: "freeze produced no commit (refusing unverified content)",
        })
        continue
      }
      mergeTarget = head.stdout.trim()
      // Verify the frozen tree reproduces the reviewed artifact: diff the
      // frozen commit against the base and compare paths to the claim.
      const frozenDiff = git(
        ["diff", "--name-only", `${input.baseCommit}..${mergeTarget}`],
        input.repoDir,
      )
      if (frozenDiff.status !== 0) {
        conflicts.push({
          childId: child.envelope.id,
          reason: `frozen tree verification failed: ${(frozenDiff.stderr || frozenDiff.stdout).trim().slice(0, 300)}`,
        })
        continue
      }
      const frozenPaths = frozenDiff.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .sort()
      const claimed = [...(artifact?.changedPaths ?? [])].sort()
      if (JSON.stringify(frozenPaths) !== JSON.stringify(claimed)) {
        conflicts.push({
          childId: child.envelope.id,
          reason: `frozen tree paths [${frozenPaths.join(", ")}] != reviewed artifact paths [${claimed.join(", ")}] (refusing drifted content)`,
        })
        continue
      }
    } else {
      mergeTarget = child.branch
    }
    const applied = git(["merge", "--no-ff", "--no-edit", mergeTarget], worktree)
    if (applied.status !== 0) {
      git(["merge", "--abort"], worktree)
      conflicts.push({
        childId: child.envelope.id,
        reason: (applied.stderr || applied.stdout).trim().slice(0, 400),
      })
      continue
    }
    merged.push(child.envelope.id)
  }
  return { worktree, merged, conflicts }
}

/**
 * R4-003 (round 6): the COMPLETE immutable dispatch identity. Binds the
 * envelope, its dependency edges, credentials/network surface and the
 * isolated brief (when supplied) so a replay under any changed dispatch
 * input refuses. Executor program bytes are bound by phase4's own
 * dispatch (the envelope carries the spec identity via goal/model/tools).
 */
export function dispatchIdentityDigest(
  envelope: ChildEnvelope,
  repoDir: string | undefined,
  pinnedBase: string | undefined,
  brief: string | null | undefined,
): string {
  return patchDigest(
    JSON.stringify([
      envelope.id,
      envelope.mode,
      envelope.goal,
      envelope.model,
      [...envelope.tools].sort(),
      [...envelope.readablePaths].sort(),
      [...envelope.writablePaths].sort(),
      [...envelope.testChecks],
      envelope.budget,
      [...envelope.credentials].sort(),
      envelope.network,
      [...(envelope.dependsOn ?? [])].sort(),
      repoDir ?? null,
      pinnedBase ?? null,
      brief ?? null,
    ]),
  )
}

export function patchDigest(patchText: string): string {
  return createHash("sha256").update(patchText).digest("hex")
}

/** Snapshot the changed paths of a worktree vs HEAD (used by executors to build artifacts). */
export function changedPathsInWorktree(worktree: string): string[] {
  const status = git(["status", "--porcelain"], worktree)
  if (status.status !== 0) return []
  return status.stdout
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
}

export function readWorktreeFile(worktree: string, rel: string): string {
  return readFileSync(path.join(worktree, rel), "utf8")
}

export function listWorktreeFiles(worktree: string): string[] {
  return readdirSync(worktree, { recursive: true })
    .map(String)
    .filter((rel) => !rel.startsWith(".git"))
    .filter((rel) => {
      try {
        return statSync(path.join(worktree, rel)).isFile()
      } catch {
        return false
      }
    })
}

/**
 * BW-100 message board: ordered, bounded, run-scoped posts with authenticated senders.
 * Senders must be members of the run; forged authority (unknown sender) is rejected, duplicate
 * posts (same id) are idempotent, and wakeups are targeted by mention — no polling loops.
 */
export interface BoardPost {
  readonly id: string
  readonly runId: string
  readonly sender: string
  readonly text: string
  readonly mentions: readonly string[]
  readonly seq: number
  readonly at: string
}

/**
 * R4-014: canonical persisted board record. ONE shape on disk and in
 * memory -- runId is persisted, so a reload/save round trip compares
 * identical records (the old shape mismatch made every second post
 * report a false conflict).
 */
export interface PersistedBoard {
  readonly version: 1
  readonly runId: string
  readonly members: readonly string[]
  readonly posts: readonly BoardPost[]
  /** R4-014 (round 5): recipient acknowledgement progress (post ids per actor). */
  readonly acks?: Readonly<Record<string, readonly string[]>>
}

export function boardPostEqual(a: BoardPost, b: BoardPost): boolean {
  return (
    a.id === b.id &&
    a.runId === b.runId &&
    a.sender === b.sender &&
    a.text === b.text &&
    a.seq === b.seq &&
    a.at === b.at &&
    a.mentions.length === b.mentions.length &&
    a.mentions.every((m, i) => m === b.mentions[i])
  )
}

export class MessageBoard {
  private readonly posts: BoardPost[] = []
  private readonly byId = new Map<string, BoardPost>()
  private seq = 0
  readonly runId: string
  private readonly members: ReadonlySet<string>

  constructor(runId: string, members: ReadonlySet<string>) {
    this.runId = runId
    this.members = members
  }

  /** BW-100: waiters notified synchronously on post — event-driven, never polled. */
  private readonly waiters = new Set<(post: BoardPost) => void>()

  /** Subscribe to new posts. Returns an unsubscribe function. */
  onPost(listener: (post: BoardPost) => void): () => void {
    this.waiters.add(listener)
    return () => {
      this.waiters.delete(listener)
    }
  }

  post(input: {
    readonly id: string
    readonly sender: string
    readonly text: string
    readonly mentions?: readonly string[]
    readonly at?: string
    /** R4-014: persisted sequence for faithful reload (monotonic, gap-checked). */
    readonly seq?: number
  }): BoardPost {
    const existing = this.byId.get(input.id)
    if (existing) {
      // R4-014: id reuse with DIFFERENT content is a conflict, never a
      // silent idempotent return. Identical replay (restart dedupe) is.
      const mentions = input.mentions ?? []
      const identical =
        existing.sender === input.sender &&
        existing.text === input.text &&
        existing.mentions.length === mentions.length &&
        existing.mentions.every((m, i) => m === mentions[i]) &&
        (input.seq === undefined || input.seq === existing.seq) &&
        (input.at === undefined || input.at === existing.at)
      if (!identical)
        throw new Error(
          `board post id '${input.id}' already exists with different content (conflicting reuse refused)`,
        )
      return existing
    }
    if (!this.members.has(input.sender))
      throw new Error(
        `unknown sender '${input.sender}' is not a board member (forged authority rejected)`,
      )
    const textBytes = Buffer.byteLength(input.text, "utf8")
    if (textBytes === 0 || textBytes > MAX_POST_BYTES)
      throw new Error(`post exceeds the ${MAX_POST_BYTES}-byte board bound`)
    if (this.posts.length >= MAX_BOARD_POSTS)
      throw new Error(`message board is full (${MAX_BOARD_POSTS} posts)`)
    const mentions = input.mentions ?? []
    for (const mention of mentions) {
      if (!this.members.has(mention)) throw new Error(`mention of non-member '${mention}' rejected`)
    }
    // R4-014: an explicit seq (reload) must continue the sequence exactly —
    // gaps or rewinds mean the persisted board was tampered with.
    if (input.seq !== undefined && input.seq !== this.seq + 1)
      throw new Error(
        `board sequence gap: expected seq ${this.seq + 1}, got ${input.seq} (persisted board tampered or reordered)`,
      )
    const post: BoardPost = {
      id: input.id,
      runId: this.runId,
      sender: input.sender,
      text: input.text,
      mentions,
      seq: input.seq ?? this.seq + 1,
      at: input.at ?? new Date().toISOString(),
    }
    this.seq += 1
    this.posts.push(post)
    this.byId.set(post.id, post)
    // BW-100 wakeup: notify waiters synchronously. A stalled scheduler never
    // polls; the mention itself is the wake signal. Snapshot first: a waiter's
    // abort may unsubscribe during delivery.
    const listeners = Array.from(this.waiters)
    for (const listener of listeners) listener(post)
    return post
  }

  /**
   * R4-014 (round 5): acknowledgement tracking. A recipient ACKs a post id
   * (its own ack post, sender-bound, mentioning nobody) and the board
   * records progress: unackedFor() lists mentions awaiting ack, so stall
   * recovery can name exactly who has not progressed.
   */
  private readonly ackedBy = new Map<string, Set<string>>()

  ack(recipient: string, postId: string): void {
    if (!this.members.has(recipient))
      throw new Error(`unknown ack sender '${recipient}' (forged authority rejected)`)
    const post = this.byId.get(postId)
    if (post === undefined) throw new Error(`cannot ack unknown board post '${postId}'`)
    if (!post.mentions.includes(recipient))
      throw new Error(
        `'${recipient}' was not mentioned by post '${postId}' (cannot ack another's mention)`,
      )
    let set = this.ackedBy.get(recipient)
    if (set === undefined) {
      set = new Set()
      this.ackedBy.set(recipient, set)
    }
    set.add(postId)
  }

  /** Mentions for `recipient` not yet acked (stall-recovery view). */
  unackedFor(recipient: string): readonly BoardPost[] {
    const done = this.ackedBy.get(recipient) ?? new Set<string>()
    return this.posts.filter((p) => p.mentions.includes(recipient) && !done.has(p.id))
  }

  /** All acked post ids per recipient (persisted progress shape). */
  ackSnapshot(): Readonly<Record<string, readonly string[]>> {
    const out: Record<string, string[]> = {}
    for (const [who, ids] of this.ackedBy) out[who] = [...ids].sort()
    return out
  }

  /** Posts mentioning `recipient` after `afterSeq` — the targeted wakeup source. */
  wakeupsFor(recipient: string, afterSeq = 0): BoardPost[] {
    return this.posts.filter((p) => p.seq > afterSeq && p.mentions.includes(recipient))
  }

  /**
   * R4-014: targeted wait. Resolves with the first post mentioning
   * `recipient` after `afterSeq` (already-present posts resolve
   * immediately). This is a WAKE, never a cancel: the waiting child's
   * signal stays untouched, and unrelated mentions never resolve it.
   * Each waiter resolves exactly once; `signal` abort rejects.
   */
  /**
   * R4-014: pull externally-appended posts (cross-process) into this
   * board. Base implementation is a no-op (in-memory board); the
   * file-backed board overrides it. The scheduler's control watcher
   * calls this during active work; waitForMention also calls it once
   * before blocking so a post that landed just before the wait is seen.
   */
  refresh(): number {
    return 0
  }

  waitForMention(recipient: string, afterSeq = 0, signal?: AbortSignal): Promise<BoardPost> {
    // R4-014: one self-refresh before blocking (never polls thereafter --
    // delivery is event-driven via onPost/ingest notification).
    try {
      this.refresh()
    } catch {
      /* a corrupt disk board must not fake a wake; explicit stall recovery */
    }
    return new Promise<BoardPost>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("board wait cancelled"))
        return
      }
      const existing = this.wakeupsFor(recipient, afterSeq)[0]
      if (existing !== undefined) {
        resolve(existing)
        return
      }
      const onPost = (post: BoardPost): void => {
        if (post.seq > afterSeq && post.mentions.includes(recipient)) {
          cleanup()
          resolve(post)
        }
      }
      const onAbort = (): void => {
        cleanup()
        reject(new Error("board wait cancelled"))
      }
      const cleanup = (): void => {
        this.waiters.delete(onPost)
        signal?.removeEventListener("abort", onAbort)
      }
      this.waiters.add(onPost)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  /** R4-014: current member set (persisted/validated on refresh). */
  memberSet(): ReadonlySet<string> {
    return this.members
  }

  /**
   * R4-014: ingest an already-sequenced post from a durable source
   * (cross-process refresh / reload). Validates sender + mentions +
   * exact next sequence, refuses conflicting reuse of an existing id,
   * and notifies waiters exactly like a local post. Identical replay
   * (same id + content + seq) is a no-op returning the existing post.
   */
  ingest(post: BoardPost): BoardPost {
    const existing = this.byId.get(post.id)
    if (existing !== undefined) {
      if (!boardPostEqual(existing, post))
        throw new Error(
          `board post id '${post.id}' already exists with different content (conflicting reuse refused)`,
        )
      return existing
    }
    if (post.runId !== this.runId)
      throw new Error(`board post runId '${post.runId}' does not match board run '${this.runId}'`)
    if (!this.members.has(post.sender))
      throw new Error(
        `unknown sender '${post.sender}' is not a board member (forged authority rejected)`,
      )
    for (const mention of post.mentions)
      if (!this.members.has(mention)) throw new Error(`mention of non-member '${mention}' rejected`)
    if (post.seq !== this.seq + 1)
      throw new Error(
        `board sequence gap: expected seq ${this.seq + 1}, got ${post.seq} (persisted board tampered or reordered)`,
      )
    if (this.posts.length >= MAX_BOARD_POSTS)
      throw new Error(`message board is full (${MAX_BOARD_POSTS} posts)`)
    this.seq += 1
    this.posts.push(post)
    this.byId.set(post.id, post)
    const listeners = Array.from(this.waiters)
    for (const listener of listeners) listener(post)
    return post
  }

  all(): readonly BoardPost[] {
    return [...this.posts]
  }
}
