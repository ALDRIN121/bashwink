import assert from "node:assert/strict"
import test from "node:test"
import {
  buildTransitionEvent,
  compareDestinations,
  describeDestination,
  parseTransitionChoiceAnswer,
  planDestinationTransition,
  resolveTransitionChoice,
  summarizeSessionPayload,
} from "../../src/standalone/profile-transition.ts"
import type { SessionRecord } from "../../src/standalone/session.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"
import { confirmDestinationTransition, type TerminalIO } from "../../src/standalone/terminal.ts"

const base: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  wireProtocol: "openai-chat",
  baseURL: "http://127.0.0.1:8000/v1",
  model: "model-a",
  credential: { kind: "env", variable: "A_KEY" },
  updatedAt: "2026-12-16T00:00:00.000Z",
}

function emptySession(): SessionRecord {
  return {
    version: 1,
    id: "ses_a",
    title: "New session",
    workspace: "/tmp/w",
    createdAt: base.updatedAt,
    updatedAt: base.updatedAt,
    messages: [],
    turns: [],
    usageTotals: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }
}
test("T06: unchanged destination is not a boundary", () => {
  const cmp = compareDestinations(base, { ...base })
  assert.equal(cmp.changed, false)
  assert.deepEqual([...cmp.reasons], [])
})

test("T06: origin, path, protocol, model, deployment and key changes are boundaries", () => {
  assert.ok(
    compareDestinations(base, { ...base, baseURL: "https://api.example.test/v1" }).reasons.includes(
      "origin",
    ),
  )
  assert.ok(
    compareDestinations(base, { ...base, baseURL: "http://127.0.0.1:8000/v2" }).reasons.includes(
      "base-path",
    ),
  )
  assert.ok(
    compareDestinations(base, { ...base, wireProtocol: "anthropic-messages" }).reasons.includes(
      "protocol",
    ),
  )
  assert.ok(compareDestinations(base, { ...base, model: "model-b" }).reasons.includes("model"))
  assert.ok(
    compareDestinations(base, { ...base, providerId: "other" }).reasons.includes("deployment"),
  )
  const keyChange = compareDestinations(base, {
    ...base,
    credential: { kind: "env", variable: "B_KEY" },
  })
  assert.ok(keyChange.reasons.includes("key-reference"))
  assert.ok(
    compareDestinations(base, { ...base, headers: { "x-team": "b" } }).reasons.includes("headers"),
  )
})

test("T06: a changed key reference is evaluated even when the host is unchanged", () => {
  const cmp = compareDestinations(base, {
    ...base,
    credential: { kind: "file", path: "/tmp/key-b" },
  })
  assert.equal(cmp.changed, true)
  assert.deepEqual([...cmp.reasons], ["key-reference"])
})

test("T06: no previous destination is treated as a boundary", () => {
  const cmp = compareDestinations(undefined, base)
  assert.equal(cmp.changed, true)
  assert.deepEqual([...cmp.reasons], ["no-prior-destination"])
})

test("T06: destination identity normalizes base path", () => {
  const id = describeDestination({ ...base, baseURL: "http://127.0.0.31:8000/v1/" })
  assert.equal(id.origin, "http://127.0.0.31:8000")
  assert.equal(id.basePath, "/v1")
})
function sessionWithHistory(): SessionRecord {
  const s = emptySession()
  const turn = {
    id: "turn_1",
    createdAt: base.updatedAt,
    userPrompt: "neutral-marker",
    assistantText: "reply",
    outcome: "completed",
    runId: "run_1",
    model: base.model,
    messageCountBefore: 0,
    changedFiles: [],
    commands: [],
    actions: [],
    checkpoints: [],
    usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  } as unknown as SessionRecord["turns"][number]
  const message = {
    role: "user",
    content: "neutral-marker",
  } as unknown as SessionRecord["messages"][number]
  return {
    ...s,
    messages: [message],
    turns: [turn],
    historyArchive: { messages: [message], turnMessageOffsets: [] },
  }
}

test("T06: session payload summary counts turns, categories and approximate size", () => {
  const summary = summarizeSessionPayload(sessionWithHistory())
  assert.equal(summary.turns, 1)
  assert.ok(summary.approximateChars > 30)
  assert.ok(summary.categories.some((c) => c.includes("conversation")))
  assert.ok(summary.categories.some((c) => c.includes("compaction")))
})

test("T06: choice parsing defaults to fresh, acce explicit transfer, otherwise cancels", () => {
  assert.equal(parseTransitionChoiceAnswer(""), "fresh")
  assert.equal(parseTransitionChoiceAnswer("  YES "), "fresh")
  assert.equal(parseTransitionChoiceAnswer("transfer"), "transfer")
  assert.equal(parseTransitionChoiceAnswer("n"), "cancel")
  assert.equal(parseTransitionChoiceAnswer(null), "cancel")
})

test("T06: consent prompt explains recipients and history, defaults to fresh", async () => {
  const plan = planDestinationTransition(base, { ...base, model: "model-b" }, sessionWithHistory())
  assert.equal(plan.changed, true)
  const writes: string[] = []
  let asked = ""
  const choice = await resolveTransitionChoice(
    {
      write: (t) => writes.push(t),
      askText: async (p) => {
        asked = p
        return ""
      },
    },
    plan.comparison,
    plan.summary,
  )
  assert.equal(choice, "fresh")
  assert.ok(asked.includes("[fresh]"))
  const text = writes.join("")
  assert.match(text, /Previous recipient/)
  assert.match(text, /Next recipient/)
  assert.match(text, /model-b/)
})

test("T06: transition event is sanitized and carries only recipient origins and models", () => {
  const plan = planDestinationTransition(
    base,
    { ...base, model: "model-b", credential: { kind: "env", variable: "SECRET_NAME" } },
    sessionWithHistory(),
  )
  const event = buildTransitionEvent(
    plan.comparison,
    plan.summary,
    "fresh",
    "2026-12-16T00:00:00.000Z",
  )
  assert.equal(event.kind, "destination-transition")
  assert.equal(event.choice, "fresh")
  assert.equal(event.nextOrigin, "http://127.0.0.1:8000")
  assert.equal(event.turns, 1)
  const json = JSON.stringify(event)
  assert.ok(!json.includes("SECRET_NAME"), "event must not leak the key reference")
})
function fakeIo(answers: readonly (string | null)[]): { io: TerminalIO; output: string[] } {
  const output: string[] = []
  const queue = [...answers]
  const io: TerminalIO = {
    isTTY: false,
    write: (t) => output.push(t),
    writeError: () => {},
    ask: async () => {
      const nxt = queue.shift()
      return nxt === undefined ? null : nxt
    },
    close: () => {},
  }
  return { io, output }
}

test("T06: same destination keeps the session without prompting", async () => {
  const session = sessionWithHistory()
  const fake = fakeIo([])
  const outcome = await confirmDestinationTransition(fake.io, base, { ...base }, session)
  assert.equal(outcome.proceed, true)
  assert.equal(outcome.session.id, session.id)
  assert.equal(fake.output.length, 0)
})

test("T06: Enter on a destination change defaults to a fresh session", async () => {
  const session = sessionWithHistory()
  const fake = fakeIo([""])
  const outcome = await confirmDestinationTransition(
    fake.io,
    base,
    { ...base, baseURL: "https://other.example.test/v1" },
    session,
  )
  assert.equal(outcome.proceed, true)
  assert.notEqual(outcome.session.id, session.id)
  assert.equal(outcome.session.turns.length, 0)
  assert.ok(!JSON.stringify(outcome.session).includes("neutral-marker"))
})

test("T06: explicit transfer moves the session history only on request", async () => {
  const session = sessionWithHistory()
  const fake = fakeIo(["transfer"])
  const outcome = await confirmDestinationTransition(
    fake.io,
    base,
    { ...base, model: "model-b" },
    session,
  )
  assert.equal(outcome.proceed, true)
  assert.equal(outcome.session.id, session.id)
  assert.ok(fake.output.join("").includes("Previous recipient"))
})

test("T06: cancel keeps the previous destination and session untouched", async () => {
  const session = sessionWithHistory()
  const fake = fakeIo(["cancel"])
  const outcome = await confirmDestinationTransition(
    fake.io,
    base,
    { ...base, model: "model-b" },
    session,
  )
  assert.equal(outcome.proceed, false)
  assert.equal(outcome.session.id, session.id)
  assert.ok(fake.output.join("").includes("cancelled"))
})

test("T06: an empty session has nothing to protect and is not prompted", async () => {
  const session = emptySession()
  const fake = fakeIo([])
  const outcome = await confirmDestinationTransition(
    fake.io,
    base,
    { ...base, model: "model-b" },
    session,
  )
  assert.equal(outcome.proceed, true)
  assert.equal(outcome.session.id, session.id)
  assert.equal(fake.output.length, 0)
})
