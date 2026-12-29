import dns from "node:dns"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net"
import { Readable, pipeline, type Transform } from "node:stream"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"

/**
 * Node gives each address of a host 250 ms to finish the TCP handshake and then moves on to the
 * next one. When the round trip to the provider takes longer than that, every address but the
 * last is dropped, so each request waits 250 ms per address before it connects (#122). One
 * second covers intercontinental and satellite links and still skips a dead address quickly.
 * It is set for the process because `fetch` (model discovery) has no per-request option, and a
 * higher value from `--network-family-autoselection-attempt-timeout` is kept.
 */
const CONNECT_ATTEMPT_TIMEOUT_MS = 1_000
if (getDefaultAutoSelectFamilyAttemptTimeout() < CONNECT_ATTEMPT_TIMEOUT_MS) {
  setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS)
}

function responseBody(message: IncomingMessage): ReadableStream<Uint8Array> {
  const encodings = (message.headers["content-encoding"] ?? "").toLowerCase().split(/\s*,\s*/)
  const decoders: Transform[] = []
  // Decode in reverse order. Leave bodies with unsupported encodings intact.
  if (encodings.every((value) => /^(gzip|x-gzip|deflate|x-deflate|br|identity)?$/.test(value))) {
    for (const value of encodings.reverse()) {
      if (value === "gzip" || value === "x-gzip") decoders.push(createGunzip())
      else if (value === "deflate" || value === "x-deflate") decoders.push(createInflate())
      else if (value === "br") decoders.push(createBrotliDecompress())
    }
  }
  const output = decoders.at(-1) ?? message
  if (decoders.length > 0) pipeline([message, ...decoders], () => undefined)
  return Readable.toWeb(output, {
    strategy: { highWaterMark: output.readableHighWaterMark, size: (chunk) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>
}

export async function requestProviderCompletion(
  endpoint: string,
  requestHeaders: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<Response> {
  const url = new URL(endpoint)
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("Provider endpoint must use HTTP or HTTPS without embedded credentials.")
  }
  const headers = new Headers(requestHeaders)
  if (!headers.has("Accept-Encoding")) headers.set("Accept-Encoding", "gzip, deflate, br")
  headers.delete("Transfer-Encoding")
  headers.set("Content-Length", String(Buffer.byteLength(body)))

  // The request signal destroys the underlying socket, including during DNS
  // resolution and address fallback. Fetch can reject before its socket stops.
  const request = url.protocol === "https:" ? httpsRequest : httpRequest
  return await new Promise<Response>((resolve, reject) => {
    const pending = request(
      url,
      {
        method: "POST",
        headers: Object.fromEntries(headers),
        signal,
        lookup: (hostname, options, callback) => {
          dns.lookup(hostname, options, (error, address, family) => {
            if (!signal.aborted) callback(error, address, family)
          })
        },
      },
      (message) => {
        try {
          const responseHeaders = new Headers()
          for (const [name, value] of Object.entries(message.headers)) {
            if (value !== undefined) responseHeaders.set(name, String(value))
          }
          const status = message.statusCode ?? 500
          const noBody = status === 204 || status === 205 || status === 304
          if (noBody) message.resume()
          resolve(
            new Response(noBody ? null : responseBody(message), {
              status,
              statusText: message.statusMessage ?? "",
              headers: responseHeaders,
            }),
          )
        } catch (error) {
          message.destroy()
          reject(error)
        }
      },
    )
    pending.once("error", reject)
    pending.once("upgrade", (_, socket) => {
      socket.destroy()
      reject(new Error("Provider requested an unexpected HTTP protocol upgrade."))
    })
    pending.end(body)
  })
}
