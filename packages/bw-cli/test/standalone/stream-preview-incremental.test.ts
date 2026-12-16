import assert from "node:assert/strict"
import test from "node:test"
import {
  MAX_PENDING_CHARS,
  createStreamingPreview,
  renderStreamingPreview,
} from "../../src/standalone/stream-preview.ts"

function chunksOf(text: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) {
    out.push(text.slice(0, i + size))
  }
  return out
}

test("R05: incremental preview matches the one-shot preview for every chunk (secrets, blocks, unicode)", () => {
  // Assembled at runtime: the tree carries no credential-shaped literal.
  const secret = "sk-" + "livesecret0123456789abcdefXYZ"
  const bodies = [
    `plain response ${"x".repeat(50)} with key ${secret} inside and tail`,
    `starts with a key ghp_${"A1b2C3d4E5".repeat(4)} then continues normally`,
    "unicode \u00e9\u00e8 \ud83d\ude00 tail text here",
    `Bearer ${"Zq9".repeat(12)} token then words`,
    `active secret test livesecretpart and more words after it`,
  ]
  for (const body of bodies) {
    for (const size of [1, 3, 7, 64]) {
      const session = createStreamingPreview({ activeSecret: secret })
      for (const cumulative of chunksOf(body, size)) {
        const incremental = session.update(cumulative)
        const oneShot = renderStreamingPreview(cumulative, secret)
        assert.equal(
          incremental,
          oneShot,
          `body=${body.slice(0, 24)} size=${size} at len=${cumulative.length}`,
        )
      }
    }
  }
})

test("R05: a private-key block is never previewed raw; final preview matches one-shot", () => {
  const body = "-----BEGIN " + "PRIVATE KEY-----\nMIIabc\n-----END " + "PRIVATE KEY----- after"
  for (const size of [1, 3, 7, 64]) {
    const session = createStreamingPreview()
    let last = ""
    for (const cumulative of chunksOf(body, size)) {
      last = session.update(cumulative)
      assert.equal(last.includes("MIIabc"), false, `raw body leaked at len=${cumulative.length}`)
      assert.equal(
        last.includes("BEGIN PRIVATE KEY"),
        false,
        `raw header leaked at len=${cumulative.length}`,
      )
    }
    assert.equal(last, renderStreamingPreview(body))
  }
})

test("R05: incremental work is linear in response length (not quadratic over chunks)", () => {
  const session = createStreamingPreview()
  const chunk = "a".repeat(1000)
  let cumulative = ""
  for (let i = 0; i < 200; i += 1) {
    cumulative += chunk
    session.update(cumulative)
  }
  const stats = session.stats
  // 200 chunks x 1000 chars: cumulative total is ~200x the delta work.
  assert.equal(stats.newCharsProcessed, 200_000)
  assert.equal(stats.updates, 200)
  assert.ok(stats.firstSafeOutputAt !== undefined && stats.firstSafeOutputAt <= 1000)
})

test("R05: the unresolved secret tail is withheld while earlier safe text is shown", () => {
  const session = createStreamingPreview()
  assert.equal(session.update("hello sk-"), "hello ")
  assert.equal(session.update("hello sk-abc"), "hello ")
  const visible = session.update("hello sk-abc interrupted")
  assert.equal(visible, "hello sk-abc interrupted")
  assert.ok(session.stats.firstSafeOutputAt !== undefined)
})

test("R05: withheld unresolved tail stays bounded (unterminated private key)", () => {
  const session = createStreamingPreview()
  let cumulative = "-----BEGIN " + "PRIVATE KEY-----\n"
  session.update(cumulative)
  const big = "A".repeat(2000)
  for (let i = 0; i < 80; i += 1) {
    cumulative += big
    session.update(cumulative)
  }
  assert.ok(session.stats.peakPendingChars <= MAX_PENDING_CHARS)
  assert.equal(session.update(cumulative), "", "unterminated key never previewed")
})

test("R05: a shorter text resets the session (fresh response)", () => {
  const session = createStreamingPreview()
  session.update("first response text")
  const restarted = session.update("new")
  assert.equal(restarted, "new")
  assert.equal(session.stats.newCharsProcessed, "first response text".length + 3)
})
