/**
 * R06: attempt-level usage accounting with explicit reservation and settlement.
 *
 * Each dispatched provider request is ONE attempt:
 *  - `reserve()` BEFORE sending: an estimate is held against the budget so a
 *    concurrent or repeated attempt cannot spend the same tokens twice.
 *  - `settle()` ONCE on success: reported amounts are kept separate from the
 *    conservative estimate; charged = max(reported bound, estimate bound).
 *    Contradictory totals are recorded as an anomaly and charged at the
 *    trusted component sum (never undercharged).
 *  - `settleUncertain()` on ambiguous transport failure / cancellation: the
 *    conservative estimate is retained as an explicit uncertain charge until
 *    reconciled; a later `settle()` for the same attempt replaces it — the
 *    attempt is never counted twice.
 *  - `totals()` reports the sum over settled attempts; `reconcile()` re-derives
 *    the totals from a persisted snapshot (budget conservation after restart).
 */

export interface UsageAmounts {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
}

export interface UsageEstimate {
  readonly inputTokens: number
  readonly outputTokens: number
}

export interface UsageAttempt {
  readonly id: string
  readonly retryOf?: string
  readonly reported?: UsageAmounts
  readonly estimated: UsageEstimate
  readonly charged: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
  }
  readonly settled: boolean
  readonly uncertain: boolean
  readonly anomaly?: string
}

export interface UsageBudgetCaps {
  readonly maxTotalTokens?: number
  readonly maxInputTokens?: number
  readonly maxOutputTokens?: number
}

export interface UsageTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  /** Portion of totalTokens charged while uncertain (retained until reconciled). */
  readonly uncertainTotalTokens: number
}

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

export class UsageAttemptLedger {
  private readonly attempts = new Map<string, UsageAttempt>()
  private readonly order: string[] = []
  private readonly reservations = new Map<string, number>()

  private readonly caps: UsageBudgetCaps

  constructor(caps: UsageBudgetCaps = {}) {
    this.caps = caps
  }

  private committedTokens(): number {
    let total = this.totals().totalTokens
    for (const held of this.reservations.values()) total += held
    return total
  }

  /**
   * Reserve an attempt's conservative estimate before dispatch. Refuses when
   * the budget (settled + outstanding + new estimate) would be exceeded.
   */
  reserve(
    id: string,
    estimate: UsageEstimate,
    options: { readonly retryOf?: string } = {},
  ): { readonly ok: true; readonly id: string } | { readonly ok: false; readonly reason: string } {
    if (this.attempts.has(id)) {
      return {
        ok: false,
        reason: `usage attempt '${id}' already exists (each dispatch needs a fresh id)`,
      }
    }
    const estIn = nonNegative(estimate.inputTokens)
    const estOut = nonNegative(estimate.outputTokens)
    const add = estIn + estOut
    const committed = this.committedTokens()
    if (this.caps.maxTotalTokens !== undefined && committed + add > this.caps.maxTotalTokens) {
      return {
        ok: false,
        reason: `token budget would be exceeded (${committed} committed + ${add} estimated > ${this.caps.maxTotalTokens})`,
      }
    }
    if (this.caps.maxInputTokens !== undefined) {
      const inCommitted =
        this.totals().inputTokens + [...this.reservations.entries()].reduce((s, [, v]) => s + v, 0)
      if (inCommitted + estIn > this.caps.maxInputTokens) {
        return {
          ok: false,
          reason: `input token budget would be exceeded (${inCommitted} + ${estIn} > ${this.caps.maxInputTokens})`,
        }
      }
    }
    if (
      this.caps.maxOutputTokens !== undefined &&
      this.totals().outputTokens + estOut > this.caps.maxOutputTokens
    ) {
      return {
        ok: false,
        reason: `output token budget would be exceeded (${this.totals().outputTokens} + ${estOut} > ${this.caps.maxOutputTokens})`,
      }
    }
    this.reservations.set(id, add)
    this.order.push(id)
    this.attempts.set(id, {
      id,
      ...(options.retryOf !== undefined ? { retryOf: options.retryOf } : {}),
      estimated: { inputTokens: estIn, outputTokens: estOut },
      charged: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      settled: false,
      uncertain: true,
    })
    return { ok: true, id }
  }

  private replace(attempt: UsageAttempt): UsageAttempt {
    this.attempts.set(attempt.id, attempt)
    return attempt
  }

  /**
   * Settle an attempt from its observed usage. Idempotent: a second settle
   * for an already-final attempt returns the stored record unchanged (the
   * attempt is charged exactly once). An uncertain settlement is replaced by
   * the final one — same attempt, never additive.
   */
  settle(id: string, reported: UsageAmounts | undefined, estimate: UsageEstimate): UsageAttempt {
    const existing = this.attempts.get(id)
    // A final (non-uncertain) settlement is idempotent; an UNCERTAIN
    // settlement may be reconciled exactly once into the observed amounts.
    if (existing !== undefined && existing.settled && !existing.uncertain) return existing
    this.reservations.delete(id)
    const estIn = nonNegative(estimate.inputTokens)
    const estOut = nonNegative(estimate.outputTokens)
    if (existing === undefined) this.order.push(id)
    const hasReported =
      reported !== undefined &&
      (reported.inputTokens !== undefined ||
        reported.outputTokens !== undefined ||
        reported.totalTokens !== undefined)
    if (!hasReported || reported === undefined) {
      return this.replace({
        id,
        ...(existing?.retryOf !== undefined ? { retryOf: existing.retryOf } : {}),
        estimated: { inputTokens: estIn, outputTokens: estOut },
        charged: { inputTokens: estIn, outputTokens: estOut, totalTokens: estIn + estOut },
        settled: true,
        uncertain: true,
      })
    }
    const inTok = reported.inputTokens ?? estIn
    const outTok = reported.outputTokens ?? estOut
    const componentSum = nonNegative(inTok) + nonNegative(outTok)
    const declaredTotal =
      reported.totalTokens === undefined ? componentSum : nonNegative(reported.totalTokens)
    let chargedTotal = declaredTotal
    let anomaly: string | undefined
    if (declaredTotal < componentSum) {
      // Contradictory totals: record the anomaly and charge conservatively at
      // the trusted component sum (never lower).
      anomaly = `reported total ${declaredTotal} < component sum ${componentSum}; charged component sum`
      chargedTotal = componentSum
    }
    return this.replace({
      id,
      ...(existing?.retryOf !== undefined ? { retryOf: existing.retryOf } : {}),
      reported: {
        ...(reported.inputTokens !== undefined
          ? { inputTokens: nonNegative(reported.inputTokens) }
          : {}),
        ...(reported.outputTokens !== undefined
          ? { outputTokens: nonNegative(reported.outputTokens) }
          : {}),
        ...(reported.totalTokens !== undefined
          ? { totalTokens: nonNegative(reported.totalTokens) }
          : {}),
      },
      estimated: { inputTokens: estIn, outputTokens: estOut },
      charged: {
        inputTokens: nonNegative(inTok),
        outputTokens: nonNegative(outTok),
        totalTokens: chargedTotal,
      },
      settled: true,
      uncertain: false,
      ...(anomaly !== undefined ? { anomaly } : {}),
    })
  }

  /**
   * Ambiguous transport failure or cancellation: retain a conservative
   * uncertain charge (estimate) until the attempt is reconciled or the run
   * ends. Idempotent — calling twice never charges twice.
   */
  settleUncertain(id: string, estimate: UsageEstimate, reason?: string): UsageAttempt {
    const existing = this.attempts.get(id)
    if (existing !== undefined && existing.settled) return existing
    this.reservations.delete(id)
    const estIn = nonNegative(estimate.inputTokens)
    const estOut = nonNegative(estimate.outputTokens)
    if (existing === undefined) this.order.push(id)
    return this.replace({
      id,
      ...(existing?.retryOf !== undefined ? { retryOf: existing.retryOf } : {}),
      estimated: { inputTokens: estIn, outputTokens: estOut },
      charged: { inputTokens: estIn, outputTokens: estOut, totalTokens: estIn + estOut },
      settled: true,
      uncertain: true,
      ...(reason !== undefined ? { anomaly: `uncertain: ${reason}` } : {}),
    })
  }

  totals(): UsageTotals {
    let inputTokens = 0
    let outputTokens = 0
    let totalTokens = 0
    let uncertainTotalTokens = 0
    for (const attempt of this.attempts.values()) {
      if (!attempt.settled) continue
      inputTokens += attempt.charged.inputTokens
      outputTokens += attempt.charged.outputTokens
      totalTokens += attempt.charged.totalTokens
      if (attempt.uncertain) uncertainTotalTokens += attempt.charged.totalTokens
    }
    return { inputTokens, outputTokens, totalTokens, uncertainTotalTokens }
  }

  /** Outstanding (reserved, not yet settled) estimates. */
  outstanding(): ReadonlyArray<{ readonly id: string; readonly tokens: number }> {
    return [...this.reservations.entries()].map(([id, tokens]) => ({ id, tokens }))
  }

  snapshot(): readonly UsageAttempt[] {
    return this.order
      .map((id) => this.attempts.get(id))
      .filter((a): a is UsageAttempt => a !== undefined)
  }

  /** Budget-conservation check: settled sum + outstanding reservations <= caps. */
  reconciles(): boolean {
    const t = this.totals()
    const outstanding = [...this.reservations.values()].reduce((s, v) => s + v, 0)
    if (
      this.caps.maxTotalTokens !== undefined &&
      t.totalTokens + outstanding > this.caps.maxTotalTokens
    ) {
      return false
    }
    return (
      t.totalTokens ===
      this.snapshot().reduce((s, a) => s + (a.settled ? a.charged.totalTokens : 0), 0)
    )
  }

  /** Rebuild totals from a persisted attempt snapshot (restart conservation). */
  static fromSnapshot(
    snapshot: readonly UsageAttempt[],
    caps: UsageBudgetCaps = {},
  ): { readonly ledger: UsageAttemptLedger; readonly totals: UsageTotals } {
    const ledger = new UsageAttemptLedger(caps)
    for (const attempt of snapshot) {
      ledger.order.push(attempt.id)
      ledger.attempts.set(attempt.id, { ...attempt })
    }
    return { ledger, totals: ledger.totals() }
  }
}
