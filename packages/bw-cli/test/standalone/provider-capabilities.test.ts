import assert from "node:assert/strict"
import test from "node:test"
import { testProviderConnection } from "../../src/standalone/provider.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  model: "scripted-model",
  baseURL: "http://127.0.0.1:8000/v1",
  credential: { kind: "none" },
  updatedAt: "2026-12-16T00:00:00.000Z",
}

async function runProbe(options: { shortDeadline?: boolean; emptyFollowUp?: boolean }) {
  const originalNow = Date.now
  let now = originalNow()
  let postCount = 0
  let followupSeen = false
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("/models")) return Response.json({ data: [{ id: config.model }] })
    postCount += 1
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      messages?: { role: string }[]
      tools?: { function: { name: string } }[]
    }
    const reply = (msg: Record<string, unknown>, finish: string) =>
      Response.json({
        choices: [{ message: { role: "assistant", ...msg }, finish_reason: finish }],
      })
    const hasTool = (req.messages ?? []).some((m) => m.role === "tool")
    if (hasTool) {
      followupSeen = true
      return reply(options.emptyFollowUp ? { content: "" } : { content: "Acknowledged" }, "stop")
    }
    if (!req.tools?.length) return reply({ content: "OK" }, "stop")
    if (options.shortDeadline) now += 975
    return reply(
      {
        content: "",
        tool_calls: [
          {
            id: "probe1",
            type: "function",
            function: { name: req.tools[0]!.function.name, arguments: '{"ok":true}' },
          },
        ],
      },
      "tool_calls",
    )
  }) as typeof fetch
  Date.now = () => now
  try {
    const result = await testProviderConnection({
      config,
      timeoutMs: 1000,
      checkToolCapability: true,
      fetchImpl,
    })
    return { result, postCount, followupSeen }
  } finally {
    Date.now = originalNow
  }
}

test("T05: full tool round trip earns supported", async () => {
  const r = await runProbe({})
  assert.ok(r.postCount >= 2)
  assert.equal(r.followupSeen, true)
  assert.equal(r.result.toolSupport, "supported")
})

test("T05: deadline incomplete probe is not supported", async () => {
  const r = await runProbe({ shortDeadline: true })
  assert.ok(r.postCount >= 2, "probe never requested a tool call")
  assert.notEqual(r.result.toolSupport, "supported")
})

test("T05: an empty follow-up response does not earn supported", async () => {
  const r = await runProbe({ emptyFollowUp: true })
  assert.equal(r.followupSeen, true)
  assert.notEqual(r.result.toolSupport, "supported")
})
