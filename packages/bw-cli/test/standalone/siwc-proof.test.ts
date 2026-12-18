import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { spawnSync } from "node:child_process"
import { listenForRegistration } from "../../src/standalone/siwc-listener.ts"
import { createServer } from "node:http"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { verifyEvidenceFile } from "../../src/standalone/security.ts"
import { createRegistration } from "../../src/standalone/siwc-auth.ts"
import { createResponsesAdapter, discoverModels } from "../../src/standalone/siwc-responses.ts"
import { assessProof, runProofTask, validateProofPolicy } from "../../src/standalone/siwc-proof.ts"
import type { CompleteRequest } from "../../src/standalone/provider.ts"

const NOW = 1_800_000_000
// One synthetic signing key for the whole file: RSA generation costs ~1 s per call on Windows.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const config = {
  version: 1,
  endpointType: "hosted",
  baseURL: "https://api.openai.com/v1",
  model: "fixture-model",
  credential: { kind: "none" },
  updatedAt: "2026-12-07T00:00:00Z",
} as const
const request: CompleteRequest = {
  config,
  messages: [
    { role: "system", content: "Be safe" },
    { role: "user", content: "Edit proof.txt" },
  ],
  tools: [],
}
const edit = {
  type: "function_call",
  status: "completed",
  namespace: "bashwink",
  name: "edit_file",
  call_id: "fixture-call",
  arguments: JSON.stringify({ path: "proof.txt", oldText: "before\n", newText: "after\n" }),
}
function completed(output: unknown[] = []) {
  return {
    type: "response.completed",
    response: {
      status: "completed",
      output,
      usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
    },
  }
}
function sse(events: unknown[]) {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
}

async function fixture() {
  const token = `synthetic-${randomUUID()}`
  const calls: { url: string; body: string; authorization: string | undefined }[] = []
  let nonce = ""
  let clock = NOW * 1000
  let invalidSignature = false
  let alg = "RS256"
  let claims: Record<string, unknown> = {}
  let scopes = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
  let tokenStatus = 200
  let contentType = "text/event-stream"
  let stream = sse([completed([edit])])
  let chunkSize = 7

  let responseStatus = 200
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    calls.push({ url: req.url!, body, authorization: req.headers.authorization })
    if (req.url === "/api/accounts/oauth/token") {
      const enc = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url")
      const head = enc({ alg, kid: "fixture-key" })
      const payload = enc({
        iss: "https://auth.openai.com",
        aud: "oaiapp_fixture",
        sub: "fixture-subject",
        exp: NOW + 3600,
        nonce,
        ...claims,
      })
      const signed = `${head}.${payload}`
      const id = `${signed}.${sign("RSA-SHA256", Buffer.from(invalidSignature ? "tampered" : signed), privateKey).toString("base64url")}`
      res.writeHead(tokenStatus, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          access_token: token,
          id_token: id,
          token_type: "Bearer",
          expires_in: 3600,
          scope: scopes,
        }),
      )
    } else if (req.url === "/.well-known/jwks.json") {
      res.setHeader("Content-Type", "application/json")
      res.end(
        JSON.stringify({
          keys: [
            {
              ...publicKey.export({ format: "jwk" }),
              kid: "fixture-key",
              alg: "RS256",
              use: "sig",
            },
          ],
        }),
      )
    } else if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json")
      res.end(
        JSON.stringify({
          models: [
            { slug: "hidden", visibility: "hide" },
            { slug: "fixture-model", display_name: "Fixture", visibility: "list" },
          ],
        }),
      )
    } else if (req.url === "/v1/responses") {
      res.writeHead(responseStatus, { "Content-Type": contentType })
      for (let i = 0; i < stream.length; i += chunkSize) res.write(stream.slice(i, i + chunkSize))
      res.end()
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  const fetchImpl: NonNullable<
    import("../../src/standalone/siwc-http.ts").ProofHTTPOptions["fetchImpl"]
  > = (input, init) => {
    const url = new URL(String(input))
    assert.ok(["auth.openai.com", "api.openai.com"].includes(url.hostname))
    return fetch(`http://127.0.0.1:${address.port}${url.pathname}`, init)
  }
  function registration() {
    const reg = createRegistration({
      hostId: "urn:uuid:fixture-host",
      redirectURI: "http://127.0.0.1:1455/auth/callback",
      fetchImpl,
      now: () => clock,
    })
    nonce = new URL(reg.authorizationURL).searchParams.get("nonce")!
    return reg
  }
  function callback(reg: ReturnType<typeof registration>) {
    const state = new URL(reg.authorizationURL).searchParams.get("state")!
    return `http://127.0.0.1:1455/auth/callback?state=${state}&code=synthetic-code&client_id=oaiapp_fixture`
  }
  return {
    token,
    calls,
    fetchImpl,
    registration,
    callback,
    setNonce: (v: string) => {
      nonce = v
    },
    advanceClock: (ms: number) => {
      clock += ms
    },
    breakSignature: () => {
      invalidSignature = true
    },
    setAlgorithm: (v: string) => {
      alg = v
    },
    setClaims: (v: Record<string, unknown>) => {
      claims = v
    },
    setScopes: (v: string) => {
      scopes = v
    },
    setTokenStatus: (v: number) => {
      tokenStatus = v
    },
    setStream: (v: string) => {
      stream = v
    },
    setContentType: (v: string) => {
      contentType = v
    },
    setStatus: (v: number) => {
      responseStatus = v
    },
    setChunkSize: (v: number) => {
      chunkSize = v
    },

    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("first registration owns Bashwink identity, PKCE and scoped exchange; session is memory-only", async () => {
  const f = await fixture()
  try {
    const r = f.registration()
    const u = new URL(r.authorizationURL)
    assert.equal(u.origin + u.pathname, "https://auth.openai.com/api/accounts/authorize")
    assert.equal(u.searchParams.get("client_id"), "dynamic_agent_client")
    assert.equal(u.searchParams.get("agent_name_hint"), "Bashwink")
    assert.equal(u.searchParams.get("ext_agent_host_id"), "urn:uuid:fixture-host")
    assert.equal(u.searchParams.get("code_challenge_method"), "S256")
    assert.notEqual(u.searchParams.get("state"), u.searchParams.get("nonce"))
    const session = await r.finish(f.callback(r))
    assert.equal(session.getAccessToken(), f.token)
    assert.equal(session.subject, "fixture-subject")
    assert.equal(session.clientId, "oaiapp_fixture")
    const body = new URLSearchParams(f.calls[0]!.body)
    assert.equal(body.get("client_id"), "oaiapp_fixture")
    assert.equal(body.get("resource"), "https://api.openai.com/v1")
    assert.equal(body.get("redirect_uri"), u.searchParams.get("redirect_uri"))
    assert.equal(body.get("client_secret"), null)
    assert.ok(body.get("code_verifier"))
    assert.equal(
      createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),
      u.searchParams.get("code_challenge"),
    )
    assert.ok(!JSON.stringify(session).includes(f.token))
    session.dispose()
    assert.throws(() => session.getAccessToken(), /expired|disposed/)
    await assert.rejects(r.finish(f.callback(r)), /used|consumed/)
  } finally {
    await f.close()
  }
})

for (const failure of [
  "state",
  "denied",
  "missing-client",
  "dynamic-client",
  "duplicate",
  "wrong-path",
]) {
  test(`callback rejects ${failure} before token network`, async () => {
    const f = await fixture()
    try {
      const r = f.registration()
      const u = new URL(f.callback(r))
      if (failure === "state") u.searchParams.set("state", "wrong")
      if (failure === "denied") u.searchParams.set("error", "access_denied")
      if (failure === "missing-client") u.searchParams.delete("client_id")
      if (failure === "dynamic-client") u.searchParams.set("client_id", "dynamic_agent_client")
      if (failure === "duplicate") u.searchParams.append("state", "other")
      if (failure === "wrong-path") u.pathname = "/callback"
      await assert.rejects(r.finish(String(u)))
      assert.equal(f.calls.length, 0)
    } finally {
      await f.close()
    }
  })
}
for (const bad of [
  { iss: "https://evil.invalid" },
  { aud: "other-client" },
  { exp: NOW - 1 },
  { nonce: "wrong" },
  { sub: "" },
]) {
  test(`rejects signed invalid identity ${Object.keys(bad)[0]}`, async () => {
    const f = await fixture()
    try {
      f.setClaims(bad)
      const r = f.registration()
      await assert.rejects(r.finish(f.callback(r)), /identity|ID token/)
    } finally {
      await f.close()
    }
  })
}
test("valid identity without returned ChatGPT plan scope cannot infer", async () => {
  const f = await fixture()
  try {
    f.setScopes("openid profile email")
    const r = f.registration()
    await assert.rejects(r.finish(f.callback(r)), /scope|permission/)
    assert.ok(!f.calls.some((c) => c.url === "/v1/responses"))
  } finally {
    await f.close()
  }
})

test("models use account catalog visibility and slug, never API billing", async () => {
  const f = await fixture()
  try {
    const models = await discoverModels(() => f.token, { fetchImpl: f.fetchImpl })
    assert.deepEqual(models, [{ slug: "fixture-model", displayName: "Fixture" }])
    assert.equal(f.calls[0]!.authorization, `Bearer ${f.token}`)
  } finally {
    await f.close()
  }
})

test("hard cap rejected before access token, network, or policy acknowledgement", async () => {
  let touched = false
  let fetched = false
  const readToken = () => {
    touched = true
    throw new Error("must not read token")
  }
  const neverFetch = async () => {
    fetched = true
    throw new Error("must not reach network")
  }
  // Even with the no-cap policy accepted, a requested cap is refused, never dropped.
  for (const acceptNoHardOutputCap of [true, false]) {
    const adapter = createResponsesAdapter(readToken, {
      acceptNoHardOutputCap,
      fetchImpl: neverFetch,
    })
    await assert.rejects(
      adapter({ ...request, maxOutputTokens: 32 }),
      /cannot honor a hard output cap; inference refused/,
    )
  }
  assert.equal(touched, false)
  assert.equal(fetched, false)
  for (const budgets of [{ maxOutputTokens: 32 }, { maxTotalTokens: 100 }])
    assert.throws(
      () => validateProofPolicy({ budgets, acceptNoHardOutputCap: true, env: {} }),
      /cannot honor a hard output cap/,
    )
  for (const name of [
    "BASHWINK_MAX_OUTPUT_TOKENS",
    "BASHWINK_MAX_TOTAL_TOKENS",
    "BASHWINK_MAX_TOKENS",
  ])
    assert.throws(
      () => validateProofPolicy({ acceptNoHardOutputCap: true, env: { [name]: "100" } }),
      /cannot honor a hard output cap/,
    )
  assert.throws(() => validateProofPolicy({ env: {} }), /explicit proof-only/)
})

test("a run that requires a hard output cap is refused before credentials, network or workspace", async () => {
  const root = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-cap-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "proof.txt"), "before\n")
  let touched = false
  let fetched = false
  let asked = false
  try {
    for (const budgets of [{ maxOutputTokens: 32 }, { maxTotalTokens: 100 }])
      await assert.rejects(
        runProofTask({
          workspace,
          paths: paths({ BASHWINK_HOME: path.join(root, "profile") }),
          model: "fixture-model",
          getAccessToken: () => {
            touched = true
            return "unused"
          },
          acceptNoHardOutputCap: true,
          env: {},
          budgets,
          fetchImpl: async () => {
            fetched = true
            throw new Error("must not reach network")
          },
          confirmAction: async () => {
            asked = true
            return true
          },
        }),
        /cannot honor a hard output cap/,
      )
    assert.equal(touched, false)
    assert.equal(fetched, false)
    assert.equal(asked, false)
    assert.equal(readFileSync(path.join(workspace, "proof.txt"), "utf8"), "before\n")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("Responses adapter accepts split SSE only from completed snapshot, namespaces edit and replays tool history", async () => {
  const f = await fixture()
  try {
    const adapter = createResponsesAdapter(() => f.token, {
      fetchImpl: f.fetchImpl,
      acceptNoHardOutputCap: true,
    })
    const result = await adapter(request)
    assert.equal(result.toolCalls[0]!.name, "edit_file")
    const body = JSON.parse(f.calls[0]!.body)
    assert.equal(body.store, false)
    assert.equal(body.stream, true)
    assert.equal(body.instructions, "Be safe")
    assert.ok(Array.isArray(body.input))
    assert.equal(body.tools[0].type, "namespace")
    assert.equal(body.tools[0].name, "bashwink")
    assert.deepEqual(
      body.tools[0].tools.map((t: { name: string }) => t.name),
      ["edit_file"],
    )
    const schema = body.tools[0].tools[0]
    assert.equal(schema.strict, undefined)
    assert.deepEqual(schema.parameters, {
      type: "object",
      properties: {
        path: { type: "string", description: 'Exactly "proof.txt".' },
        oldText: { type: "string", description: 'Exactly "before\\n".' },
        newText: { type: "string", description: 'Exactly "after\\n".' },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    })
    assert.ok(!("max_output_tokens" in body))
    assert.ok(!("previous_response_id" in body))
    f.setStream(
      sse([
        completed([
          {
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "Done, unverified." }],
          },
        ]),
      ]),
    )
    await adapter({
      ...request,
      messages: [
        ...request.messages,
        { role: "assistant", content: "", toolCalls: result.toolCalls },
        { role: "tool", callId: "fixture-call", name: "edit_file", content: "applied" },
      ],
    })
    const replay = JSON.parse(f.calls[1]!.body).input
    assert.ok(
      replay.some(
        (i: { type?: string; namespace?: string }) =>
          i.type === "function_call" && i.namespace === "bashwink",
      ),
    )
    assert.ok(
      replay.some(
        (i: { type?: string; output?: string }) =>
          i.type === "function_call_output" && i.output === "applied",
      ),
    )
  } finally {
    await f.close()
  }
})

const badStreams = [
  sse([{ type: "response.output_item.done", item: edit }]),
  sse([
    {
      type: "response.failed",
      response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
    },
  ]),
  sse([{ type: "response.incomplete" }]),
  sse([{ type: "error", message: "untrusted error" }]),
  "data: {bad json}\n\n",
  sse([completed([edit])]).trimEnd(),
  sse([{ ...completed([edit]), response: { status: "incomplete", output: [edit] } }]),
  sse([completed([{ ...edit, arguments: '{"path":' }])]),
  sse([completed([{ ...edit, name: "run_command" }])]),
  sse([completed([{ ...edit, namespace: "other" }])]),
  sse([
    completed([
      {
        ...edit,
        arguments: JSON.stringify({
          path: "../escape.txt",
          oldText: "before\n",
          newText: "after\n",
        }),
      },
    ]),
  ]),
  sse([
    completed([
      {
        ...edit,
        arguments: JSON.stringify({ path: "proof.txt", oldText: "before\n", newText: "rm -rf\n" }),
      },
    ]),
  ]),
  sse([
    completed([
      {
        ...edit,
        arguments: JSON.stringify({
          path: "proof.txt",
          oldText: "before\n",
          newText: "after\n",
          extra: true,
        }),
      },
    ]),
  ]),
  sse([completed([edit, { ...edit, call_id: "two" }])]),
  sse([completed([edit]), { type: "error" }]),
  sse([completed([edit]), completed([edit])]),
]
for (const [index, stream] of badStreams.entries()) {
  test(`unsafe stream ${index + 1} never returns executable tools`, async () => {
    const f = await fixture()
    try {
      f.setStream(stream)
      const adapter = createResponsesAdapter(() => f.token, {
        fetchImpl: f.fetchImpl,
        acceptNoHardOutputCap: true,
      })
      await assert.rejects(adapter(request))
    } finally {
      await f.close()
    }
  })
}

test("proof distinguishes a provider failure event from a scoped tool rejection without echoing provider text", async () => {
  const f = await fixture()
  try {
    const adapter = createResponsesAdapter(() => f.token, {
      fetchImpl: f.fetchImpl,
      acceptNoHardOutputCap: true,
    })
    for (const [stream, reason] of [
      [sse([{ type: "error", code: "REMOTE_ERROR_CANARY" }]), "Inference did not complete (error)"],
      [
        sse([
          {
            type: "response.failed",
            response: {
              error: {
                code: "subscription_sharing_unsupported_capability",
                message: "REMOTE_ERROR_CANARY",
              },
            },
          },
        ]),
        "Inference did not complete (response.failed: subscription_sharing_unsupported_capability)",
      ],
      [sse([completed([{ ...edit, name: "REMOTE_TOOL_CANARY" }])]), "Unexpected proof tool"],
    ] as const) {
      f.setStream(stream)
      await assert.rejects(adapter(request), {
        message: `Proof rejected Responses stream: ${reason}; no tools dispatched`,
      })
    }
  } finally {
    await f.close()
  }
})

test("abort and deadline stop pending inference without retries or fallback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const calls: string[] = []
  let aborts = 0
  const adapter = createResponsesAdapter(() => "synthetic-deadline-token", {
    fetchImpl: (input, init) => {
      calls.push(String(input))
      const signal = init?.signal
      assert.ok(signal && !signal.aborted)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborts++
            reject(signal.reason)
          },
          { once: true },
        )
      })
    },
    acceptNoHardOutputCap: true,
  })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(adapter({ ...request, signal: ac.signal }), /cancelled/)
  assert.deepEqual(calls, [])

  const deadline = assert.rejects(adapter({ ...request, timeoutMs: 30 }), /timeout/)
  assert.deepEqual(calls, ["https://api.openai.com/v1/responses"])
  t.mock.timers.tick(30)
  await deadline
  assert.equal(aborts, 1)
  assert.deepEqual(calls, ["https://api.openai.com/v1/responses"])
})

for (const approved of [true, false]) {
  test(`real loop ${approved ? "approved" : "denied"} scoped edit records hash-chain evidence, no shell or credentials`, async () => {
    const f = await fixture()
    const root = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-fixture-"))
    const workspace = path.join(root, "workspace")
    mkdirSync(workspace)
    writeFileSync(path.join(workspace, "proof.txt"), "before\n")
    const p = paths({ BASHWINK_HOME: path.join(root, "profile") })
    let approvals = 0
    let responses = 0
    const fetchImpl: NonNullable<
      import("../../src/standalone/siwc-http.ts").ProofHTTPOptions["fetchImpl"]
    > = (url, init) => {
      if (String(url).endsWith("/responses")) {
        if (responses++ > 0)
          f.setStream(
            sse([
              completed([
                {
                  type: "message",
                  status: "completed",
                  role: "assistant",
                  content: [{ type: "output_text", text: "No checks were run; unverified." }],
                },
              ]),
            ]),
          )
      }
      return f.fetchImpl(url, init)
    }
    try {
      const result = await runProofTask({
        workspace,
        paths: p,
        model: "fixture-model",
        getAccessToken: () => f.token,
        acceptNoHardOutputCap: true,
        env: {},
        fetchImpl,
        confirmAction: async (req) => {
          approvals++
          assert.equal(req.kind, "edit_file")
          return approved
        },
      })
      assert.equal(approvals, 1, JSON.stringify(result))
      // A completed conversation alone must not be reported as a successful edit proof.
      const proof = result as typeof result & { proofSuccess: boolean; proofReason: string }
      assert.equal(proof.proofSuccess, approved, JSON.stringify(result))
      if (!approved) assert.equal(proof.proofReason, "edit_declined")
      assert.equal(
        readFileSync(path.join(workspace, "proof.txt"), "utf8"),
        approved ? "after\n" : "before\n",
      )
      assert.equal(result.claimStatus, "done_unverified")
      const evidence = path.join(p.evidence, "evidence.jsonl")
      assert.equal(verifyEvidenceFile(evidence).ok, true)
      const recorded = readFileSync(evidence, "utf8")
      assert.ok(recorded.includes("edit_file"))
      assert.ok(!recorded.includes(f.token))
      assert.ok(!recorded.includes("code_verifier"))
      if (approved) {
        assert.equal(assessProof(result, workspace, evidence).proofSuccess, true)
        writeFileSync(path.join(workspace, "proof.txt"), "unexpected\n")
        assert.equal(
          assessProof(result, workspace, evidence).proofReason,
          "unexpected_file_contents",
        )
        writeFileSync(path.join(workspace, "proof.txt"), "after\n")
        writeFileSync(evidence, recorded.replace("Updated proof.txt", "Altered proof.txt"))
        assert.equal(assessProof(result, workspace, evidence).proofReason, "invalid_evidence")
        writeFileSync(evidence, recorded)
        const wrongRun = { ...result, runId: "different-run" }
        assert.equal(assessProof(wrongRun, workspace, evidence).proofReason, "invalid_evidence")
        const wrongTarget = {
          ...result,
          actions: result.actions!.map((a) => ({ ...a, target: "other.txt" })),
        }
        assert.equal(assessProof(wrongTarget, workspace, evidence).proofSuccess, false)
        unlinkSync(evidence)
        assert.equal(assessProof(result, workspace, evidence).proofSuccess, false)
      }
      assert.equal(result.commands.length, 0)
      assert.ok(f.calls.filter((c) => c.url === "/v1/responses").length <= 3)
    } finally {
      await f.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test("a completed response without an edit does not pass the proof", async () => {
  const f = await fixture()
  const root = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-noedit-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "proof.txt"), "before\n")
  f.setStream(
    sse([
      completed([
        {
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "Done." }],
        },
      ]),
    ]),
  )
  try {
    const result = await runProofTask({
      workspace,
      paths: paths({ BASHWINK_HOME: path.join(root, "profile") }),
      model: "fixture-model",
      getAccessToken: () => f.token,
      acceptNoHardOutputCap: true,
      env: {},
      fetchImpl: f.fetchImpl,
      confirmAction: async () => {
        throw new Error("no approval expected")
      },
    })
    const proof = result as typeof result & { proofSuccess: boolean; proofReason: string }
    assert.equal(proof.proofSuccess, false)
    assert.equal(proof.proofReason, "no_edit_requested")
    assert.equal(readFileSync(path.join(workspace, "proof.txt"), "utf8"), "before\n")
  } finally {
    await f.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("a foreign or already-existing profile is refused before credentials or network", async () => {
  const root = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-isolation-"))
  const other = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-other-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "proof.txt"), "before\n")
  let touched = false
  const attempt = (home: string) =>
    runProofTask({
      workspace,
      paths: paths({ BASHWINK_HOME: home }),
      model: "fixture-model",
      getAccessToken: () => {
        touched = true
        return "unused"
      },
      acceptNoHardOutputCap: true,
      env: {},
      fetchImpl: async () => {
        throw new Error("must not reach network")
      },
      confirmAction: async () => true,
    })
  try {
    await assert.rejects(attempt(path.join(other, "profile")), /isolated sibling profile/)
    mkdirSync(path.join(root, "profile"))
    await assert.rejects(attempt(path.join(root, "profile")), /isolated sibling profile/)
    assert.equal(touched, false)
    assert.equal(readFileSync(path.join(workspace, "proof.txt"), "utf8"), "before\n")
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})

test("a workspace reached through a directory link still gets its own sibling profile", async () => {
  // macOS keeps the temp directory behind a symlink (/var -> /private/var). A caller that builds
  // the workspace and profile from the linked path must not be refused as a foreign profile.
  const f = await fixture()
  const base = realpathSync(process.env["TMPDIR"] ?? tmpdir())
  const real = mkdtempSync(path.join(base, "bw-siwc-real-"))
  const link = path.join(base, `bw-siwc-link-${randomUUID()}`)
  symlinkSync(real, link, "junction")
  const workspace = path.join(link, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "proof.txt"), "before\n")
  let responses = 0
  const fetchImpl: NonNullable<
    import("../../src/standalone/siwc-http.ts").ProofHTTPOptions["fetchImpl"]
  > = (url, init) => {
    if (String(url).endsWith("/responses") && responses++ > 0)
      f.setStream(
        sse([
          completed([
            {
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "No checks were run; unverified." }],
            },
          ]),
        ]),
      )
    return f.fetchImpl(url, init)
  }
  try {
    const result = await runProofTask({
      workspace,
      paths: paths({ BASHWINK_HOME: path.join(link, "profile") }),
      model: "fixture-model",
      getAccessToken: () => f.token,
      acceptNoHardOutputCap: true,
      env: {},
      fetchImpl,
      confirmAction: async () => true,
    })
    assert.equal(result.claimStatus, "done_unverified")
    assert.equal(readFileSync(path.join(real, "workspace", "proof.txt"), "utf8"), "after\n")
  } finally {
    await f.close()
    unlinkSync(link)
    rmSync(real, { recursive: true, force: true })
  }
})

test("proof respects requested maxRequests rather than broadening it", async () => {
  const f = await fixture()
  const root = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-budget-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "proof.txt"), "before\n")
  try {
    const result = await runProofTask({
      workspace,
      paths: paths({ BASHWINK_HOME: path.join(root, "profile") }),
      model: "fixture-model",
      getAccessToken: () => f.token,
      acceptNoHardOutputCap: true,
      env: {},
      fetchImpl: f.fetchImpl,
      budgets: { maxRequests: 1 },
      confirmAction: async () => true,
    })
    assert.equal(result.requests, 1)
    assert.equal(result.outcome, "budget_stopped")
  } finally {
    await f.close()
    rmSync(root, { recursive: true, force: true })
  }
})

for (const failure of ["signature", "algorithm", "expiry", "auth-expiry", "token-http"]) {
  test(`registration rejects ${failure} and has no inference fallback`, async () => {
    const f = await fixture()
    try {
      const r = f.registration()
      if (failure === "signature") f.breakSignature()
      if (failure === "algorithm") f.setAlgorithm("none")
      if (failure === "expiry") {
        const session = await r.finish(f.callback(r))
        f.advanceClock(3_600_001)
        assert.throws(session.getAccessToken, /expired/)
        return
      }
      if (failure === "auth-expiry") f.advanceClock(300_000)
      if (failure === "token-http") f.setTokenStatus(400)
      await assert.rejects(r.finish(f.callback(r)))
      assert.ok(!f.calls.some((c) => c.url === "/v1/responses"))
    } finally {
      await f.close()
    }
  })
}
test("an unlabelled response must still be a complete, scoped event stream", async () => {
  const f = await fixture()
  try {
    f.setContentType("")
    const adapter = createResponsesAdapter(() => f.token, {
      fetchImpl: f.fetchImpl,
      acceptNoHardOutputCap: true,
    })
    for (const invalid of ["", '{"status":"completed"}', sse([completed([edit])]).trimEnd()]) {
      f.setStream(invalid)
      await assert.rejects(adapter(request))
    }
    f.setStream(sse([completed([edit])]))
    const result = await adapter(request)
    assert.deepEqual(
      result.toolCalls.map((call) => call.name),
      ["edit_file"],
    )
  } finally {
    await f.close()
  }
})

test("unexpected response format reports only an allowlisted media category", async () => {
  const f = await fixture()
  try {
    f.setContentType("application/json; private=do-not-log-header")
    f.setStream('{"private":"do-not-log-body"}')
    const adapter = createResponsesAdapter(() => f.token, {
      fetchImpl: f.fetchImpl,
      acceptNoHardOutputCap: true,
    })
    await assert.rejects(adapter(request), {
      message:
        "Proof rejected Responses stream: Expected an event-stream content type (received JSON); no tools dispatched",
    })
  } finally {
    await f.close()
  }
})

for (const failure of [
  "redirect",
  "quota",
  "wrong-content-type",
  "byte-limit",
  "credential-echo",
  "encoded-credential-echo",
  "encoded-call-id",
]) {
  test(`transport rejects ${failure} without tools or leaked exception`, async () => {
    const f = await fixture()
    try {
      if (failure === "redirect") f.setStatus(307)
      if (failure === "quota") f.setStatus(429)
      if (failure === "wrong-content-type") f.setContentType("application/json")
      if (failure === "credential-echo")
        f.setStream(
          sse([
            completed([
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: f.token }],
              },
            ]),
          ]),
        )
      const adapter = createResponsesAdapter(() => f.token, {
        fetchImpl: f.fetchImpl,
        acceptNoHardOutputCap: true,
      })
      await assert.rejects(
        (async () => {
          if (failure.startsWith("encoded-")) {
            const output =
              failure === "encoded-call-id"
                ? [{ ...edit, call_id: f.token }]
                : [
                    {
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: f.token }],
                    },
                  ]
            const escaped = [...f.token]
              .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
              .join("")
            f.setStream(
              sse([completed(output)])
                .split(f.token)
                .join(escaped),
            )
          }
          return adapter({
            ...request,
            ...(failure === "byte-limit" ? { maxResponseBytes: 32 } : {}),
          })
        })(),
        (error: Error) => !error.message.includes(f.token),
      )
      assert.equal(f.calls.length, 1)
    } finally {
      await f.close()
    }
  })
}
test("unexpected approval callback result fails closed without mutation", async () => {
  const f = await fixture()
  const root = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-deny-default-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, "proof.txt"), "before\n")
  let responses = 0
  const fetchImpl: NonNullable<
    import("../../src/standalone/siwc-http.ts").ProofHTTPOptions["fetchImpl"]
  > = (url, init) => {
    if (String(url).endsWith("/responses") && responses++ > 0)
      f.setStream(
        sse([
          completed([
            {
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "Not verified." }],
            },
          ]),
        ]),
      )
    return f.fetchImpl(url, init)
  }
  try {
    await runProofTask({
      workspace,
      paths: paths({ BASHWINK_HOME: path.join(root, "profile") }),
      model: "fixture-model",
      getAccessToken: () => f.token,
      acceptNoHardOutputCap: true,
      env: {},
      fetchImpl,
      confirmAction: async () => undefined as never,
    })
    assert.equal(readFileSync(path.join(workspace, "proof.txt"), "utf8"), "before\n")
  } finally {
    await f.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("policy honors smaller inherited request/time budgets and explicit zero retries", () => {
  const p = validateProofPolicy({
    acceptNoHardOutputCap: true,
    env: { BASHWINK_MAX_REQUESTS: "1", BASHWINK_MAX_TIME_MS: "50" },
    budgets: { maxRequests: 2, maxElapsedMs: 100, maxTransientRetries: 0 },
  })
  assert.equal(p.maxRequests, 1)
  assert.equal(p.maxElapsedMs, 50)
  assert.equal(p.maxTransientRetries, 0)
})
test("loopback listener validates fixture registration and closes socket on success", async () => {
  const f = await fixture()
  let callback = ""
  let callbackRequest: Promise<Response> | undefined
  try {
    const session = await listenForRegistration({
      hostId: "urn:uuid:fixture-host",
      fetchImpl: f.fetchImpl,
      now: () => NOW * 1000,
      onAuthorization: (url, uri) => {
        callback = uri
        const params = new URL(url).searchParams
        f.setNonce(params.get("nonce")!)
        callbackRequest = fetch(
          `${uri}?state=${params.get("state")}&code=synthetic-code&client_id=oaiapp_fixture`,
        )
        void callbackRequest.catch(() => undefined)
      },
    })
    assert.equal(session.getAccessToken(), f.token)
    session.dispose()
    const response = await callbackRequest!
    assert.equal(response.status, 200)
    assert.match(await response.text(), /validated/)
    await assert.rejects(fetch(callback))
  } finally {
    await f.close()
  }
})
test("loopback listener timeout closes socket with no token exchange", async () => {
  let callback = ""
  await assert.rejects(
    listenForRegistration({
      hostId: "urn:uuid:fixture-host",
      timeoutMs: 30,
      onAuthorization: (_url, uri) => {
        callback = uri
      },
    }),
    /timeout/,
  )
  await assert.rejects(fetch(callback))
})
test("proof driver help/refusal never signs in, and unknown caps are not ignored", () => {
  for (const args of [["--help"], ["--proof", "--max-output-tokens", "32"], ["--consent-only"]]) {
    const child = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "scripts/standalone/siwc-proof.mjs",
        ...args,
      ],
      { encoding: "utf8", timeout: 10_000 },
    )
    assert.equal(child.status, args[0] === "--help" ? 0 : 1)
    assert.ok(
      !(child.stdout + child.stderr).includes("https://auth.openai.com/api/accounts/authorize?"),
    )
  }
})
