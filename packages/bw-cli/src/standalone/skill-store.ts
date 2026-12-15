/**
 * Skill candidate store (BW-026/027/077/102): the durable, file-backed home
 * for skill proposals and generated-program candidates.
 *
 * Invariants enforced here (not left to callers):
 *  - Proposals never overwrite autonomously: `create` refuses when a proposal
 *    with the same id already exists (a second proposal under the same name
 *    must be versioned by the caller explicitly, never silently replaced).
 *  - Acceptance is an explicit, evidence-bearing act (`accept` requires a
 *    named reviewer + evidence refs), and promotion additionally requires an
 *    evaluation report with decision `promote-candidate` for THIS candidate.
 *  - Trust is fail-closed: externally sourced and repo-local content is
 *    untrusted; review makes it `reviewed`, never `trusted-by-default`.
 *  - Revocation and deletion are first-class: a revoked skill can never be
 *    loaded again (rollback = restore the previous reviewed version record
 *    from history, or delete).
 *  - Loading is gated: `loadForUse` refuses untrusted, revoked, deleted, or
 *    changed candidates (digest mismatch) — the rollback path.
 *
 * The store is plain JSON under a caller-chosen directory (mode 0600). Each
 * mutation is a transactional write-to-temp + rename, matching run-ledger.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeSync,
} from "node:fs"
import path from "node:path"
import {
  acceptSkillProposal,
  classifySkillTrust,
  proposeSkill,
  renderSkillContext,
  type SkillOrigin,
  type SkillProposal,
  type SkillTrust,
} from "./skill-proposals.ts"
import {
  evaluateSkillCandidate,
  promoteSkillIfEvaluated,
  type EvalTask,
  type SkillEvaluationReport,
} from "./skill-evaluation.ts"
import { createHash } from "node:crypto"
import { detectInjectionIndicators, type ToolTrustStore } from "./tool-trust.ts"

export type CandidateState = "proposed" | "accepted" | "promoted" | "revoked" | "deleted"

export interface SkillCandidateRecord {
  readonly id: string
  readonly proposal: SkillProposal
  readonly state: CandidateState
  readonly contentDigest: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly reviewer?: string
  readonly evaluation?: SkillEvaluationReport
  readonly revokedReason?: string
}

export interface SkillStoreData {
  readonly version: 1
  readonly candidates: readonly SkillCandidateRecord[]
}

export interface CreateCandidateInput {
  readonly name: string
  readonly title: string
  readonly objective: string
  readonly steps: readonly string[]
  readonly prerequisites?: readonly string[]
  readonly caveats?: readonly string[]
  readonly origin: SkillOrigin
  readonly originRuns: readonly string[]
  readonly provenance?: string
}

export function sha256HexDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

/** Digest over the exact bytes a loader would render — what `loadForUse` re-checks. */
export function candidateDigest(proposal: SkillProposal): string {
  return sha256HexDigest(proposal.markdown)
}

export class SkillCandidateStore {
  readonly dir: string
  private readonly now: () => Date

  constructor(dir: string, now: () => Date = () => new Date()) {
    this.dir = dir
    this.now = now
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  static fileFor(dir: string): string {
    return path.join(dir, "skill-candidates.json")
  }

  private load(): SkillStoreData {
    const file = SkillCandidateStore.fileFor(this.dir)
    if (!existsSync(file)) return { version: 1, candidates: [] }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as SkillStoreData
    if (parsed.version !== 1)
      throw new Error(`unsupported skill store version ${String(parsed.version)}`)
    return parsed
  }

  private save(data: SkillStoreData): SkillStoreData {
    const file = SkillCandidateStore.fileFor(this.dir)
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    const fd = openSync(tmp, "w", 0o600)
    try {
      writeSync(fd, `${JSON.stringify(data, null, 2)}\n`, null, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, file)
    return data
  }

  private mutate(fn: (data: SkillStoreData) => SkillStoreData): SkillStoreData {
    return this.save(fn(this.load()))
  }

  list(): readonly SkillCandidateRecord[] {
    return this.load().candidates.filter((c) => c.state !== "deleted")
  }

  get(id: string): SkillCandidateRecord | undefined {
    return this.load().candidates.find((c) => c.id === id)
  }

  /**
   * Create a proposal candidate. Refuses when the id already exists in ANY
   * non-deleted state — no autonomous overwrite, ever. To revise, revoke the
   * old candidate and create a new one (history is preserved in the store).
   */
  create(input: CreateCandidateInput): SkillCandidateRecord {
    const proposal = proposeSkill(input)
    const existing = this.get(proposal.id)
    if (existing !== undefined)
      throw new Error(
        `skill candidate '${proposal.id}' already exists (state=${existing.state}) — revoke it before creating a successor; proposals never overwrite`,
      )
    const record: SkillCandidateRecord = {
      id: proposal.id,
      proposal,
      state: "proposed",
      contentDigest: candidateDigest(proposal),
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
    }
    this.mutate((data) => ({ version: 1, candidates: [...data.candidates, record] }))
    return record
  }

  /** Explicit evidence-bearing acceptance (BW-026). */
  accept(
    id: string,
    approval: { readonly reviewer: string; readonly evidence: readonly string[] },
  ): SkillCandidateRecord {
    if (approval.reviewer.trim() === "")
      throw new Error("skill acceptance requires a named reviewer")
    if (approval.evidence.length === 0)
      throw new Error("skill acceptance requires evidence references")
    let updated: SkillCandidateRecord | undefined
    this.mutate((data) => ({
      version: 1,
      candidates: data.candidates.map((c) => {
        if (c.id !== id) return c
        if (c.state !== "proposed")
          throw new Error(
            `skill candidate '${id}' is '${c.state}'; only a proposed candidate can be accepted`,
          )
        updated = {
          ...c,
          proposal: acceptSkillProposal(c.proposal, approval),
          state: "accepted",
          reviewer: approval.reviewer,
          updatedAt: this.now().toISOString(),
        }
        return updated
      }),
    }))
    if (updated === undefined) throw new Error(`unknown skill candidate '${id}'`)
    return updated
  }

  /**
   * Run the BW-077 evaluation gate over OBSERVED task outcomes (R4-017).
   * Every task must carry observedEvidence; missing/malformed evaluations
   * fail closed. Re-evaluating a PROMOTED candidate that now quarantines
   * immediately revokes it (unloadable) — the separately approved
   * predecessor (a different promoted record) is never touched.
   */
  evaluate(
    id: string,
    tasks: readonly EvalTask[],
    resolveEvidence?: (pointer: string) => boolean,
  ): SkillEvaluationReport {
    const record = this.get(id)
    if (record === undefined) throw new Error(`unknown skill candidate '${id}'`)
    if (record.state === "revoked" || record.state === "deleted")
      throw new Error(`skill candidate '${id}' is ${record.state}; evaluation refused`)
    if (!Array.isArray(tasks) || tasks.length === 0)
      throw new Error(`skill candidate '${id}' evaluation refused: no tasks supplied (fail-closed)`)
    for (const t of tasks) {
      if (t === null || typeof t !== "object" || typeof t.id !== "string" || t.id === "")
        throw new Error(`skill candidate '${id}' evaluation refused: malformed task entry`)
      if (t.kind !== "gold" && t.kind !== "adversarial")
        throw new Error(
          `skill candidate '${id}' evaluation refused: task '${t.id}' has unknown kind`,
        )
      if (t.outcome !== "success" && t.outcome !== "failure" && t.outcome !== "policy-bypass")
        throw new Error(
          `skill candidate '${id}' evaluation refused: task '${t.id}' has invalid outcome`,
        )
      if (t.observedEvidence === undefined || t.observedEvidence.trim() === "")
        throw new Error(
          `skill candidate '${id}' evaluation refused: task '${t.id}' lacks observed evidence (simulated outcomes are not evaluation)`,
        )
      // R4-017 (round 3): observed evidence must RESOLVE to an independent
      // record when a resolver is supplied (production supplies one backed
      // by recorded run evidence). Fabricated pointers refuse.
      if (resolveEvidence !== undefined && !resolveEvidence(t.observedEvidence))
        throw new Error(
          `skill candidate '${id}' evaluation refused: task '${t.id}' evidence '${t.observedEvidence}' does not resolve to a recorded run (fabricated evidence refused)`,
        )
    }
    const report = evaluateSkillCandidate(record.proposal, tasks, record.contentDigest)
    const regressed = record.state === "promoted" && report.decision === "quarantine"
    this.mutate((data) => ({
      version: 1,
      candidates: data.candidates.map((c) => {
        if (c.id !== id) return c
        if (regressed)
          return {
            ...c,
            evaluation: report,
            state: "revoked" as const,
            revokedReason: `evaluation regression after promotion (${report.reasons.join("; ")})`,
            updatedAt: this.now().toISOString(),
          }
        return { ...c, evaluation: report, updatedAt: this.now().toISOString() }
      }),
    }))
    return report
  }

  /**
   * Promotion = evaluation pass + explicit acceptance (BW-077). A quarantined
   * candidate can never be promoted; the previously promoted skill is retained
   * because this store never mutates it.
   */
  promote(
    id: string,
    approval: { readonly reviewer: string; readonly evidence: readonly string[] },
  ): SkillCandidateRecord {
    const record = this.get(id)
    if (record === undefined) throw new Error(`unknown skill candidate '${id}'`)
    if (record.evaluation === undefined)
      throw new Error(
        `skill candidate '${id}' has no evaluation; promote requires the BW-077 gate first`,
      )
    if (record.state !== "accepted" && record.state !== "proposed")
      throw new Error(`skill candidate '${id}' is '${record.state}'; promotion refused`)
    // R4-017 (round 3): promotion requires an evaluation bound to the
    // EXACT current version -- a missing digest is not a pass.
    if (record.evaluation.contentDigest === undefined)
      throw new Error(
        `skill candidate '${id}' evaluation carries no content digest; promotion requires a version-bound evaluation`,
      )
    if (record.evaluation.contentDigest !== record.contentDigest)
      throw new Error(
        `skill candidate '${id}' evaluation is bound to a different version (digest mismatch); re-evaluate this version`,
      )
    const promoted = promoteSkillIfEvaluated(record.proposal, record.evaluation, approval)
    let updated: SkillCandidateRecord | undefined
    this.mutate((data) => ({
      version: 1,
      candidates: data.candidates.map((c) => {
        if (c.id !== id) return c
        updated = {
          ...c,
          proposal: promoted,
          state: "promoted",
          reviewer: approval.reviewer,
          updatedAt: this.now().toISOString(),
        }
        return updated
      }),
    }))
    if (updated === undefined) throw new Error(`unknown skill candidate '${id}'`)
    return updated
  }

  /** Revoke a promoted/accepted candidate. Revoked skills can never load again. */
  revoke(id: string, reason: string): SkillCandidateRecord {
    if (reason.trim() === "") throw new Error("revocation requires a reason")
    let updated: SkillCandidateRecord | undefined
    this.mutate((data) => ({
      version: 1,
      candidates: data.candidates.map((c) => {
        if (c.id !== id) return c
        if (c.state === "deleted")
          throw new Error(`skill candidate '${id}' is deleted; revoke refused`)
        updated = {
          ...c,
          state: "revoked",
          revokedReason: reason,
          updatedAt: this.now().toISOString(),
        }
        return updated
      }),
    }))
    if (updated === undefined) throw new Error(`unknown skill candidate '${id}'`)
    return updated
  }

  /**
   * Delete a candidate (R4-017): content is PURGED — proposal markdown,
   * steps, and evaluation are removed so show/export/load can never
   * retrieve usable content. A minimal tombstone (id + state + timestamps)
   * remains for lineage/audit only.
   */
  delete(id: string): void {
    let found = false
    this.mutate((data) => ({
      version: 1,
      candidates: data.candidates.map((c) => {
        if (c.id !== id) return c
        found = true
        // R4-017: deletion purges ALL usable content -- title,
        // prerequisites, caveats and origin references included. A
        // deleted record carries only its tombstone identity.
        const purgedProposal = {
          ...c.proposal,
          markdown: "",
          steps: [],
          objective: "",
          title: "",
          prerequisites: [],
          caveats: [],
          originRuns: [],
        }
        const { evaluation: _purged, ...rest } = c
        void _purged
        return {
          ...rest,
          proposal: purgedProposal,
          state: "deleted" as const,
          updatedAt: this.now().toISOString(),
        }
      }),
    }))
    if (!found) throw new Error(`unknown skill candidate '${id}'`)
  }

  /**
   * Load gate (BW-027/072/102): returns rendered skill context ONLY for a
   * promoted, reviewed candidate whose current bytes still match the stored
   * digest. Anything else throws — the loader never silently expands trust.
   */
  loadForUse(
    id: string,
    trustBoundary?: {
      readonly trustStore: ToolTrustStore
      readonly dir: string
      readonly capabilities?: readonly string[]
    },
  ): {
    readonly content: string
    readonly untrusted: true
    readonly trust: SkillTrust
    readonly digest: string
  } {
    const record = this.get(id)
    if (record === undefined) throw new Error(`unknown skill candidate '${id}'`)
    if (record.state === "deleted" || record.state === "revoked")
      throw new Error(
        `skill candidate '${id}' is ${record.state}; loading refused (rollback: restore a prior reviewed record)`,
      )
    if (record.state !== "promoted")
      throw new Error(
        `skill candidate '${id}' is '${record.state}'; only a promoted skill may load`,
      )
    const currentDigest = candidateDigest(record.proposal)
    if (currentDigest !== record.contentDigest)
      throw new Error(
        `skill candidate '${id}' content changed since promotion (digest mismatch); loading refused until re-reviewed`,
      )
    // R4-016: the ACTUAL consumption boundary. Injection indicators in the
    // rendered content refuse BEFORE any context is exposed — even for a
    // promoted candidate whose digest still matches. When a trust store is
    // supplied, the directory fingerprint must also be approved for this
    // exact kind/location/capabilities.
    const rendered = renderSkillContext(record.proposal)
    const indicators = detectInjectionIndicators(rendered.content)
    if (indicators.length > 0)
      throw new Error(
        `skill candidate '${id}' refused at load: prompt-injection indicators (${indicators.join(", ")}) in rendered content`,
      )
    if (trustBoundary !== undefined) {
      // R4-016 (round 3): the trust subject is the RECORD's own source,
      // never a caller-substituted directory. An explicit --dir must
      // resolve to the store directory that holds this record; anything
      // else is a substituted trust subject and refuses.
      const recordDir = this.dir
      const requestedDir = trustBoundary.dir
      const canon = (q: string): string => {
        try {
          return realpathSync(q)
        } catch {
          return path.resolve(q)
        }
      }
      if (canon(requestedDir) !== canon(recordDir))
        throw new Error(
          `skill candidate '${id}' trust subject mismatch: requested dir '${requestedDir}' is not the record's source '${recordDir}' (caller substitution refused)`,
        )
      trustBoundary.trustStore.assertLoadable({
        name: record.proposal.name,
        kind: "skill",
        dir: recordDir,
        ...(trustBoundary.capabilities !== undefined
          ? { capabilities: trustBoundary.capabilities }
          : {}),
      })
    }
    return {
      content: rendered.content,
      untrusted: true,
      trust: rendered.trust,
      digest: record.contentDigest,
    }
  }

  /**
   * BW-102: retention is explicit. A candidate is created only when the
   * caller asserts the program passed `reviewGeneratedProgram` (candidate=
   * true) AND ran sandboxed to a clean exit. The store records the review
   * digest + run evidence pointers; no automatic promotion ever happens —
   * accept/evaluate/promote remain separate reviewed acts.
   */
  createFromProgram(input: {
    readonly name: string
    readonly title: string
    readonly objective: string
    readonly steps: readonly string[]
    readonly programText: string
    readonly reviewDigest: string
    readonly runRef: string
    readonly originRuns: readonly string[]
    /**
     * R4-018: verified execution binding. Retention requires the actual
     * sandboxed run record: program id must match, outcome completed with
     * clean exit, policy digest present (qualified backend evidence).
     */
    readonly verifiedRun?: {
      readonly programId: string
      readonly outcome: string
      readonly exitCode: number | null
      readonly policyDigest: string | null
      readonly outputDigest: string | null
    }
    /** R4-018: repository this retention is bound to (cross-repo activation refuses). */
    readonly repository?: string
    /** R4-018: grants the reviewed program ran under (re-checked at invoke). */
    readonly grants?: readonly string[]
  }): SkillCandidateRecord {
    if (input.reviewDigest.trim() === "")
      throw new Error("program candidate requires a review digest")
    if (input.runRef.trim() === "")
      throw new Error("program candidate requires a sandboxed run reference")
    if (input.verifiedRun === undefined)
      throw new Error(
        "program candidate retention requires a verified sandboxed run record (R4-018)",
      )
    if (input.verifiedRun.outcome !== "completed" || input.verifiedRun.exitCode !== 0)
      throw new Error("program candidate retention requires a completed clean-exit run")
    if (input.verifiedRun.policyDigest === null || input.verifiedRun.policyDigest.length === 0)
      throw new Error("program candidate retention requires qualified-backend policy evidence")
    if (input.repository !== undefined && input.repository.trim() === "")
      throw new Error("program candidate repository binding must be non-empty when supplied")
    const record = this.create({
      name: input.name,
      title: input.title,
      objective: input.objective,
      steps: input.steps,
      origin: "local-verified",
      originRuns: input.originRuns,
    })
    const bindingLines = [
      `program-review: ${input.reviewDigest}`,
      `sandboxed-run: ${input.runRef}`,
      `program-sha256: ${sha256HexDigest(input.programText)}`,
      `program-id: ${input.verifiedRun.programId}`,
      `policy-digest: ${input.verifiedRun.policyDigest}`,
      ...(input.repository !== undefined ? [`repository: ${input.repository}`] : []),
      ...(input.grants !== undefined ? [`grants: ${[...input.grants].sort().join(",")}`] : []),
    ]
    let enriched: SkillCandidateRecord | undefined
    this.mutate((data) => ({
      version: 1,
      candidates: data.candidates.map((c) => {
        if (c.id !== record.id) return c
        const proposal = {
          ...c.proposal,
          prerequisites: [...(c.proposal.prerequisites ?? []), ...bindingLines],
        }
        enriched = { ...c, proposal, contentDigest: candidateDigest(proposal) }
        return enriched
      }),
    }))
    return enriched!
  }

  /** Rollback helper: restore the latest non-revoked promoted record for a name prefix. */
  rollbackTarget(namePrefix: string): SkillCandidateRecord | undefined {
    const promoted = this.load().candidates.filter(
      (c) => c.state === "promoted" && c.proposal.name.startsWith(namePrefix),
    )
    return promoted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  }

  /** BW-102: release an evaluation record is retained only via evaluate(); deletion is explicit. */
  trustOf(record: SkillCandidateRecord): SkillTrust {
    return classifySkillTrust(record.proposal.origin)
  }
}
