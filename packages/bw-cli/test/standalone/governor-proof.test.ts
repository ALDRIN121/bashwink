import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

async function runAuthChange() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-governor-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const raw = path.join(root, "workspace")
  mkdirSync(raw)
  mkdirSync(path.join(raw, "src"), { recursive: true })
  mkdirSync(path.join(raw, "src", "auth"), { recursive: true })
  writeFileSync(path.join(raw, "src", "auth", "session.ts"), "export const v = 1\n")
  writeFileSync(path.join(raw, "a.test.cjs"), 'require("node:test")("ok", () => {})\n')
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, raw, "fixture")
  const workspace = createBoundaryContext(raw, dirs, config).workspace
  createStandaloneContract(dirs.data, workspace, {
    objective: "Auth change",
    allowedPaths: ["src/auth/session.ts", "a.test.cjs"],
    criteria: [{ id: "works", statement: "tests pass", command: "node --test a.test.cjs" }],
  })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  let turn = 0
  const result = await runTask(
    {
      workspace,
      prompt: "change auth",
      trusted: true,
      config,
      contract,
      permissionMode: "accept-edits",
    },
    {
      paths: dirs,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path, BW_TEST_KEY: "k" },
      confirmAction: async () => "once",
      completeImpl: async () => {
        if (turn++ === 0)
          return {
            text: "",
            finishReason: "tool_calls" as const,
            toolCalls: [
              {
                id: "e1",
                name: "edit_file",
                input: {
                  path: "src/auth/session.ts",
                  oldText: "export const v = 1",
                  newText: "export const v = 2",
                },
              },
            ],
            toolInputErrors: [],
          }
        if (turn === 2)
          return {
            text: "",
            finishReason: "tool_calls" as const,
            toolCalls: [
              {
                id: "t1",
                name: "run_command",
                input: { command: "node", args: ["--test", "a.test.cjs"] },
              },
            ],
            toolInputErrors: [],
          }
        return { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] }
      },
    },
  )
  return { result, cleanup }
}

test("BW-064: auth change without independent evidence + confirmation cannot verify", async () => {
  const c = await runAuthChange()
  try {
    assert.notEqual(
      c.result.claimStatus,
      "verified",
      "auth change verified on self-tier evidence alone",
    )
    assert.ok(
      (c.result.proofPack?.unverifiedReasons ?? []).some((r) => /governor/i.test(r)),
      JSON.stringify(c.result.proofPack?.unverifiedReasons),
    )
  } finally {
    c.cleanup()
  }
})
