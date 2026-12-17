// R05/T17: context-builder extraction tests. These helpers are pure; the
// end-to-end behavior stays covered by task-traces/context-window tests.
import assert from "node:assert/strict"
import test from "node:test"
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  contextTokenCap,
  fitContextToCap,
  initialTaskMessages,
} from "../../src/standalone/task-context.ts"
import type { ChatMessage } from "../../src/standalone/types.ts"

const estimate = (messages: readonly ChatMessage[]): number =>
  Math.ceil(Buffer.byteLength(JSON.stringify({ messages }), "utf8") / 3)

test("context cap: env override wins, config is 60%, default is 256k, never below 1", () => {
  assert.equal(contextTokenCap(undefined, undefined), DEFAULT_CONTEXT_WINDOW_TOKENS)
  assert.equal(contextTokenCap(200_000, 128_000), 120_000)
  assert.equal(contextTokenCap(undefined, 100_000), 60_000)
  assert.equal(contextTokenCap(1, undefined), 1, "tiny windows clamp to one token, never zero")
})

test("initial task messages: system prompt, non-system history, pinned true task", () => {
  const history: ChatMessage[] = [
    { role: "system", content: "stale system prompt" },
    { role: "user", content: "earlier question" },
    { role: "assistant", content: "earlier answer" },
  ]
  const messages = initialTaskMessages({
    systemPrompt: "fresh system prompt",
    history,
    prompt: "fix the bug",
    runId: "run-42",
  })
  assert.deepEqual(messages[0], { role: "system", content: "fresh system prompt" })
  assert.equal(messages[1]?.content, "earlier question")
  assert.equal(messages[2]?.content, "earlier answer")
  assert.equal(messages.length, 4, "history system prompt is replaced, not duplicated")
  assert.deepEqual(messages[3], { role: "user", content: "fix the bug", messageId: "task:run-42" })
})

test("initial task messages: no history still yields system + pinned task", () => {
  const messages = initialTaskMessages({ systemPrompt: "sys", prompt: "do it", runId: "r1" })
  assert.equal(messages.length, 2)
  assert.equal((messages[1] as { messageId?: string } | undefined)?.messageId, "task:r1")
})

test("fitContextToCap: under the cap nothing changes and no compaction is reported", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "task", messageId: "task:r1" },
    { role: "assistant", content: "small answer" },
  ]
  const before = JSON.stringify(messages)
  const fitted = fitContextToCap({ messages, contextCap: 10_000, estimate })
  assert.equal(fitted.compaction, undefined)
  assert.equal(fitted.overCap, false)
  assert.equal(JSON.stringify(messages), before)
})

test("fitContextToCap: over the cap compacts older turns, keeps the pinned task, reports before/after", () => {
  const messages: ChatMessage[] = [{ role: "system", content: "sys" }]
  for (let i = 0; i < 40; i += 1) {
    messages.push({ role: "user", content: `question ${i} `.repeat(20) })
    messages.push({ role: "assistant", content: `answer ${i} `.repeat(40) })
  }
  messages.push({ role: "user", content: "the real task", messageId: "task:r9" })
  const beforeTokens = estimate(messages)
  const fitted = fitContextToCap({ messages, contextCap: Math.floor(beforeTokens / 2), estimate })
  assert.ok(fitted.compaction, "compaction must occur when the request is over the cap")
  assert.equal(fitted.compaction?.beforeTokens, beforeTokens)
  assert.ok((fitted.compaction?.afterTokens ?? Infinity) < beforeTokens)
  assert.equal(fitted.overCap, false)
  assert.equal(
    estimate(messages),
    fitted.compaction?.afterTokens,
    "caller re-estimates the compacted request",
  )
  assert.equal(messages[0]?.role, "system")
  assert.ok(
    messages.some(
      (m) => (m as { messageId?: string }).messageId === "task:r9" && m.content === "the real task",
    ),
    "pinned true task survives compaction",
  )
})

test("fitContextToCap: protected core alone over the cap reports overCap for a visible stop", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "sys ".repeat(50) },
    { role: "user", content: "the real task ".repeat(50), messageId: "task:r9" },
  ]
  const fitted = fitContextToCap({ messages, contextCap: 1, estimate })
  assert.equal(fitted.overCap, true)
  assert.equal(messages[0]?.role, "system")
  assert.ok(messages.some((m) => (m as { messageId?: string }).messageId === "task:r9"))
})
