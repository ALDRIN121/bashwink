import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  DIGEST_POLICIES,
  captureWorkspaceTreeDigest,
  crossPolicyFinding,
  resolveDigestPolicy,
} from "../../src/standalone/workspace-digest.ts"

test("T08: scan policies carry ids and the large profile covers a 256 MiB tree", () => {
  assert.equal(DIGEST_POLICIES.fast.id, "fast-v1")
  assert.equal(DIGEST_POLICIES.large.id, "large-v1")
  assert.ok(DIGEST_POLICIES.large.maxBytes >= 256 * 1024 * 1024)
  assert.ok(DIGEST_POLICIES.large.maxFiles >= 100_000)
  assert.ok(DIGEST_POLICIES.large.maxElapsedMs >= DIGEST_POLICIES.fast.maxElapsedMs)
})

test("T08: results carry the bound policy id and the policy id is bound to the digest", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-digest-policy-"))
  try {
    mkdirSync(path.join(root, "src"))
    writeFileSync(path.join(root, "src", "a.ts"), "alpha")
    const fast = captureWorkspaceTreeDigest(root)
    const large = captureWorkspaceTreeDigest(root, { policy: "large" })
    assert.equal(fast.policy, "fast-v1")
    assert.equal(large.policy, "large-v1")
    assert.equal(typeof fast.digest, "string")
    assert.equal(typeof large.digest, "string")
    // T08 item 2: the policy identity is part of the digest preimage, so a
    // digest captured under one policy can never justify freshness under another.
    assert.notEqual(large.digest, fast.digest)
    assert.equal(captureWorkspaceTreeDigest(root).digest, fast.digest)
    assert.equal(captureWorkspaceTreeDigest(root, { policy: "large" }).digest, large.digest)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T08: an undersized profile refuses without a partial digest", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-digest-policy-"))
  try {
    writeFileSync(path.join(root, "big.bin"), Buffer.alloc(64, 7))
    const refused = captureWorkspaceTreeDigest(root, { maxBytes: 16 })
    assert.equal(refused.digest, undefined)
    assert.match(refused.reason ?? "", /byte limit/)
    assert.equal(refused.policy, "custom")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T08: same-size content change, rename, new and deleted files change the digest", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-digest-policy-"))
  try {
    mkdirSync(path.join(root, "src"))
    writeFileSync(path.join(root, "src", "a.ts"), "alpha")
    writeFileSync(path.join(root, "src", "b.ts"), "bravo")
    const base = captureWorkspaceTreeDigest(root, { policy: "large" }).digest
    assert.ok(base)
    writeFileSync(path.join(root, "src", "a.ts"), "ALPHA")
    const edited = captureWorkspaceTreeDigest(root, { policy: "large" }).digest
    assert.notEqual(edited, base)
    renameSync(path.join(root, "src", "b.ts"), path.join(root, "src", "c.ts"))
    const renamed = captureWorkspaceTreeDigest(root, { policy: "large" }).digest
    assert.notEqual(renamed, edited)
    writeFileSync(path.join(root, "src", "d.ts"), "delta")
    const added = captureWorkspaceTreeDigest(root, { policy: "large" }).digest
    assert.notEqual(added, renamed)
    rmSync(path.join(root, "src", "d.ts"))
    const removed = captureWorkspaceTreeDigest(root, { policy: "large" }).digest
    assert.equal(removed, renamed)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T08: non-Git folders hash cleanly and refusals are explicit", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-digest-policy-"))
  try {
    writeFileSync(path.join(root, "note.md"), "hello")
    const clean = captureWorkspaceTreeDigest(root)
    assert.equal(typeof clean.digest, "string")
    const empty = captureWorkspaceTreeDigest(root, { maxFiles: 0 })
    assert.equal(empty.digest, undefined)
    assert.match(empty.reason ?? "", /entry limit/)
    assert.equal(empty.policy, "custom")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T08: enumeration reports the lexicographically first problem deterministically", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-digest-policy-"))
  try {
    writeFileSync(path.join(root, "base.txt"), "x")
    symlinkSync("base.txt", path.join(root, "z-link"))
    symlinkSync("base.txt", path.join(root, "m-link"))
    const result = captureWorkspaceTreeDigest(root)
    assert.equal(result.digest, undefined)
    assert.match(result.reason ?? "", /symbolic link: m-link/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T08: files larger than the read chunk hash identically to one-pass hashing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-digest-policy-"))
  try {
    const data = Buffer.alloc(2 * 1024 * 1024 + 37, 9)
    writeFileSync(path.join(root, "big.bin"), data)
    const digest = captureWorkspaceTreeDigest(root).digest
    assert.equal(typeof digest, "string")
    const entries = [["big.bin", createHash("sha256").update(data).digest("hex")]]
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          policy: {
            id: "fast-v1",
            maxFiles: 20000,
            maxBytes: 64 * 1024 * 1024,
            maxElapsedMs: 5000,
          },
          entries,
        }),
      )
      .digest("hex")
    assert.equal(digest, expected)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R07: cross-policy snapshot comparison is refused with an explicit finding", () => {
  assert.equal(crossPolicyFinding({ policy: "fast-v1" }, { policy: "fast-v1" }), undefined)
  const finding = crossPolicyFinding({ policy: "fast-v1" }, { policy: "large-v1" })
  assert.ok(finding !== undefined)
  assert.match(finding, /cross-policy tree comparison refused/)
  assert.match(finding, /fast-v1.*large-v1/)
})

test("R07: resolveDigestPolicy precedence and unknown-value warning", () => {
  assert.equal(resolveDigestPolicy({}, undefined).name, "fast")
  assert.equal(resolveDigestPolicy({ BASHWINK_DIGEST_POLICY: "large" }).name, "large")
  assert.equal(resolveDigestPolicy({}, "large").name, "large")
  const unknown = resolveDigestPolicy({ BASHWINK_DIGEST_POLICY: "gigantic" })
  assert.equal(unknown.name, "fast", "unknown env value never grows limits")
  assert.match(unknown.warning ?? "", /not recognized/)
})
