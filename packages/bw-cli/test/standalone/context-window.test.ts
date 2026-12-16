import assert from "node:assert/strict"
import test from "node:test"
import { compactContextWindow } from "../../src/standalone/context-window.ts"
import type { ChatMessage } from "../../src/standalone/types.ts"

const estimate = (messages: readonly ChatMessage[]): number =>
  Math.ceil(JSON.stringify(messages).length / 4)

const systemMessage: ChatMessage = { role: "system", content: "system prompt" }
const user = (text: string): ChatMessage => ({ role: "user", content: text })
const assistant = (text: string, calls?: string[]): ChatMessage => ({
  role: "assistant",
  content: text,
  ...(calls === undefined
    ? {}
    : {
        toolCalls: calls.map((id) => ({
          id,
          name: "read_file",
          input: { path: `${id}.txt` },
        })),
      }),
})
const toolMessage = (id: string, text: string): ChatMessage => ({
  role: "tool",
  callId: id,
  name: "read_file",
  content: text,
})

test("T03: the active user request survives where the old splice dropped it", () => {
  const history: ChatMessage[] = []
  for (let i = 0; i < 23; i += 1) {
    history.push(user(`older question ${i}`))
    history.push(assistant(`earlier answer ${i}`))
  }
  const prompt = "Find the five colours."
  const messages: ChatMessage[] = [
    systemMessage,
    ...history,
    user(prompt),
    ...Array.from({ length: 4 }, (_, i) => [
      assistant("", [`c${i}`]),
      toolMessage(`c${i}`, `colour ${i}`),
    ]).flat(),
  ]
  assert.ok(messages.length > 48)
  const before = estimate(messages)
  const compacted = compactContextWindow(messages, Math.floor(before / 2), estimate)
  assert.ok(compacted, "compaction must happen")
  const keptPrompt = compacted.messages.filter((m) => m.role === "user" && m.content === prompt)
  assert.equal(keptPrompt.length, 1, "active request must survive compaction")
  const originalUsers = new Set(messages.filter((m) => m.role === "user").map((m) => m.content))
  for (const m of compacted.messages) {
    if (m.role === "user") {
      assert.ok(originalUsers.has(m.content), `invented user message: ${m.content}`)
    }
  }
  assert.ok(compacted.afterTokens < compacted.beforeTokens)
  const keptCallIds = new Set<string>()
  for (const m of compacted.messages) {
    if (m.role === "assistant") {
      for (const call of m.toolCalls ?? []) keptCallIds.add(call.id)
    }
  }
  for (const m of compacted.messages) {
    if (m.role === "tool") assert.ok(keptCallIds.has(m.callId), `orphaned tool result ${m.callId}`)
  }
})

test("T03: boundary sizes 47, 48 and 49 keep the prompt and tool pairing", () => {
  for (const total of [47, 48, 49]) {
    const messages: ChatMessage[] = [systemMessage]
    let q = 0
    while (messages.length < total - 3) {
      messages.push(messages.length % 2 === 1 ? user(`q${q}`) : assistant(`a${q}`))
      q += 1
    }
    const prompt = `boundary active ${total}`
    messages.push(user(prompt), assistant("", ["cc"]), toolMessage("cc", "data"))
    const res = compactContextWindow(messages, estimate(messages) - 1, estimate)
    if (res) {
      assert.ok(
        res.messages.some((m) => m.role === "user" && m.content === prompt),
        `lost>${total}`,
      )
      const ids = new Set<string>()
      for (const m of res.messages)
        if (m.role === "assistant") for (const c of m.toolCalls ?? []) ids.add(c.id)
      for (const m of res.messages)
        if (m.role === "tool") assert.ok(ids.has(m.callId), `orphan at ${total}`)
    }
  }
})

test("T03: no history and a tiny window cannot invent or drop the request", () => {
  const bare: ChatMessage[] = [systemMessage, user("just this")]
  assert.equal(compactContextWindow(bare, estimate(bare) + 1, estimate), undefined)
  const tiny = compactContextWindow(bare, 1, estimate)
  const view = tiny ? tiny.messages : bare
  assert.ok(view.some((m) => m.role === "user" && m.content === "just this"))
})

test("T03: eviction drops the oldest exchange first and keeps the newest", () => {
  const messages: ChatMessage[] = [
    systemMessage,
    user("OLDEST-MARKER question"),
    assistant("answer one"),
    user("newer question"),
    assistant("answer two"),
    user("NEWEST-MARKER prompt"),
  ]
  const res = compactContextWindow(messages, estimate(messages) - 1, estimate)
  assert.ok(res)
  const texts = res.messages.map((m) => m.content)
  assert.ok(!texts.some((text) => text.includes("OLDEST-MARKER")))
  assert.ok(texts.some((text) => text === "NEWEST-MARKER prompt"))
})

test("T03: a multi-call exchange is evicted atomically, never orphaned", () => {
  const messages: ChatMessage[] = [
    systemMessage,
    user("batch question"),
    assistant("", ["c1", "c2", "c3"]),
    toolMessage("c1", "x1"),
    toolMessage("c2", "x2"),
    toolMessage("c3", "x3"),
    user("active prompt"),
  ]
  const res = compactContextWindow(messages, 1, estimate)
  assert.ok(res)
  assert.deepEqual(
    res.messages.map((m) => m.role),
    ["system", "user"],
  )
  assert.equal(res.messages[1]!.content, "active prompt")
})

test("T03: a huge old tool output is shrunk with its label, not silently dropped", () => {
  const big = "x".repeat(4000)
  const messages: ChatMessage[] = [
    systemMessage,
    user("old question"),
    assistant("", ["c1"]),
    toolMessage("c1", big),
    user("current prompt"),
  ]
  const res = compactContextWindow(messages, estimate(messages) - 10, estimate)
  assert.ok(res)
  assert.ok(
    res.messages.some(
      (m) => m.role === "tool" && m.content.includes("compacted prior tool output"),
    ),
  )
  assert.ok(res.messages.some((m) => m.role === "user" && m.content === "current prompt"))
})

test("T03: consecutive compactions reduce size and keep the request", () => {
  const messages: ChatMessage[] = [systemMessage]
  for (let i = 0; i < 10; i += 1) {
    messages.push(user(`q${i}`), assistant("a".repeat(200)))
  }
  messages.push(user("final prompt"))
  const first = compactContextWindow(messages, Math.floor(estimate(messages) / 2), estimate)
  assert.ok(first)
  const second = compactContextWindow(first.messages, Math.floor(first.afterTokens / 2), estimate)
  const view = second ? second.messages : first.messages
  assert.ok(view.some((m) => m.role === "user" && m.content === "final prompt"))
  if (second) assert.ok(second.afterTokens < first.afterTokens)
})
