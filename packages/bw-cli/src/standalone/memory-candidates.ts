/**
 * Candidate memory extraction (BW-022).
 *
 * Extraction is deliberately incapable of committing: `extractMemoryCandidates` takes conversation
 * material and returns candidates, never a store. A durable entry can only appear through
 * `commitCandidate`, which requires an explicit approval and at least one piece of evidence.
 *
 * Every candidate carries its type (the taxonomy from `memory.ts`) and at least one source. A
 * proposal with no source is dropped rather than presented as knowledge.
 */

import {
  MEMORY_KINDS,
  addMemory,
  setMemoryTrust,
  type MemoryKind,
  type MemoryProvenance,
  type MemoryRecord,
  type MemoryStore,
} from "./memory.ts"

export type MemorySourceKind = "file" | "command" | "message" | "test"

export interface MemorySource {
  readonly kind: MemorySourceKind
  /** Repo-relative path, the command text, or the assistant message reference. */
  readonly ref: string
  /** Digest of the source content at capture time, when one is available. */
  readonly digest?: string
  readonly exitCode?: number
}

export interface MemoryCandidate {
  readonly kind: MemoryKind
  readonly subject: string
  readonly content: string
  readonly sources: readonly MemorySource[]
  readonly proposedAt: string
  /** R3-006: an expiry proposed with the candidate survives review and commit. */
  readonly expiresAt?: string
}

export interface ToolObservation {
  readonly callId: string
  readonly name: string
  /** Command text or path the tool acted on. */
  readonly target?: string
  readonly ok: boolean
  readonly output: string
  readonly exitCode?: number
}

export interface ExtractionInput {
  readonly tools?: readonly ToolObservation[]
  readonly assistantText?: string
  /**
   * R3-007/BW-022: commands of a COMPLETED run (all exit 0). Successful work
   * becomes one review-only procedure candidate whose sources are the actual
   * commands — never trust, never store-direct.
   */
  readonly completedCommands?: readonly string[]
  readonly now?: string
}

const PROPOSAL = /<memory\s+kind="([a-z]+)"\s+subject="([^"]+)"\s*>([\s\S]*?)<\/memory>/g

const DIRECTIVE = /^(?:Always|Never|Prefer|Use)\b[^.!?\n]{8,160}[.!]?$/gm

/** A short, stable subject derived from a directive sentence. */
function slugSubject(sentence: string): string {
  return sentence
    .toLowerCase()
    .replace(/^(always|never|prefer|use)\s+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 4)
    .join("-")
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? ""
  ).slice(0, 200)
}

/**
 * Extract candidates from one turn.
 *
 * Three conservative sources, in order: explicit `<memory>` proposals, failure observations from
 * tool results, and first-person directives ("Always …", "Never …"). Anything without a source is
 * discarded, so a candidate always answers "where did this come from?".
 */
export function extractMemoryCandidates(input: ExtractionInput): MemoryCandidate[] {
  const now = input.now ?? new Date().toISOString()
  const candidates: MemoryCandidate[] = []

  const text = input.assistantText ?? ""
  for (const match of text.matchAll(PROPOSAL)) {
    const kind = match[1]!
    const subject = match[2]!.trim()
    const content = match[3]!.trim()
    if (!(MEMORY_KINDS as readonly string[]).includes(kind)) continue
    if (subject === "" || content === "") continue
    candidates.push({
      kind: kind as MemoryKind,
      subject,
      content,
      sources: [{ kind: "message", ref: "assistant" }],
      proposedAt: now,
    })
  }

  for (const directive of text.match(DIRECTIVE) ?? []) {
    const sentence = directive.trim()
    const subject = slugSubject(sentence)
    if (subject === "") continue
    candidates.push({
      kind: "convention",
      subject,
      content: sentence,
      sources: [{ kind: "message", ref: "assistant" }],
      proposedAt: now,
    })
  }

  // R3-007/BW-022 successful-work extraction: a completed run's verified
  // command sequence is a procedure candidate with real sources.
  if (input.completedCommands !== undefined && input.completedCommands.length > 0) {
    candidates.push({
      kind: "command",
      subject: "completed-run-procedure",
      content: `Verified commands from a completed run: ${input.completedCommands.join("; ")}`,
      sources: input.completedCommands.map((command) => ({
        kind: "command" as const,
        ref: command,
        exitCode: 0,
      })),
      proposedAt: now,
    })
  }

  for (const tool of input.tools ?? []) {
    if (tool.ok) continue
    const line = firstLine(tool.output)
    if (line === "") continue
    const target = tool.target ?? tool.name
    candidates.push({
      kind: "gotcha",
      subject: slugSubject(target).slice(0, 48) || tool.name,
      content: `${target} fails: ${line}`,
      sources: [
        {
          kind: tool.name === "run_command" ? "command" : "file",
          ref: target,
          ...(tool.exitCode === undefined ? {} : { exitCode: tool.exitCode }),
        },
      ],
      proposedAt: now,
    })
  }

  // Merge duplicates by (kind, subject): the candidate is one claim, its sources accumulate.
  const merged = new Map<string, MemoryCandidate>()
  for (const candidate of candidates) {
    const key = `${candidate.kind}\u0000${candidate.subject}`
    const existing = merged.get(key)
    if (existing === undefined) {
      merged.set(key, candidate)
      continue
    }
    merged.set(key, {
      ...existing,
      sources: [...existing.sources, ...candidate.sources],
    })
  }
  return [...merged.values()].filter((candidate) => candidate.sources.length > 0)
}

export interface CommitOptions {
  readonly scope: string
  readonly provenance: MemoryProvenance
  /** Who approved it — a review action, never the extractor. */
  readonly approvedBy: string
  readonly evidence: readonly string[]
  readonly now?: string
  /** R3-006: expiry carried from the reviewed candidate into the record. */
  readonly expiresAt?: string
}

/**
 * Turn an approved candidate into durable memory.
 *
 * Refuses without approval or evidence: this is the only path from candidate to store, and it is
 * the review gate, not the extractor.
 */
export function commitCandidate(
  store: MemoryStore,
  candidate: MemoryCandidate,
  options: CommitOptions,
): {
  readonly store: MemoryStore
  readonly record: MemoryRecord
  readonly conflict: boolean
  readonly auditEvents: readonly import("./memory.ts").MemoryAuditEvent[]
} {
  if (candidate.sources.length === 0) {
    throw new Error("candidate has no sources and cannot be committed")
  }
  if (options.approvedBy.trim() === "") {
    throw new Error("candidate commit requires an approver")
  }
  if (options.evidence.length === 0) {
    throw new Error("candidate commit requires evidence")
  }
  const added = addMemory(store, {
    kind: candidate.kind,
    scope: options.scope,
    subject: candidate.subject,
    content: candidate.content,
    provenance: options.provenance,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.expiresAt === undefined && candidate.expiresAt === undefined
      ? {}
      : { expiresAt: options.expiresAt ?? candidate.expiresAt! }),
  })
  const reviewed = setMemoryTrust(added.store, added.record.id, "reviewed")
  const record = reviewed.memories.find((memory) => memory.id === added.record.id)!
  return { store: reviewed, record, conflict: added.conflict, auditEvents: added.auditEvents }
}
