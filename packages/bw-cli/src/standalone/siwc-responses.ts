/** #134 proof adapter, not an installed provider/profile. Only a completed, scoped edit may dispatch. */
import type { CompleteRequest } from "./provider.ts"
import { ProviderRequestError } from "./provider.ts"
import type { ChatMessage, ProviderCompletion, ToolCall } from "./types.ts"
import { nonempty, object, requestProofText, type ProofHTTPOptions } from "./siwc-http.ts"

const proofEdit = { path: "proof.txt", oldText: "before\n", newText: "after\n" } as const

interface AdapterOptions extends ProofHTTPOptions {
  readonly acceptNoHardOutputCap?: boolean
}

// Construct only with local literals. Never attach provider messages, fields, or parse errors.
class ProofStreamError extends Error {}

function rejectDecodedCredential(value: unknown, token: string): void {
  // JSON escaping must not bypass the raw-wire echo check before data reaches evidence/UI.
  const pending: unknown[] = [value]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === "string" && item.includes(token))
      throw new ProofStreamError("Credential echo")
    if (Array.isArray(item)) pending.push(...item)
    else if (item && typeof item === "object") {
      for (const [key, entry] of Object.entries(item)) {
        if (key.includes(token)) throw new ProofStreamError("Credential echo")
        pending.push(entry)
      }
    }
  }
}
export async function discoverModels(getAccessToken: () => string, options: ProofHTTPOptions = {}) {
  const token = getAccessToken()
  const result = await requestProofText(
    "https://api.openai.com/v1/models",
    { headers: { Authorization: `Bearer ${token}` } },
    options,
  )
  try {
    if (result.text.includes(token)) throw new Error("Credential echo")
    const catalog = object(JSON.parse(result.text))
    rejectDecodedCredential(catalog, token)
    if (!Array.isArray(catalog["models"])) throw new Error("Invalid model catalog")
    return catalog["models"]
      .map(object)
      .filter((m) => m["visibility"] === "list")
      .map((m) => ({ slug: nonempty(m["slug"]), displayName: nonempty(m["display_name"]) }))
  } catch {
    throw new Error("Malformed ChatGPT model catalog")
  }
}

function replay(messages: readonly ChatMessage[]): unknown[] {
  const input: unknown[] = []
  for (const msg of messages) {
    if (msg.role === "system") continue
    if (msg.role === "tool") {
      input.push({ type: "function_call_output", call_id: msg.callId, output: msg.content })
      continue
    }
    if (msg.content) input.push({ role: msg.role, content: msg.content })
    if (msg.role === "assistant")
      for (const call of msg.toolCalls ?? [])
        input.push({
          type: "function_call",
          namespace: "bashwink",
          name: call.name,
          call_id: call.id,
          arguments: JSON.stringify(call.input),
        })
  }
  return input
}

const knownFailureReasons = new Set([
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_usage_unavailable",
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_invalid_user",
  "subscription_sharing_user_unavailable",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
  "invalid_function_parameters",
  "invalid_json_schema",
  "invalid_request_error",
  "server_error",
  "max_output_tokens",
  "content_filter",
])

function optionalField(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined
}

function parseCompletedSSE(text: string): ProviderCompletion {
  // Parse frames only after consuming the entire bounded stream. Never dispatch a delta or
  // output_item.done, including when an error/truncated frame follows response.completed.
  const normalized = text.replace(/\r\n/g, "\n")
  if (!normalized.endsWith("\n\n")) throw new ProofStreamError("Unterminated SSE frame")
  let completed: Record<string, unknown> | undefined
  for (const frame of normalized.split("\n\n")) {
    if (!frame.trim()) continue
    const data: string[] = []
    let eventName: string | undefined
    for (const line of frame.split("\n")) {
      if (line.startsWith(":")) continue
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      else if (line.startsWith("event:")) eventName = line.slice(6).trim()
      else if (!line.startsWith("id:") && !line.startsWith("retry:"))
        throw new ProofStreamError("Invalid SSE line")
    }
    if (!data.length) continue
    const event = object(JSON.parse(data.join("\n")))
    const type = nonempty(event["type"])
    if (eventName && eventName !== type) throw new ProofStreamError("SSE event mismatch")
    if (
      type === "error" ||
      type === "response.failed" ||
      type === "response.incomplete" ||
      type === "response.cancelled"
    ) {
      const response = event["response"]
      const reason =
        event["code"] ??
        optionalField(event["error"] ?? optionalField(response, "error"), "code") ??
        optionalField(optionalField(response, "incomplete_details"), "reason")
      const detail =
        typeof reason === "string" && knownFailureReasons.has(reason) ? `: ${reason}` : ""
      throw new ProofStreamError(`Inference did not complete (${type}${detail})`)
    }
    if (completed) throw new ProofStreamError("Unexpected data after completion")
    if (type === "response.completed") completed = object(event["response"])
    else if (!type.startsWith("response.")) throw new ProofStreamError("Unexpected SSE event")
  }
  if (
    !completed ||
    completed["status"] !== "completed" ||
    completed["error"] != null ||
    completed["incomplete_details"] != null ||
    !Array.isArray(completed["output"])
  )
    throw new ProofStreamError("No authoritative completed response")
  const toolCalls: ToolCall[] = []
  const texts: string[] = []
  for (const raw of completed["output"]) {
    const item = object(raw)
    if (item["type"] === "function_call") {
      if (
        item["status"] !== "completed" ||
        item["namespace"] !== "bashwink" ||
        item["name"] !== "edit_file" ||
        (item["caller"] !== undefined && object(item["caller"])["type"] !== "direct")
      )
        throw new ProofStreamError("Unexpected proof tool")
      const args = nonempty(item["arguments"])
      const input = object(JSON.parse(args))
      // This is a disposable one-edit proof, not a general-purpose editing provider.
      if (
        Object.keys(input).sort().join(",") !== "newText,oldText,path" ||
        Object.entries(proofEdit).some(([key, value]) => input[key] !== value)
      )
        throw new ProofStreamError("Tool exceeds proof scope")
      toolCalls.push({
        id: nonempty(item["call_id"]),
        name: "edit_file",
        input,
        rawArguments: args,
      })
    } else if (item["type"] === "message") {
      if (
        item["status"] !== "completed" ||
        item["role"] !== "assistant" ||
        !Array.isArray(item["content"])
      )
        throw new ProofStreamError("Invalid assistant message")
      for (const rawContent of item["content"]) {
        const content = object(rawContent)
        if (content["type"] !== "output_text" || typeof content["text"] !== "string")
          throw new ProofStreamError("Unsupported assistant content")
        texts.push(content["text"])
      }
    } else if (item["type"] === "reasoning") {
      // Reasoning is not executable. This proof replays tool/text history only; live model
      // compatibility without encrypted reasoning continuation remains NOT_RUN.
      if (item["status"] !== undefined && item["status"] !== "completed")
        throw new ProofStreamError("Incomplete reasoning")
    } else throw new ProofStreamError("Unsupported response output")
  }
  if (toolCalls.length > 1 || (!toolCalls.length && texts.join("").trim() === ""))
    throw new ProofStreamError("Unexpected proof output")
  const rawUsage = completed["usage"]
  let usage: ProviderCompletion["usage"]
  if (rawUsage !== undefined && rawUsage !== null) {
    const u = object(rawUsage)
    const values = [u["input_tokens"], u["output_tokens"], u["total_tokens"]]
    if (
      !values.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0) ||
      (values[2] as number) < (values[0] as number) + (values[1] as number)
    )
      throw new ProofStreamError("Invalid response usage")
    usage = {
      inputTokens: values[0] as number,
      outputTokens: values[1] as number,
      totalTokens: values[2] as number,
    }
  }
  return {
    text: texts.join(""),
    toolCalls,
    toolInputErrors: [],
    finishReason: toolCalls.length ? "tool_calls" : "stop",
    ...(usage ? { usage } : {}),
  }
}

export function createResponsesAdapter(getAccessToken: () => string, options: AdapterOptions = {}) {
  let editReturned = false
  return async (req: CompleteRequest): Promise<ProviderCompletion> => {
    // MUST precede token lookup, inference, and even no-cap opt-in validation. Never silently omit a cap.
    if (req.maxOutputTokens !== undefined)
      throw new Error("ChatGPT preview cannot honor a hard output cap; inference refused")
    if (options.acceptNoHardOutputCap !== true)
      throw new Error("Explicit proof-only acceptance of no hard output cap required")
    if (req.signal?.aborted) throw new ProviderRequestError("cancelled", "Proof request cancelled")
    const token = getAccessToken()
    const result = await requestProofText(
      "https://api.openai.com/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: req.config.model,
          instructions: req.messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n\n"),
          input: replay(req.messages),
          store: false,
          stream: true,
          tools: [
            {
              type: "namespace",
              name: "bashwink",
              description: "One scoped disposable edit, requiring human approval",
              tools: [
                {
                  type: "function",
                  name: "edit_file",
                  description: "Replace the one disposable proof fixture after human approval.",

                  parameters: {
                    type: "object",
                    properties: Object.fromEntries(
                      Object.entries(proofEdit).map(([key, value]) => [
                        key,
                        { type: "string", description: `Exactly ${JSON.stringify(value)}.` },
                      ]),
                    ),
                    required: Object.keys(proofEdit),
                    additionalProperties: false,
                  },
                },
              ],
            },
          ],
        }),
      },
      {
        ...options,
        signal: req.signal ?? options.signal,
        timeoutMs: req.timeoutMs ?? options.timeoutMs,
        maxResponseBytes: req.maxResponseBytes ?? options.maxResponseBytes,
      },
    )
    try {
      if (result.text.includes(token)) throw new ProofStreamError("Credential echo")
      // The live endpoint can omit this header. In that case the same strict parser must
      // still prove a complete stream. An explicit, incompatible type is never sniffed.
      if (result.contentType !== "" && !/^text\/event-stream(?:;|$)/i.test(result.contentType)) {
        const mediaType = result.contentType.split(";", 1)[0]?.trim().toLowerCase()
        let category = "another content type"
        if (mediaType === "application/json") category = "JSON"
        if (mediaType === "text/html") category = "HTML"
        if (mediaType === "text/plain") category = "plain text"
        throw new ProofStreamError(`Expected an event-stream content type (received ${category})`)
      }
      const completion = parseCompletedSSE(result.text)
      rejectDecodedCredential(completion, token)
      if (completion.toolCalls.length) {
        if (editReturned) throw new ProofStreamError("Only one proof edit is allowed")
        editReturned = true
      }
      return completion
    } catch (error) {
      const reason =
        error instanceof ProofStreamError ? error.message : "Invalid JSON or response fields"
      throw new ProviderRequestError(
        "malformed_response",
        `Proof rejected Responses stream: ${reason}; no tools dispatched`,
      )
    }
  }
}
