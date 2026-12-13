/**
 * Internal plan drafts. This module does not grant execution authority.
 * A caller must still enforce the active contract and workspace permissions.
 */
import { createHash, randomBytes } from "node:crypto"
import { spawnSync } from "node:child_process"
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { validateContract, type TaskContract } from "../contract.ts"
import type { ChatMessage, StandaloneConfig, WorkspaceBaseline } from "./types.ts"

export interface PlanSnapshot {
  readonly gitHead: string | null
  readonly files: Readonly<Record<string, string | null>>
}

export interface PlanNode {
  readonly id: string
  readonly title: string
  readonly owner: string
  readonly dependsOn: readonly string[]
  readonly create: readonly string[]
  readonly edit: readonly string[]
  readonly instructions: readonly string[]
  readonly criteria: readonly string[]
  readonly checks: readonly {
    readonly id: string
    readonly criterion: string
    readonly kind: "command" | "manual"
    readonly value: string
  }[]
  readonly expected: readonly string[]
  readonly deliverables: readonly string[]
}

export interface PlanDraft {
  readonly version: 1
  readonly id: string
  readonly revision: number
  readonly mode: "direct" | "repair" | "feature" | "review"
  readonly objective: string
  readonly exclusions: readonly string[]
  readonly assumptions: readonly string[]
  readonly risks: readonly string[]
  readonly checkpoints: readonly string[]
  readonly budget: { readonly maxRequests: number }
  readonly snapshot: PlanSnapshot
  readonly contract: { readonly id: string; readonly revision: number }
  readonly nodes: readonly PlanNode[]
}

export interface PlanApproval {
  readonly id: string
  readonly revision: number
  readonly digest: string
  readonly reviewer: string
  readonly approvedAt: string
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

function safeRelative(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !path.isAbsolute(value) &&
    !/^[A-Za-z]:/.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git")
  )
}

function readSnapshotFile(workspace: string, relative: string): string | null {
  if (!safeRelative(relative)) throw new Error("Unsafe snapshot path")
  const parts = relative.split("/")
  let current = workspace
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
    if (stat.isSymbolicLink()) throw new Error("Snapshot path contains a symbolic link")
    if (index < parts.length - 1 && !stat.isDirectory())
      throw new Error("Snapshot parent is not a directory")
    if (index === parts.length - 1 && (!stat.isFile() || stat.size > 10 * 1024 * 1024)) {
      throw new Error("Snapshot target is not a bounded regular file")
    }
  }
  return hash(readFileSync(current))
}

export function capturePlanSnapshot(workspace: string, files: readonly string[]): PlanSnapshot {
  const root = realpathSync(workspace)
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    },
  })
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    },
  })
  if (
    head.error ||
    inside.error ||
    (inside.status === 0 && (head.status !== 0 || !/^[0-9a-f]{40,64}$/i.test(head.stdout.trim())))
  ) {
    throw new Error("Cannot capture Git baseline")
  }
  if (inside.status !== 0 && !/not a git repository/i.test(inside.stderr))
    throw new Error("Cannot inspect Git workspace")
  const entries: Record<string, string | null> = {}
  for (const file of [...new Set(files)].sort()) entries[file] = readSnapshotFile(root, file)
  return { gitHead: inside.status === 0 ? head.stdout.trim() : null, files: entries }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function words(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((part) => typeof part === "string" && part.trim() !== "")
  )
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

export function validatePlanDraft(
  value: unknown,
  requiredCriteria: readonly string[],
): { ok: boolean; issues: string[] } {
  const issues: string[] = []
  if (!object(value)) return { ok: false, issues: ["Plan must be an object"] }
  if (
    value.version !== 1 ||
    typeof value.id !== "string" ||
    !/^plan_[a-f0-9]{8,64}$/.test(value.id) ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 1 ||
    !["direct", "repair", "feature", "review"].includes(String(value.mode)) ||
    !nonempty(value.objective)
  )
    issues.push("Invalid plan identity")
  for (const key of ["exclusions", "assumptions", "risks", "checkpoints"]) {
    if (!words(value[key])) issues.push("Invalid " + key)
  }
  if (
    !object(value.budget) ||
    !Number.isSafeInteger(value.budget.maxRequests) ||
    Number(value.budget.maxRequests) < 1
  )
    issues.push("Invalid budget")
  if (
    !object(value.contract) ||
    !nonempty(value.contract.id) ||
    !Number.isSafeInteger(value.contract.revision) ||
    Number(value.contract.revision) < 1
  )
    issues.push("Invalid contract")
  const snapshot = value.snapshot
  if (
    !object(snapshot) ||
    !(
      snapshot.gitHead === null ||
      (typeof snapshot.gitHead === "string" && /^[a-f0-9]{40,64}$/i.test(snapshot.gitHead))
    ) ||
    !object(snapshot.files)
  ) {
    issues.push("Invalid snapshot")
  } else {
    for (const [file, digest] of Object.entries(snapshot.files)) {
      if (
        !safeRelative(file) ||
        !(digest === null || (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)))
      )
        issues.push("Invalid snapshot file")
    }
  }
  if (!Array.isArray(value.nodes) || value.nodes.length === 0)
    return { ok: false, issues: [...issues, "Plan needs nodes"] }
  const ids = new Set<string>()
  const dependencies = new Map<string, string[]>()
  const covered = new Set<string>()
  for (const node of value.nodes) {
    if (!object(node) || !nonempty(node.id) || !nonempty(node.title) || node.owner !== "main") {
      issues.push("Invalid node")
      continue
    }
    if (ids.has(node.id)) issues.push("Duplicate node")
    ids.add(node.id)
    for (const key of [
      "dependsOn",
      "create",
      "edit",
      "instructions",
      "criteria",
      "expected",
      "deliverables",
    ]) {
      if (!words(node[key])) issues.push("Invalid node " + key)
    }
    if (!Array.isArray(node.instructions) || node.instructions.length === 0)
      issues.push("Missing instructions")
    dependencies.set(node.id, words(node.dependsOn) ? node.dependsOn : [])
    for (const key of ["create", "edit"])
      if (words(node[key]))
        for (const file of node[key]) {
          if (
            !safeRelative(file) ||
            !object(snapshot) ||
            !object(snapshot.files) ||
            !Object.hasOwn(snapshot.files, file)
          )
            issues.push("Unbound file")
          else if ((key === "create") !== (snapshot.files[file] === null))
            issues.push("File state disagrees with planned operation")
        }
    if (!Array.isArray(node.checks)) {
      issues.push("Invalid checks")
      continue
    }
    const checks = new Set<string>()
    for (const check of node.checks) {
      if (
        !object(check) ||
        !nonempty(check.id) ||
        !nonempty(check.criterion) ||
        !nonempty(check.value) ||
        !["command", "manual"].includes(String(check.kind)) ||
        !words(node.criteria) ||
        !node.criteria.includes(check.criterion)
      ) {
        issues.push("Invalid check")
        continue
      }
      if (checks.has(check.id)) issues.push("Duplicate check")
      checks.add(check.id)
      covered.add(check.criterion)
    }
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(id: string): void {
    if (visiting.has(id)) {
      issues.push("Dependency cycle")
      return
    }
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of dependencies.get(id) ?? []) {
      if (!ids.has(dependency)) issues.push("Unknown dependency")
      else visit(dependency)
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of ids) visit(id)
  for (const criterion of requiredCriteria)
    if (!covered.has(criterion)) issues.push("Unbound criterion " + criterion)
  return { ok: issues.length === 0, issues }
}

function planFile(data: string, workspace: string, id: string, revision: number): string {
  if (!/^plan_[a-f0-9]{8,64}$/.test(id) || !Number.isSafeInteger(revision) || revision < 1)
    throw new Error("Invalid plan identity")
  return path.join(
    data,
    "plan-drafts",
    hash(realpathSync(workspace)),
    id + ".r" + revision + ".json",
  )
}

export function savePlanDraft(
  data: string,
  workspace: string,
  plan: PlanDraft,
  required: readonly string[],
): string {
  const valid = validatePlanDraft(plan, required)
  if (!valid.ok) throw new Error(valid.issues.join("; "))
  const file = planFile(data, workspace, plan.id, plan.revision)
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(plan) + "\n", { flag: "wx", mode: 0o600 })
  return file
}

export function loadPlan(data: string, workspace: string, id: string, revision: number): PlanDraft {
  return JSON.parse(readFileSync(planFile(data, workspace, id, revision), "utf8")) as PlanDraft
}

/**
 * Audit BW-093: load the stored contract approval for a plan revision. Throws when
 * no approval was ever recorded — callers selecting a plan for execution must
 * treat that as a hard stop, never as "run without the plan".
 */
export function loadPlanApproval(
  data: string,
  workspace: string,
  id: string,
  revision: number,
): ContractPlanApproval {
  const file = planFile(data, workspace, id, revision)
  return JSON.parse(readFileSync(file + ".contract-approval", "utf8")) as ContractPlanApproval
}

export interface PlanRejection {
  readonly id: string
  readonly revision: number
  readonly reviewer: string
  readonly rejectedAt: string
  readonly reason?: string
}

/** Persist an explicit rejection so the revision can never be dispatched. */
export function rejectPlanForContract(
  data: string,
  workspace: string,
  id: string,
  revision: number,
  reviewer: string,
  reason?: string,
): PlanRejection {
  if (!nonempty(reviewer)) throw new Error("Reviewer required")
  const file = planFile(data, workspace, id, revision)
  const rejection: PlanRejection = {
    id,
    revision,
    reviewer: reviewer.trim(),
    rejectedAt: new Date().toISOString(),
    ...(reason !== undefined && reason.trim() !== "" ? { reason: reason.trim() } : {}),
  }
  writeFileSync(file + ".contract-rejection", JSON.stringify(rejection) + "\n", {
    flag: "wx",
    mode: 0o600,
  })
  return rejection
}

export function loadPlanRejection(
  data: string,
  workspace: string,
  id: string,
  revision: number,
): PlanRejection | undefined {
  try {
    return JSON.parse(
      readFileSync(planFile(data, workspace, id, revision) + ".contract-rejection", "utf8"),
    ) as PlanRejection
  } catch {
    return undefined
  }
}

export interface ContractPlanApproval extends PlanApproval {
  readonly contractDigest: string
}

function contractCriteria(contract: TaskContract): string[] {
  const valid = validateContract(contract)
  if (!valid.ok || contract.approval !== "approved")
    throw new Error("Approved valid contract required")
  if (
    contract.assumptions?.some((item) => item.blocking && !item.resolved) ||
    contract.openQuestions?.some((item) => item.blocking && !item.resolved)
  ) {
    throw new Error("Contract has unresolved blocking items")
  }
  return contract.criteria
    .filter((item) => item.required && item.status !== "dropped")
    .map((item) => item.id)
}

export function approvePlanForContract(
  data: string,
  workspace: string,
  id: string,
  revision: number,
  reviewer: string,
  contract: TaskContract,
): ContractPlanApproval {
  const required = contractCriteria(contract)
  if (!nonempty(reviewer)) throw new Error("Reviewer required")
  const file = planFile(data, workspace, id, revision)
  const raw = readFileSync(file, "utf8")
  const plan = JSON.parse(raw) as PlanDraft
  if (plan.id !== id || plan.revision !== revision || !validatePlanDraft(plan, required).ok)
    throw new Error("Invalid plan")
  if (plan.contract.id !== contract.id || plan.contract.revision !== contract.revision)
    throw new Error("Contract mismatch")
  if (
    JSON.stringify(capturePlanSnapshot(workspace, Object.keys(plan.snapshot.files))) !==
    JSON.stringify(plan.snapshot)
  )
    throw new Error("Plan snapshot changed")
  const approval: ContractPlanApproval = {
    id,
    revision,
    digest: hash(raw),
    reviewer: reviewer.trim(),
    approvedAt: new Date().toISOString(),
    contractDigest: hash(JSON.stringify(contract)),
  }
  writeFileSync(file + ".contract-approval", JSON.stringify(approval) + "\n", {
    flag: "wx",
    mode: 0o600,
  })
  return approval
}

export function verifyPlanForContract(
  data: string,
  workspace: string,
  approval: ContractPlanApproval,
  contract: TaskContract,
): { ok: boolean; reason?: string } {
  try {
    const required = contractCriteria(contract)
    const file = planFile(data, workspace, approval.id, approval.revision)
    // Audit BW-093: a persisted rejection invalidates the revision outright.
    if (loadPlanRejection(data, workspace, approval.id, approval.revision) !== undefined) {
      throw new Error("Plan revision was rejected")
    }
    const stored = JSON.parse(
      readFileSync(file + ".contract-approval", "utf8"),
    ) as ContractPlanApproval
    if (
      JSON.stringify(stored) !== JSON.stringify(approval) ||
      !nonempty(stored.reviewer) ||
      approval.contractDigest !== hash(JSON.stringify(contract))
    )
      throw new Error("Contract approval changed")
    const raw = readFileSync(file, "utf8")
    const plan = JSON.parse(raw) as PlanDraft
    if (
      hash(raw) !== approval.digest ||
      plan.id !== approval.id ||
      plan.revision !== approval.revision ||
      !validatePlanDraft(plan, required).ok
    )
      throw new Error("Plan changed")
    if (plan.contract.id !== contract.id || plan.contract.revision !== contract.revision)
      throw new Error("Contract changed")
    if (
      JSON.stringify(capturePlanSnapshot(workspace, Object.keys(plan.snapshot.files))) !==
      JSON.stringify(plan.snapshot)
    )
      throw new Error("Workspace changed")
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export function planScopePaths(plan: PlanDraft): {
  readonly createPaths: readonly string[]
  readonly editPaths: readonly string[]
  readonly allPaths: readonly string[]
} {
  const createPaths = plan.nodes.flatMap((node) => node.create)
  const editPaths = plan.nodes.flatMap((node) => node.edit)
  return {
    createPaths,
    editPaths,
    allPaths: [...new Set([...createPaths, ...editPaths])],
  }
}

export function renderPlanSummary(plan: PlanDraft): string {
  const { createPaths, editPaths } = planScopePaths(plan)
  const lines = [
    `Plan ${plan.id} r${plan.revision} (${plan.mode}): ${plan.objective}`,
    `Budget: max ${plan.budget.maxRequests} provider requests`,
    `Files create: ${createPaths.length > 0 ? createPaths.join(", ") : "(none)"}`,
    `Files edit:   ${editPaths.length > 0 ? editPaths.join(", ") : "(none)"}`,
  ]
  if (plan.exclusions.length > 0) lines.push(`Exclusions: ${plan.exclusions.join(", ")}`)
  if (plan.assumptions.length > 0) lines.push(`Assumptions: ${plan.assumptions.join(", ")}`)
  if (plan.risks.length > 0) lines.push(`Risks: ${plan.risks.join(", ")}`)
  if (plan.checkpoints.length > 0) lines.push(`Checkpoints: ${plan.checkpoints.join(", ")}`)
  for (const node of plan.nodes) {
    const deps = node.dependsOn.length > 0 ? ` after ${node.dependsOn.join(", ")}` : ""
    lines.push(`  - ${node.id} (${node.owner}): ${node.title}${deps}`)
    for (const instruction of node.instructions) {
      lines.push(`    • ${instruction}`)
    }
    for (const check of node.checks) {
      lines.push(`    check ${check.id} [${check.kind}] ${check.criterion}: ${check.value}`)
    }
  }
  return lines.join("\n")
}

export interface DraftPlanOptions {
  readonly config: StandaloneConfig
  readonly complete: (req: {
    readonly config: StandaloneConfig
    readonly messages: readonly ChatMessage[]
    readonly tools: readonly []
    readonly env?: NodeJS.ProcessEnv
    readonly maxOutputTokens?: number
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }) => Promise<{ readonly text: string }>
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly maxOutputTokens?: number
  readonly planId?: string
  readonly revision?: number
}

const PLAN_SYSTEM_PROMPT = [
  "You draft an implementation plan for a coding CLI. Reply with ONE JSON object and nothing else.",
  "Schema: {mode:'direct'|'repair'|'feature'|'review',objective,exclusions[],assumptions[],risks[],checkpoints[],budget:{maxRequests},nodes:[{id,title,owner:'main',dependsOn[],create[],edit[],instructions[],criteria[],checks:[{id,criterion,kind:'command'|'manual',value}],expected[],deliverables[]}]}",
  "Rules: owner must be 'main'. Every required criterion named in the contract must be covered by at least one check. Command checks name the exact command and arguments. Manual checks describe the human observation. File paths are repo-relative. A bug fix should begin with a reproduction step. Keep simple tasks to one node.",
].join("\n")

/**
 * Ask the provider for a read-only plan draft (no tools). The draft is validated against the
 * approved contract's required criteria and the captured snapshot; an invalid draft throws
 * and nothing is persisted. The planner never grants itself approval.
 */
export async function draftPlan(
  prompt: string,
  baseline: WorkspaceBaseline,
  workspace: string,
  contract: TaskContract | undefined,
  files: readonly string[],
  options: DraftPlanOptions,
): Promise<PlanDraft> {
  const requiredCriteria = contract
    ? contract.criteria
        .filter((item) => item.required && item.status !== "dropped")
        .map((item) => item.id)
    : []
  const snapshot = capturePlanSnapshot(workspace, files)
  const userContent = [
    `<request>\n${prompt.slice(0, 4000)}\n</request>`,
    `<baseline gitHead="${baseline.gitHead ?? "none"}" mode="${baseline.mode}" dirty="${baseline.dirtyFiles.length}">`,
    `dirty files: ${baseline.dirtyFiles.slice(0, 20).join(", ") || "(clean)"}`,
    "</baseline>",
    contract
      ? `<contract id="${contract.id}" revision="${contract.revision}" approval="${contract.approval}">\nobjective: ${contract.objective}\nrequired criteria: ${requiredCriteria.join(", ") || "(none)"}\nallowedPaths: ${contract.allowedPaths.join(", ") || "(none)"}\n</contract>`
      : "<contract>(none)</contract>",
    `Files in scope for the snapshot: ${files.join(", ") || "(none)"}`,
  ].join("\n")
  const messages: readonly ChatMessage[] = [
    { role: "system", content: PLAN_SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ]
  const completion = await options.complete({
    config: options.config,
    messages,
    tools: [],
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    maxOutputTokens: options.maxOutputTokens ?? 4096,
    timeoutMs: options.timeoutMs ?? 60_000,
  })
  const text = completion.text
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start === -1 || end <= start) throw new Error("Planner returned no JSON plan")
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new Error("Planner returned malformed JSON")
  }
  if (!object(parsed)) throw new Error("Planner returned a non-object plan")
  const planId =
    options.planId ?? `plan_${randomBytes(4).toString("hex")}${randomBytes(2).toString("hex")}`
  const draft: PlanDraft = {
    version: 1,
    id: planId,
    revision: options.revision ?? 1,
    mode: (["direct", "repair", "feature", "review"].includes(String(parsed["mode"]))
      ? parsed["mode"]
      : "direct") as PlanDraft["mode"],
    objective: typeof parsed["objective"] === "string" ? parsed["objective"] : prompt,
    exclusions: words(parsed["exclusions"]) ? parsed["exclusions"] : [],
    assumptions: words(parsed["assumptions"]) ? parsed["assumptions"] : [],
    risks: words(parsed["risks"]) ? parsed["risks"] : [],
    checkpoints: words(parsed["checkpoints"]) ? parsed["checkpoints"] : [],
    budget: {
      maxRequests:
        object(parsed["budget"]) &&
        Number.isSafeInteger(parsed["budget"]["maxRequests"]) &&
        Number(parsed["budget"]["maxRequests"]) >= 1
          ? Number(parsed["budget"]["maxRequests"])
          : 150,
    },
    snapshot,
    contract: contract
      ? { id: contract.id, revision: contract.revision }
      : { id: "ctr_unbound", revision: 1 },
    nodes: Array.isArray(parsed["nodes"]) ? (parsed["nodes"] as PlanDraft["nodes"]) : [],
  }
  const valid = validatePlanDraft(draft, requiredCriteria)
  if (!valid.ok) throw new Error(`Invalid plan draft: ${valid.issues.join("; ")}`)
  return draft
}
