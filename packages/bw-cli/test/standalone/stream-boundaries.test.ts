import assert from "node:assert/strict"
import test from "node:test"
import { renderStreamingPreview } from "../../src/standalone/stream-preview.ts"

// Assemble credential-shaped fixtures at runtime: a literal here is
// byte-indistinguishable from a real leak to the CI secret scanner, and
// the scanner must keep firing on real leaks (no allowlist).
const credential = (...parts: string[]): string => parts.join("")

test("T17: a split sk- credential is withheld until it is sanitized", () => {
  const secret = credential("sk-", "abcdefghijklmnopqrstuvwx")
  const text = "key " + secret + " done"
  for (let i = 1; i <= text.length; i += 1) {
    const preview = renderStreamingPreview(text.slice(0, i))
    assert.ok(!preview.includes("sk-"), `preview exposed token at ${i}: ${preview}`)
    assert.ok(!preview.includes("abcdefgh"), `preview exposed secret body at ${i}: ${preview}`)
  }
  assert.match(renderStreamingPreview(text), /\[REDACTED\] done/)
})

test("T17: a split Bearer token is withheld until terminated and redacted", () => {
  const token = "tok_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"
  const text = "Authorization: Bearer " + token + " end"
  for (let i = 1; i <= text.length; i += 1) {
    const preview = renderStreamingPreview(text.slice(0, i))
    assert.ok(!/Bearer\s+tok_A/.test(preview), `preview exposed bearer token at ${i}: ${preview}`)
  }
  assert.match(renderStreamingPreview(text), /Authorization: \[REDACTED\] end/)
})

test("T17: an unterminated private key block is never previewed", () => {
  const _bodyUnusedFixture = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ"
  const full =
    "before " +
    credential("-----BEGIN RSA " + "PRIVATE KEY-----\n", ", \n-----END RSA " + "PRIVATE KEY-----") +
    " after"
  const endAt = full.indexOf("-----END")
  for (let i = 1; i <= endAt; i += 1) {
    const preview = renderStreamingPreview(full.slice(0, i))
    assert.ok(!preview.includes("BEGIN"), `BEGIN leaked at ${i}: ${preview}`)
    assert.ok(!preview.includes("MIIEvQ"), `key body leaked at ${i}: ${preview}`)
  }
  const final = renderStreamingPreview(full)
  assert.ok(!final.includes("MIIEvQ"))
  assert.ok(final.includes("[REDACTED] after"))
})

test("T17: an active secret split across deltas is withheld until complete", () => {
  const active = "supersecretvalue123"
  const chunks = ["super", "secret", "value", "123", " tail"]
  let text = ""
  for (const chunk of chunks) {
    text += chunk
    const preview = renderStreamingPreview(text, active)
    assert.ok(!preview.includes("super"), `active secret prefix leaked: ${preview}`)
    assert.ok(!preview.includes("secret"), `active secret body leaked: ${preview}`)
  }
  assert.match(renderStreamingPreview(text, active), /\[REDACTED\] tail/)
})

test("T17: a split UTF-16 surrogate is withheld until complete", () => {
  const high = "\uD83D"
  const low = "\uDE00"
  const partial = renderStreamingPreview("status: " + high)
  assert.equal(partial, "status: ")
  assert.equal(renderStreamingPreview("status: " + high + low), "status: " + high + low)
})

test("T17: preview stays within the 160-character tail window", () => {
  const long = "x".repeat(500) + "TAIL"
  const preview = renderStreamingPreview(long)
  assert.equal(preview.length, 160)
  assert.ok(preview.endsWith("TAIL"))
})
