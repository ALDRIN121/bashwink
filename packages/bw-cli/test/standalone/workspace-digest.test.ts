import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { captureWorkspaceTreeDigest } from "../../src/standalone/workspace-digest.ts"

test("workspace digest detects content changes and refuses incomplete trees", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-tree-"))
  try {
    mkdirSync(path.join(root, "src"))
    writeFileSync(path.join(root, "src", "file.ts"), "one")
    const first = captureWorkspaceTreeDigest(root)
    assert.ok(first.digest)
    assert.equal(captureWorkspaceTreeDigest(root).digest, first.digest)
    writeFileSync(path.join(root, "src", "file.ts"), "two")
    assert.notEqual(captureWorkspaceTreeDigest(root).digest, first.digest)
    assert.equal(captureWorkspaceTreeDigest(root, { maxFiles: 0 }).digest, undefined)
    symlinkSync("src/file.ts", path.join(root, "link"))
    assert.equal(captureWorkspaceTreeDigest(root).digest, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
