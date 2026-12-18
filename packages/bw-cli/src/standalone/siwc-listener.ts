/** Single-attempt loopback listener. Never opens a browser or logs a callback/token. */
import { createServer } from "node:http"
import { createRegistration, type ProofSession } from "./siwc-auth.ts"
import type { ProofHTTPOptions } from "./siwc-http.ts"

interface ListenOptions extends ProofHTTPOptions {
  readonly hostId: string
  readonly now?: () => number
  readonly onAuthorization: (url: string, callbackURI: string) => void
}
export async function listenForRegistration(options: ListenOptions): Promise<ProofSession> {
  if (options.signal?.aborted) throw new Error("Registration cancelled")
  let finish: ((url: string) => Promise<ProofSession>) | undefined
  let callbackURI = ""
  let pending = false
  let settle: ((value: ProofSession | Error) => void) | undefined
  const result = new Promise<ProofSession>((resolve, reject) => {
    settle = (value) => (value instanceof Error ? reject(value) : resolve(value))
  })
  // Attach before any callbacks can reject; avoids unhandled rejections during listener setup.
  void result.catch(() => undefined)
  const server = createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8")
    res.setHeader("Cache-Control", "no-store")
    if (req.method !== "GET") {
      res.writeHead(405)
      res.end("GET required")
      return
    }
    if (!req.url?.startsWith("/auth/callback?")) {
      res.writeHead(404)
      res.end("Not found")
      return
    }
    if (pending || !finish) {
      res.writeHead(409)
      res.end("No pending attempt")
      return
    }
    pending = true
    // Use the bound URI, never request Host/Forwarded headers, as the callback origin.
    void finish(callbackURI + req.url.slice("/auth/callback".length)).then(
      (session) => {
        res.end("Bashwink sign-in validated. Return to the terminal.")
        settle?.(session)
      },
      () => {
        res.writeHead(400)
        res.end("Bashwink sign-in rejected. Return to the terminal.")
        settle?.(new Error("Bashwink registration rejected; start a fresh attempt"))
      },
    )
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 10_000
  const ac = new AbortController()
  const onAbort = () => {
    ac.abort()
    settle?.(new Error("Registration cancelled"))
  }
  const timer = setTimeout(() => {
    ac.abort()
    settle?.(new Error("Registration timeout"))
  }, options.timeoutMs ?? 300_000)
  options.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No loopback listener")
    callbackURI = `http://127.0.0.1:${address.port}/auth/callback`
    const registration = createRegistration({
      ...options,
      redirectURI: callbackURI,
      signal: ac.signal,
    })
    finish = registration.finish
    if (options.signal?.aborted) onAbort()
    else options.onAuthorization(registration.authorizationURL, callbackURI)
    return await result
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener("abort", onAbort)
    ac.abort()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
