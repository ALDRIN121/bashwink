import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { verifyProofPack } from "../../src/standalone/proof.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

test("bound real test produces verifiable proof on the final workspace", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-proof-flow-"))
  try {
    const workspace = path.join(root, "workspace")
    mkdirSync(workspace)
    writeFileSync(
      path.join(workspace, "example.test.cjs"),
      'require("node:test")("ok", () => {})\n',
    )
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(dirs.config, workspace, "fixture")
    createStandaloneContract(dirs.data, workspace, {
      objective: "Run test",
      allowedPaths: ["example.test.cjs"],
      criteria: [
        { id: "example", statement: "example passes", command: "node --test example.test.cjs" },
      ],
    })
    const contract = approveActiveContract(dirs.data, workspace, "fixture")
    const config: StandaloneConfig = {
      version: 1,
      endpointType: "local",
      baseURL: "http://127.0.0.1:8080/v1",
      model: "fixture",
      credential: { kind: "env", variable: "BW_TEST_KEY" },
      updatedAt: new Date().toISOString(),
    }
    let turn = 0
    const result = await runTask(
      { workspace, prompt: "Run test", trusted: true, config, contract, permissionMode: "manual" },
      {
        paths: dirs,
        env: {
          ...process.env,
          PATH: process.env.PATH ?? process.env.Path,
          BW_TEST_KEY: "fixture-value",
        },
        confirmAction: async () => "once",
        completeImpl: async () =>
          turn++ === 0
            ? {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "test",
                    name: "run_command",
                    input: { command: "node", args: ["--test", "example.test.cjs"] },
                  },
                ],
                toolInputErrors: [],
              }
            : { text: "Done", finishReason: "stop", toolCalls: [], toolInputErrors: [] },
      },
    )
    assert.equal(result.claimStatus, "verified")
    assert.equal(result.proofPack?.criteria[0]?.status, "passed")
    assert.equal(verifyProofPack(result.proofPack!).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
