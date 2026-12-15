/**
 * Delegation decisions and worker prompts (BW-099).
 *
 * `planDelegation` decides single vs parallel execution from ownership,
 * dependency, and budget constraints, then builds an ISOLATED role brief per
 * child: goal, scoped grant (tools/paths/budget as a strict subset of the
 * parent), check requirements, and evidence requirements. The brief is the
 * ONLY context a child receives — it carries no parent transcript, so two
 * parallel children get genuinely distinct prompts.
 *
 * Refusals (never silent widening):
 *  - a child envelope that widens the parent grant (validateChildEnvelope),
 *  - recursive delegation (depth > 0 or a child that asks to delegate),
 *  - overlapping write scopes forced parallel — overlaps SERIALIZE instead:
 *    the second child gains a dependency on the first, its brief says so,
 *  - a child whose budget cannot be reserved against the shared ledger.
 *
 * `runDelegated` is the production caller: plan → reserve (BW-097) →
 * schedule (BW-035) with each child's brief delivered to its executor via
 * `ChildExecutor` input (`brief`), never via a shared prompt blob.
 */

import {
  scheduleChildren,
  validateChildEnvelope,
  writeScopesOverlap,
  type ChildArtifact,
  type ChildEnvelope,
  type ChildExecutor,
  type ChildResult,
  type ParentGrant,
} from "./coordinator.ts"
import type { RunLedger } from "./run-ledger.ts"
import type { MessageBoard } from "./coordinator.ts"
import type { TeamConsole } from "./phase4-audit.ts"

export interface DelegationBrief {
  readonly childId: string
  readonly mode: "single" | "parallel"
  readonly prompt: string
  readonly dependsOn: readonly string[]
  readonly serializedAfter?: string
  readonly grant: {
    readonly tools: readonly string[]
    readonly writablePaths: readonly string[]
    readonly readablePaths: readonly string[]
    readonly budget: ChildEnvelope["budget"]
    readonly network: boolean
    readonly credentials: readonly string[]
  }
}

export interface DelegationPlan {
  readonly mode: "single" | "parallel"
  readonly briefs: readonly DelegationBrief[]
  readonly rejections: readonly { readonly childId: string; readonly reasons: readonly string[] }[]
  readonly serializations: readonly { readonly childId: string; readonly after: string }[]
}

export interface PlanDelegationInput {
  readonly parent: ParentGrant
  readonly children: readonly ChildEnvelope[]
  /** Shared ledger limits the plan must fit inside (checked via reservation at run time). */
  readonly ledger?: RunLedger
}

function briefPrompt(
  envelope: ChildEnvelope,
  mode: "single" | "parallel",
  dependsOn: readonly string[],
  serializedAfter?: string,
): string {
  const lines: string[] = [
    `# Delegated task ${envelope.id} (${mode} execution)`,
    "",
    `Goal: ${envelope.goal}`,
    "",
    "## Your scoped grant",
    `- Tools: ${envelope.tools.join(", ")}`,
    `- Readable paths: ${envelope.readablePaths.join(", ") || "(none)"}`,
    `- Writable paths: ${envelope.writablePaths.join(", ") || "(none — read-only)"}`,
    `- Budget: ≤${envelope.budget.maxRequests} requests, ≤${envelope.budget.maxTokens} tokens, ≤${envelope.budget.maxSteps} steps, timeout ${envelope.budget.timeoutMs}ms`,
    `- Network: ${envelope.network ? "allowed" : "denied"}`,
    `- Credentials: ${envelope.credentials.join(", ") || "(none)"}`,
    "",
    "## Required checks (must run and report)",
    ...envelope.testChecks.map((c) => `- ${c}`),
    "",
    "## Evidence requirements",
    "- Report changed paths, patch/commit id, test exit codes, and known risks in your artifact.",
    "- A 'done' claim without evidence fails the gate; uncertainty is reported, never hidden.",
    "- You may not delegate further: recursive workers are rejected by design.",
  ]
  if (dependsOn.length > 0) lines.push(`- Runs after: ${dependsOn.join(", ")}`)
  if (serializedAfter !== undefined)
    lines.push(
      `- Serialized after '${serializedAfter}': your write scope overlaps; the coordinator runs you second.`,
    )
  return lines.join("\n") + "\n"
}

/**
 * Decide execution shape and build per-child briefs. Pure: no I/O, no
 * dispatch. Overlapping writers serialize (dependency injected, brief
 * annotated); widened grants and recursive delegation reject.
 */
export function planDelegation(input: PlanDelegationInput): DelegationPlan {
  const { parent, children } = input
  const rejections: DelegationPlan["rejections"][number][] = []
  const valid: ChildEnvelope[] = []
  for (const child of children) {
    const problems = validateChildEnvelope(child, parent, children)
    if (problems.length > 0) rejections.push({ childId: child.id, reasons: problems })
    else valid.push(child)
  }

  // R4-015: reject plans whose *aggregate* envelope budgets cannot fit the
  // shared ledger (when one is supplied) BEFORE any dispatch. Planning is
  // read-only against a snapshot of current usage; the scheduler's durable
  // reservations remain the authority at launch. Children are admitted in
  // declaration order; once the remaining pool cannot cover a child's full
  // upper-bound reservation, that child (and any later child needing the
  // same exhausted dimensions) is rejected at plan time — no speculative
  // calls under insufficient budget.
  // R4-015 (round 6): steps are intentionally NOT statically summed here:
  // the scheduler enforces the shared step ceiling against MEASURED settled
  // steps plus in-flight ceilings; summing every child's worst-case
  // ceiling rejects plans the scheduler admits (verified by fixture: two
  // sequential 50-step writers under a 100-step parent).
  const feasible = budgetFeasibleChildren(parent, valid, input.ledger, rejections)

  const serializations: DelegationPlan["serializations"][number][] = []
  const briefs: DelegationBrief[] = []
  const mode: DelegationPlan["mode"] = executionModeFor(feasible)

  // R4-015 (round 6): transitive dependency closure over the accepted
  // set -- A->B->C yields C depends on BOTH b and a (explicit, ordered).
  const acceptedIds = new Set(feasible.map((e) => e.id))
  const directDeps = new Map(feasible.map((e) => [e.id, new Set(e.dependsOn ?? [])] as const))
  const closureOf = (id: string): Set<string> => {
    const out = new Set<string>()
    const stack = [...(directDeps.get(id) ?? [])]
    while (stack.length > 0) {
      const dep = stack.pop()!
      if (out.has(dep) || !acceptedIds.has(dep)) continue
      out.add(dep)
      for (const next of directDeps.get(dep) ?? []) stack.push(next)
    }
    return out
  }

  for (let i = 0; i < feasible.length; i += 1) {
    const envelope = feasible[i]!
    const deps = new Set(closureOf(envelope.id))
    let serializedAfter: string | undefined
    if (envelope.mode === "write") {
      // R4-015 (round 6): EVERY earlier overlapping writer is an edge,
      // not just the first -- a three-writer overlap yields all edges.
      for (let j = 0; j < i; j += 1) {
        const earlier = feasible[j]!
        if (earlier.mode === "write" && writeScopesOverlap(envelope, earlier)) {
          if (serializedAfter === undefined) serializedAfter = earlier.id
          deps.add(earlier.id)
          serializations.push({ childId: envelope.id, after: earlier.id })
        }
      }
    }
    // A serialization edge pulls in that writer's own transitive deps so
    // the scheduler's DAG stays consistent (no "depends on B but B waits
    // for something this child bypasses" holes).
    for (const d of deps) for (const t of closureOf(d)) deps.add(t)
    const dependsOn = [...deps]
    briefs.push({
      childId: envelope.id,
      mode,
      prompt: briefPrompt(envelope, mode, dependsOn, serializedAfter),
      dependsOn,
      ...(serializedAfter !== undefined ? { serializedAfter } : {}),
      grant: {
        tools: envelope.tools,
        writablePaths: envelope.writablePaths,
        readablePaths: envelope.readablePaths,
        budget: envelope.budget,
        network: envelope.network,
        credentials: envelope.credentials,
      },
    })
  }

  return { mode, briefs, rejections, serializations }
}

/**
 * Production caller: plan, then schedule accepted children through the
 * BW-035 scheduler with the BW-097 ledger (reserve-before-dispatch) and the
 * BW-100 board. Rejected children return as `rejected` results — they never
 * reach an executor. Each executor invocation receives only its own child's
 * brief via `ChildExecutor` input `brief` (R4-015).
 */
export async function runDelegated(input: {
  readonly parent: ParentGrant
  readonly children: readonly ChildEnvelope[]
  readonly repoDir?: string
  readonly ledger?: RunLedger
  readonly board?: MessageBoard
  /** R4-014: cross-process board refresh forwarded to the scheduler. */
  readonly boardRefresh?: () => void
  readonly executor: ChildExecutor
  /** R4-022 (round 5): forwarded to the scheduler (see ScheduleOptions.prepare). */
  readonly prepare?: (input: {
    readonly envelope: ChildEnvelope
    readonly worktree: string | null
    readonly branch: string | null
  }) => Promise<void> | void
  readonly baseCommit?: string
  /** R4-005: shared step ceiling (see ScheduleOptions). */
  readonly maxTotalSteps?: number
  /** R4-005: shared run deadline in ms (see ScheduleOptions). */
  readonly deadlineMs?: number
  /** R4-015: concurrent-writer ceiling (default 2, the coordinator hard cap). */
  readonly maxWriters?: number
  /** BW-101 operator control propagated to the scheduler. */
  readonly console?: TeamConsole
}): Promise<{ readonly plan: DelegationPlan; readonly results: readonly ChildResult[] }> {
  const plan = planDelegation({
    parent: input.parent,
    children: input.children,
    ...(input.ledger !== undefined ? { ledger: input.ledger } : {}),
  })
  const acceptedIds = new Set(plan.briefs.map((b) => b.childId))
  const accepted = input.children.filter((c) => acceptedIds.has(c.id))
  // Rebuild envelopes with injected serialization dependencies so the
  // scheduler's DAG respects the plan exactly.
  const depsById = new Map(plan.briefs.map((b) => [b.childId, b.dependsOn]))
  const planned = accepted.map((c) => {
    const deps = depsById.get(c.id) ?? c.dependsOn
    return deps !== undefined ? { ...c, dependsOn: deps } : c
  })
  const briefsById = new Map(plan.briefs.map((b) => [b.childId, b.prompt]))
  const scheduled = await scheduleChildren(planned, input.parent, {
    executor: input.executor,
    ...(input.prepare !== undefined ? { prepare: input.prepare } : {}),
    briefs: briefsById,
    maxWriters: input.maxWriters ?? 2,
    ...(input.repoDir !== undefined ? { repoDir: input.repoDir } : {}),
    ...(input.ledger !== undefined ? { ledger: input.ledger } : {}),
    ...(input.board !== undefined ? { board: input.board } : {}),
    ...(input.boardRefresh !== undefined ? { boardRefresh: input.boardRefresh } : {}),
    ...(input.console !== undefined ? { console: input.console } : {}),
    ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
    ...(input.maxTotalSteps !== undefined ? { maxTotalSteps: input.maxTotalSteps } : {}),
    ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
  })
  const rejectedResults: ChildResult[] = plan.rejections.map((r) => {
    const envelope = input.children.find((c) => c.id === r.childId)!
    return { envelope, status: "rejected" as const, reasons: r.reasons }
  })
  const byId = new Map(scheduled.map((r) => [r.envelope.id, r]))
  const results = input.children.map(
    (c) => byId.get(c.id) ?? rejectedResults.find((r) => r.envelope.id === c.id)!,
  )
  return { plan, results }
}

/**
 * R4-015: sequential feasibility against the shared ledger snapshot.
 * Admits children in declaration order while their full envelope upper
 * bounds fit the remaining pool (requests/tokens/cost). A child that does
 * not fit is rejected with the exhausted dimensions named; later smaller
 * children may still fit. Without a ledger, envelope validation against
 * the parent grant is the only budget gate (scheduler reservations apply
 * when a ledger is wired by the caller).
 */
function budgetFeasibleChildren(
  parent: ParentGrant,
  valid: readonly ChildEnvelope[],
  ledger: RunLedger | undefined,
  rejections: DelegationPlan["rejections"][number][],
): ChildEnvelope[] {
  if (ledger === undefined) {
    // R4-015: without a ledger, plan-time feasibility still applies the
    // parent grant's ceilings sequentially (same admission policy the
    // ledger path uses) -- preview and execution agree.
    let requests = 0
    let tokens = 0
    let costUsd = 0
    const feasible: ChildEnvelope[] = []
    for (const child of valid) {
      const exhausted: string[] = []
      if (requests + child.budget.maxRequests > parent.budget.maxRequests)
        exhausted.push(`requests (${requests}+${child.budget.maxRequests} > ${parent.budget.maxRequests})`)
      if (tokens + child.budget.maxTokens > parent.budget.maxTokens)
        exhausted.push(`tokens (${tokens}+${child.budget.maxTokens} > ${parent.budget.maxTokens})`)
      const childCost = child.budget.maxCostUsd ?? 0
      if (
        parent.budget.maxCostUsd !== undefined &&
        costUsd + childCost > parent.budget.maxCostUsd
      )
        exhausted.push(`costUsd (${costUsd}+${childCost} > ${parent.budget.maxCostUsd})`)
      if (exhausted.length > 0) {
        rejections.push({
          childId: child.id,
          reasons: [`insufficient parent budget at plan time: ${exhausted.join(", ")}`],
        })
        continue
      }
      requests += child.budget.maxRequests
      tokens += child.budget.maxTokens
      costUsd += childCost
      feasible.push(child)
    }
    return feasible
  }
  const limits = ledger.snapshot().limits
  const used = ledger.usage()
  let requests = used.requests
  let tokens = used.tokens
  let costUsd = used.costUsd
  const feasible: ChildEnvelope[] = []
  for (const child of valid) {
    const exhausted: string[] = []
    if (limits.maxRequests >= 0 && requests + child.budget.maxRequests > limits.maxRequests)
      exhausted.push(`requests (${requests}+${child.budget.maxRequests} > ${limits.maxRequests})`)
    if (limits.maxTokens >= 0 && tokens + child.budget.maxTokens > limits.maxTokens)
      exhausted.push(`tokens (${tokens}+${child.budget.maxTokens} > ${limits.maxTokens})`)
    const childCost = child.budget.maxCostUsd ?? 0
    if (limits.maxCostUsd >= 0 && costUsd + childCost > limits.maxCostUsd)
      exhausted.push(`costUsd (${costUsd}+${childCost} > ${limits.maxCostUsd})`)
    if (exhausted.length > 0) {
      rejections.push({
        childId: child.id,
        reasons: [`insufficient shared budget at plan time: ${exhausted.join(", ")}`],
      })
      continue
    }
    requests += child.budget.maxRequests
    tokens += child.budget.maxTokens
    costUsd += childCost
    feasible.push(child)
  }
  return feasible
}

/**
 * R4-015: execution shape from ownership/dependencies, not mere count.
 * `single` when at most one child can run; `parallel` when ≥2 children are
 * feasible and at least two have non-overlapping ownership (disjoint write
 * scopes or read-only), so real concurrency exists. Fully serialized chains
 * report `single` honestly.
 */
function executionModeFor(children: readonly ChildEnvelope[]): DelegationPlan["mode"] {
  if (children.length < 2) return "single"
  for (let i = 0; i < children.length; i += 1) {
    for (let j = i + 1; j < children.length; j += 1) {
      const a = children[i]!
      const b = children[j]!
      if (a.mode === "write" && b.mode === "write" && writeScopesOverlap(a, b)) continue
      // Dependency edge either way means these two cannot overlap.
      if ((a.dependsOn ?? []).includes(b.id) || (b.dependsOn ?? []).includes(a.id)) continue
      return "parallel"
    }
  }
  return "single"
}

export type { ChildArtifact }
