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
 * schedule (BW-035) with each child's brief available to its executor.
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

  const serializations: DelegationPlan["serializations"][number][] = []
  const briefs: DelegationBrief[] = []
  const mode: DelegationPlan["mode"] = valid.length > 1 ? "parallel" : "single"

  for (let i = 0; i < valid.length; i += 1) {
    const envelope = valid[i]!
    const deps = new Set(envelope.dependsOn ?? [])
    let serializedAfter: string | undefined
    if (envelope.mode === "write") {
      for (let j = 0; j < i; j += 1) {
        const earlier = valid[j]!
        if (earlier.mode === "write" && writeScopesOverlap(envelope, earlier)) {
          serializedAfter = earlier.id
          deps.add(earlier.id)
          serializations.push({ childId: envelope.id, after: earlier.id })
          break
        }
      }
    }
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
 * reach an executor. Executors receive their brief via `briefFor`.
 */
export async function runDelegated(input: {
  readonly parent: ParentGrant
  readonly children: readonly ChildEnvelope[]
  readonly repoDir?: string
  readonly ledger?: RunLedger
  readonly board?: MessageBoard
  readonly executor: ChildExecutor
  readonly baseCommit?: string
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
  const scheduled = await scheduleChildren(planned, input.parent, {
    executor: input.executor,
    ...(input.repoDir !== undefined ? { repoDir: input.repoDir } : {}),
    ...(input.ledger !== undefined ? { ledger: input.ledger } : {}),
    ...(input.board !== undefined ? { board: input.board } : {}),
    ...(input.console !== undefined ? { console: input.console } : {}),
    ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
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

export type { ChildArtifact }
