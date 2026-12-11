/** Proof-only fixed-origin transport. No retries, redirects, credential files or child processes. */
import { ProviderRequestError } from "./provider.ts"

const ENDPOINTS = new Set([
  "https://auth.openai.com/api/accounts/oauth/token",
  "https://auth.openai.com/.well-known/jwks.json",
  "https://api.openai.com/v1/models",
  "https://api.openai.com/v1/responses",
])
export interface ProofHTTPOptions {
  /** Test seam: live callers must omit this. Endpoint selection itself is never configurable. */
  readonly fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number | undefined
  readonly maxResponseBytes?: number | undefined
}

export async function requestProofText(
  endpoint: string,
  init: RequestInit,
  options: ProofHTTPOptions = {},
): Promise<{ text: string; contentType: string }> {
  if (!ENDPOINTS.has(endpoint)) throw new Error("Unapproved proof endpoint")
  const timeoutMs = options.timeoutMs ?? 30_000
  const maxBytes = options.maxResponseBytes ?? 4 * 1024 * 1024
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  )
    throw new Error("Invalid proof transport limits")
  if (options.signal?.aborted)
    throw new ProviderRequestError("cancelled", "Proof request cancelled")
  const ac = new AbortController()
  let timedOut = false
  const onAbort = () => ac.abort()
  options.signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, timeoutMs)
  let reader:
    | Pick<
        import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>,
        "read" | "cancel" | "releaseLock"
      >
    | undefined
  try {
    const response = await (options.fetchImpl ?? fetch)(endpoint, {
      ...init,
      signal: ac.signal,
      redirect: "manual",
    })
    if (!response.ok) {
      await response.body?.cancel()
      // Do not include remote error bodies, URL parameters, headers or exception text.
      throw new ProviderRequestError(
        response.status >= 300 && response.status < 400 ? "redirect_refused" : "http_error",
        `Proof HTTP request refused (status ${response.status})`,
      )
    }
    if (!response.body) throw new Error("Missing body")
    reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (ac.signal.aborted) throw new Error("Aborted")
      if (done) break
      size += value.byteLength
      if (size > maxBytes)
        throw new ProviderRequestError(
          "response_too_large",
          "Proof response exceeded byte safety limit (not a token cap)",
        )
      chunks.push(value)
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
    return { text, contentType: response.headers.get("content-type") ?? "" }
  } catch (error) {
    if (timedOut) throw new ProviderRequestError("timeout", "Proof request timeout")
    if (options.signal?.aborted)
      throw new ProviderRequestError("cancelled", "Proof request cancelled")
    if (error instanceof ProviderRequestError) throw error
    throw new ProviderRequestError(
      "network_error",
      "Proof request failed; no credentials or remote error text recorded",
    )
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
    await reader?.cancel().catch(() => undefined)
    reader?.releaseLock()
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid proof response object")
  return value as Record<string, unknown>
}
export function nonempty(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new Error("Invalid proof response string")
  return value
}
export function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("Invalid proof response lifetime")
  return value
}
