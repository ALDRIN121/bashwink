import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { executePreparedCommand } from "../../src/standalone/tools.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "test",
  credential: { kind: "env", variable: "UNUSED_TEST_KEY" },
  updatedAt: "2026-12-07T00:00:00.000Z",
}

test("a command already cancelled before execution cannot create a file", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-cancel-before-spawn-"))
  try {
    const marker = path.join(dir, "ran")
    const abort = new AbortController()
    abort.abort()
    const result = await executePreparedCommand(
      {
        command: process.execPath,
        resolvedExecutable: process.execPath,
        args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
        cwd: dir,
        isWindowsCmdShim: false,
      },
      config,
      { timeoutMs: 5000, signal: abort.signal },
    )
    assert.equal(result.cancelled, true)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("pre-cancelled execution never attempts to spawn a missing executable", async () => {
  const abort = new AbortController()
  abort.abort()
  const result = await executePreparedCommand(
    {
      command: "missing",
      resolvedExecutable: "/nonexistent/bashwink-cancel-test",
      args: [],
      cwd: tmpdir(),
      isWindowsCmdShim: false,
    },
    config,
    { timeoutMs: 5000, signal: abort.signal },
  )
  assert.equal(result.cancelled, true)
  assert.equal(result.output, "")
})
