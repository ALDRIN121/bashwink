/** Opt-in disposable #134 experiment. Does not modify default profiles or production budgets. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { verifyText, type EvidenceEntry } from "../../../bw-evidence/src/recorder.ts"
import { paths, type Paths } from "../paths.ts"
import { parseStandaloneLimits, runTask, type TaskLoopDeps } from "./task-loop.ts"
import type { TaskBudgets } from "./types.ts"
import { createResponsesAdapter } from "./siwc-responses.ts"
import type { ProofHTTPOptions } from "./siwc-http.ts"

interface PolicyOptions {
  readonly acceptNoHardOutputCap?: boolean
  readonly budgets?: Partial<TaskBudgets>
  readonly env?: NodeJS.ProcessEnv
}
export function validateProofPolicy(options: PolicyOptions) {
  const env = options.env ?? process.env
  if (
    options.budgets?.maxOutputTokens !== undefined ||
    options.budgets?.maxTotalTokens !== undefined ||
    ["BASHWINK_MAX_OUTPUT_TOKENS", "BASHWINK_MAX_TOTAL_TOKENS", "BASHWINK_MAX_TOKENS"].some(
      (name) => env[name] !== undefined,
    )
  )
    throw new Error(
      "ChatGPT preview cannot honor a hard output cap (including a total-token-derived cap); proof refused",
    )
  if (options.acceptNoHardOutputCap !== true)
    throw new Error("An explicit proof-only no-hard-output-cap policy is required")
  const limits = parseStandaloneLimits(env)
  for (const [key, value] of Object.entries(options.budgets ?? {}))
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) ||
        value < (key === "maxTransientRetries" || key === "maxGuardianRequests" ? 0 : 1))
    )
      throw new Error("Invalid proof budget integer")
  return {
    ...options.budgets,
    // Honor smaller caller/env limits; never exceed the small proof's own request/time bounds.
    maxRequests: Math.min(
      3,
      options.budgets?.maxRequests ?? 3,
      env["BASHWINK_MAX_REQUESTS"] ? (limits.requests ?? 3) : 3,
    ),
    maxElapsedMs: Math.min(
      120_000,
      options.budgets?.maxElapsedMs ?? 120_000,
      env["BASHWINK_MAX_TIME_MS"] ? (limits.timeMs ?? 120_000) : 120_000,
    ),
    maxToolCalls: 1,
    maxToolCallsPerResponse: 1,
    maxTransientRetries: 0,
  }
}
type ProofResult = Awaited<ReturnType<typeof runTask>>

// Assess the disposable proof separately from the task loop's broader claimStatus.
export function assessProof(result: ProofResult, workspace: string, evidenceFile: string) {
  const fail = (proofReason: string) => ({ proofSuccess: false, proofReason })
  if (result.outcome !== "completed") return fail("task_incomplete")
  const edits = (result.actions ?? []).filter((action) => action.tool === "edit_file")
  if (edits.length === 0) return fail("no_edit_requested")
  if (edits.length !== 1) return fail("unexpected_edit_count")
  const edit = edits[0]!
  if (edit.decision === "deny") return fail("edit_declined")
  if (edit.decision !== "approve" || edit.approvalSource !== "user" || edit.target !== "proof.txt")
    return fail("edit_not_approved")
  try {
    const file = path.join(workspace, "proof.txt")
    if (!lstatSync(file).isFile() || readFileSync(file, "utf8") !== "after\n")
      return fail("unexpected_file_contents")
    const text = readFileSync(evidenceFile, "utf8")
    const chain = verifyText(text)
    const binding = result.proofPack?.binding
    if (
      !chain.ok ||
      !binding ||
      chain.entries !== binding.anchorSeq ||
      chain.head !== binding.anchorHash
    )
      return fail("invalid_evidence")
    const entries = text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as EvidenceEntry)
    const boot = entries[0]
    const before = entries.find(
      (entry) =>
        entry.phase === "before" &&
        entry.call.id === edit.callId &&
        entry.call.tool === "edit_file" &&
        entry.call.sessionID === result.runId,
    )
    const after = entries.find(
      (entry) => entry.seq === edit.evidenceSeq && entry.hash === edit.evidenceHash,
    )
    const input = before?.payload.input as Record<string, unknown> | undefined
    if (
      boot?.phase !== "boot" ||
      boot.call.id !== `boot_${result.runId}` ||
      input?.["path"] !== "proof.txt" ||
      input["oldText"] !== "before\n" ||
      input["newText"] !== "after\n" ||
      !after ||
      after.phase !== "after" ||
      after.call.id !== edit.callId ||
      after.call.tool !== "edit_file" ||
      after.call.sessionID !== result.runId ||
      after.payload.status !== "completed" ||
      after.payload.output !== "Updated proof.txt"
    )
      return fail("invalid_evidence")
  } catch {
    return fail("invalid_evidence_or_file")
  }
  return { proofSuccess: true, proofReason: "verified_edit" }
}

interface ProofTaskOptions extends PolicyOptions, ProofHTTPOptions {
  readonly workspace: string
  readonly paths: Paths
  readonly model: string
  readonly getAccessToken: () => string
  readonly confirmAction: TaskLoopDeps["confirmAction"]
}
export async function runProofTask(options: ProofTaskOptions) {
  const budgets = validateProofPolicy(options) // before credentials or network
  const workspace = realpathSync(options.workspace)
  const relative = path.relative(realpathSync(process.env["TMPDIR"] ?? tmpdir()), workspace)
  if (
    !relative ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    readdirSync(workspace).join(",") !== "proof.txt" ||
    !lstatSync(path.join(workspace, "proof.txt")).isFile() ||
    readFileSync(path.join(workspace, "proof.txt"), "utf8") !== "before\n"
  )
    throw new Error(
      "Proof requires a fresh temporary workspace containing only the synthetic proof.txt fixture",
    )
  const root = path.dirname(workspace)
  const profile = path.join(root, "profile")
  // The caller may reach the workspace through a link (macOS: /var -> /private/var). Accept the
  // sibling profile under either spelling, but only when both name the same real directory.
  const callerRoot = path.dirname(path.resolve(options.workspace))
  const sameRoot = realpathSync(callerRoot) === root
  const allowed = [root, ...(sameRoot && callerRoot !== root ? [callerRoot] : [])].map((dir) =>
    paths({ BASHWINK_HOME: path.join(dir, "profile") }),
  )
  if (
    !path.basename(root).startsWith("bw-siwc-") ||
    existsSync(profile) ||
    !allowed.some((expected) =>
      Object.entries(expected).every(([key, value]) => options.paths[key as keyof Paths] === value),
    )
  )
    throw new Error(
      "Proof requires a new isolated sibling profile; never use an existing Bashwink profile",
    )
  const completeImpl = createResponsesAdapter(options.getAccessToken, options)
  const result = await runTask(
    {
      workspace,
      trusted: true,
      permissionMode: "manual",
      ...(options.signal ? { signal: options.signal } : {}),
      prompt:
        "In this disposable proof workspace only, request edit_file exactly once: path proof.txt, oldText before followed by a newline, newText after followed by a newline. Do not use any other tool or propose checks. After the tool result, report the observed result and explicitly say no verification commands were run. Never claim verification.",
      config: {
        version: 1,
        endpointType: "hosted",
        baseURL: "https://api.openai.com/v1",
        model: options.model,
        credential: { kind: "none" },
        updatedAt: new Date().toISOString(),
      },
      budgets,
    },
    {
      paths: options.paths,
      env: options.env ?? process.env,
      completeImpl,
      // Normal manual edit approval, prepared diff, ScopeFence and recorder all remain in runTask.
      confirmAction: options.confirmAction,
      requestWorkspaceTrust: async (req) => {
        const decision = await options.confirmAction(req)
        return decision === true || decision === "once" ? "once" : "reject"
      },
    },
  )
  return {
    ...result,
    ...assessProof(result, workspace, path.join(options.paths.evidence, "evidence.jsonl")),
  }
}
