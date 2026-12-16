import assert from "node:assert/strict"
import test from "node:test"
import { UsageAttemptLedger } from "../../src/standalone/usage-ledger.ts"
import { providerCapabilityProfile } from "../../src/standalone/provider-capability-profile.ts"

test("R06: reserve-before-send refuses an attempt the budget cannot afford", () => {
  const ledger = new UsageAttemptLedger({ maxTotalTokens: 100 })
  const first = ledger.reserve("att-1", { inputTokens: 60, outputTokens: 30 })
  assert.equal(first.ok, true)
  // Outstanding reservation counts against the budget.
  const second = ledger.reserve("att-2", { inputTokens: 60, outputTokens: 30 })
  assert.equal(second.ok, false)
  if (!second.ok) assert.match(second.reason, /token budget would be exceeded/)
  assert.equal(ledger.outstanding().length, 1)
})

test("R06: settlement is charged exactly once even if settle is called twice", () => {
  const ledger = new UsageAttemptLedger()
  assert.equal(ledger.reserve("att-1", { inputTokens: 10, outputTokens: 5 }).ok, true)
  const first = ledger.settle(
    "att-1",
    { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    { inputTokens: 10, outputTokens: 5 },
  )
  const second = ledger.settle(
    "att-1",
    { inputTokens: 999, outputTokens: 999, totalTokens: 1998 },
    { inputTokens: 10, outputTokens: 5 },
  )
  assert.equal(first.charged.totalTokens, 20)
  assert.equal(second.charged.totalTokens, 20, "second settle must not re-charge")
  assert.equal(ledger.totals().totalTokens, 20)
  assert.equal(ledger.outstanding().length, 0)
})

test("R06: ambiguous transport failure retains an uncertain charge; reconciliation replaces it once", () => {
  const ledger = new UsageAttemptLedger({ maxTotalTokens: 1000 })
  ledger.reserve("att-1", { inputTokens: 40, outputTokens: 10 })
  ledger.reserve("att-2", { inputTokens: 40, outputTokens: 10 })
  ledger.settleUncertain("att-1", { inputTokens: 40, outputTokens: 10 }, "socket hang up")
  assert.equal(ledger.totals().totalTokens, 50)
  assert.equal(ledger.totals().uncertainTotalTokens, 50)
  // Retry succeeds; the uncertain charge for att-1 is reconciled, not doubled.
  ledger.settle(
    "att-1",
    { inputTokens: 41, outputTokens: 9, totalTokens: 50 },
    { inputTokens: 40, outputTokens: 10 },
  )
  ledger.settle(
    "att-2",
    { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    { inputTokens: 40, outputTokens: 10 },
  )
  assert.equal(ledger.totals().totalTokens, 100)
  assert.equal(ledger.totals().uncertainTotalTokens, 0)
})

test("R06: contradictory totals are an anomaly, charged at trusted component sum", () => {
  const ledger = new UsageAttemptLedger()
  const attempt = ledger.settle(
    "att-1",
    { inputTokens: 30, outputTokens: 20, totalTokens: 25 },
    { inputTokens: 10, outputTokens: 5 },
  )
  assert.equal(attempt.charged.totalTokens, 50)
  assert.match(attempt.anomaly ?? "", /reported total 25 < component sum 50/)
  assert.equal(ledger.totals().totalTokens, 50)
})

test("R06: missing reported usage is charged conservatively as uncertain", () => {
  const ledger = new UsageAttemptLedger()
  ledger.reserve("att-1", { inputTokens: 12, outputTokens: 3 })
  const attempt = ledger.settle("att-1", undefined, { inputTokens: 12, outputTokens: 3 })
  assert.equal(attempt.uncertain, true)
  assert.equal(attempt.charged.totalTokens, 15)
  assert.equal(ledger.totals().uncertainTotalTokens, 15)
})

test("R06: totals reconcile from a persisted snapshot (budget conservation after restart)", () => {
  const ledger = new UsageAttemptLedger({ maxTotalTokens: 500 })
  ledger.settle(
    "att-1",
    { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    { inputTokens: 15, outputTokens: 5 },
  )
  ledger.settle(
    "att-2",
    { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
    { inputTokens: 15, outputTokens: 5 },
  )
  const snapshot = ledger.snapshot()
  const { ledger: restored, totals } = UsageAttemptLedger.fromSnapshot(snapshot, {
    maxTotalTokens: 500,
  })
  assert.equal(totals.totalTokens, 75)
  assert.equal(totals.totalTokens, ledger.totals().totalTokens)
  assert.deepEqual(restored.snapshot(), snapshot)
  assert.equal(restored.reconciles(), true)
})

test("R06: capability profile keeps unknown/supported/text-only distinct and is model-specific", () => {
  const chat = providerCapabilityProfile({ model: "gpt-4o-mini" })
  assert.equal(chat.transport, "chat-completions")
  assert.equal(chat.toolRoundTrip, "supported")
  assert.equal(chat.streaming, "supported")
  assert.equal(chat.streamUsageTrailer, "unknown")
  assert.equal(chat.contextLimit, "unknown")
  assert.equal(chat.outputLimitParam, "max_tokens")

  const os = providerCapabilityProfile({ model: "o4-mini" })
  assert.equal(os.outputLimitParam, "max_completion_tokens")

  const anthropic = providerCapabilityProfile({
    wireProtocol: "anthropic-messages",
    model: "claude-sonnet-4-5",
  })
  assert.equal(anthropic.transport, "anthropic-messages")
  assert.equal(anthropic.outputLimitParam, "max_tokens")
  assert.equal(anthropic.streamUsageTrailer, "supported")

  const textOnly = providerCapabilityProfile({ model: "gpt-4o-mini", textOnly: true })
  assert.equal(textOnly.textOnly, true)
  assert.equal(textOnly.toolRoundTrip, "unsupported")
})
