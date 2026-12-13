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
import { verifyProofPack } from "../../src/standalone/proof.ts"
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

function taskEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    BW_TEST_KEY: "fixture-value",
  }
}

async function runCase(testBody: string) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-skip-proof-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  try {
    const workspace = path.join(root, "workspace")
    mkdirSync(workspace)
    writeFileSync(path.join(workspace, "a.test.cjs"), testBody)
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(dirs.config, workspace, "fixture")
    // Boundary-canonical workspace: on macOS tmpdir is under /var (→/private/var);
    // trust/contract/binding keys are canonical, and proof verification compares cwd.
    const boundary = createBoundaryContext(workspace, dirs, config)
    const canonicalWorkspace = boundary.workspace
    createStandaloneContract(dirs.data, canonicalWorkspace, {
      objective: "Check example",
      allowedPaths: ["a.test.cjs"],
      criteria: [
        { id: "works", statement: "Example runs and passes", command: "node --test a.test.cjs" },
      ],
    })
    const contract = approveActiveContract(dirs.data, canonicalWorkspace, "fixture")
    let turn = 0
    const result = await runTask(
      {
        workspace: canonicalWorkspace,
        prompt: "Check example",
        trusted: true,
        config,
        contract,
        permissionMode: "manual",
      },
      {
        paths: dirs,
        env: taskEnv(),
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
                    input: { command: "node", args: ["--test", "a.test.cjs"] },
                  },
                ],
                toolInputErrors: [],
              }
            : { text: "Done", finishReason: "stop", toolCalls: [], toolInputErrors: [] },
      },
    )
    return { result, pack: result.proofPack!, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}

test("AUDIT-092: a passing test positively controls verification", async () => {
  const { result, pack, cleanup } = await runCase('require("node:test")("example", () => {})\n')
  assert.equal(result.claimStatus, "verified")
  assert.equal(pack.criteria[0]?.status, "passed")
  const verdict = verifyProofPack(pack)
  assert.equal(verdict.ok, true, JSON.stringify(verdict.issues))
  cleanup()
})

test("AUDIT-092: a skipped-only suite must not verify (false-verified regression)", async () => {
  const { result, pack, cleanup } = await runCase(
    'require("node:test").skip("example", () => {})\n',
  )
  assert.notEqual(result.claimStatus, "verified", "skipped-only suite verified")
  assert.notEqual(pack.criteria[0]?.status, "passed", "criterion passed on a skipped-only suite")
  // Offline verification must agree: a sealed pack whose only evidence is a
  // skipped-only run cannot claim verified.
  assert.equal(verifyProofPack(pack).ok, pack.verified === false)
  cleanup()
})

test("AUDIT-092: a TODO-only suite must not verify", async () => {
  const { result, pack, cleanup } = await runCase(
    'require("node:test")("example", { todo: true })\n',
  )
  assert.notEqual(result.claimStatus, "verified", "todo-only suite verified")
  assert.notEqual(pack.criteria[0]?.status, "passed")
  cleanup()
})

test("AUDIT-092: a suite with passes and skips still verifies only on observed passes", async () => {
  const body = 'require("node:test")("a", () => {})\nrequire("node:test").skip("b", () => {})\n'
  const { result, pack, cleanup } = await runCase(body)
  assert.equal(result.claimStatus, "verified", "mixed suite with a real pass verifies")
  assert.equal(pack.criteria[0]?.status, "passed")
  cleanup()
})
