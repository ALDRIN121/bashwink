import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  captureWorkspaceBaseline,
  collectProtectedFileHashesBounded,
} from "../../src/standalone/baseline.ts"

test("a missing workspace cannot produce a complete baseline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-baseline-io-"))
  try {
    const baseline = captureWorkspaceBaseline(path.join(root, "missing"))
    assert.equal(baseline.partial, true)
    assert.match(baseline.partialReason ?? "", /directory/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  "an unreadable nested directory makes the baseline partial",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-baseline-io-"))
    const sub = path.join(root, "private")
    mkdirSync(sub)
    writeFileSync(path.join(sub, "hidden.test.ts"), "test")
    chmodSync(sub, 0)
    try {
      const scan = collectProtectedFileHashesBounded(root)
      assert.equal(scan.partial, true)
      assert.match(scan.partialReason ?? "", /directory/)
    } finally {
      chmodSync(sub, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  "an unreadable protected file makes the baseline partial",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-baseline-io-"))
    const file = path.join(root, "protected.test.ts")
    writeFileSync(file, "test")
    chmodSync(file, 0)
    try {
      const scan = collectProtectedFileHashesBounded(root)
      assert.equal(scan.partial, true)
      assert.match(scan.partialReason ?? "", /file/)
    } finally {
      chmodSync(file, 0o600)
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  "an unreadable protected file after an edit cannot produce verified proof",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-baseline-rescan-"))
    const workspace = path.join(root, "workspace")
    const hidden = path.join(workspace, "hidden.test.js")
    const target = path.join(workspace, "sample.test.js")
    mkdirSync(workspace)
    writeFileSync(hidden, "// protected\n")
    writeFileSync(target, 'const test = require("node:test"); test("ok", () => {});\n')
    const { paths } = await import("../../src/paths.ts")
    const { grantWorkspaceTrust } = await import("../../src/standalone/security.ts")
    const { runTask } = await import("../../src/standalone/task-loop.ts")
    const resolved = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(resolved.config, workspace, "test")
    let call = 0
    try {
      const result = await runTask(
        {
          workspace,
          prompt: "Update test",
          trusted: true,
          config: {
            version: 1,
            endpointType: "local",
            baseURL: "http://127.0.0.1:8080/v1",
            model: "test",
            credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
            updatedAt: "2026-12-07T00:00:00.000Z",
          },
        },
        {
          paths: resolved,
          env: { ...process.env, TEST_PROVIDER_KEY: "test-key" },
          confirmAction: async () => "once",
          completeImpl: async () => {
            if (++call === 1) {
              chmodSync(hidden, 0)
              return {
                text: "",
                finishReason: "tool_calls",
                toolInputErrors: [],
                toolCalls: [
                  {
                    id: "edit",
                    name: "edit_file",
                    input: {
                      path: "sample.test.js",
                      oldText: 'test("ok", () => {})',
                      newText: 'test("works", () => {})',
                    },
                  },
                ],
              }
            }
            return { text: "Done.", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
          },
        },
      )
      assert.equal(result.proofPack?.unobservableMutations, true)
      assert.equal(result.proofPack?.verified, false)
      assert.match(
        result.proofPack?.unverifiedReasons.join(" ") ?? "",
        /could not be fully observed/,
      )
    } finally {
      chmodSync(hidden, 0o600)
      rmSync(root, { recursive: true, force: true })
    }
  },
)
