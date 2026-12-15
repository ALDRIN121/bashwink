import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
import { runStandalone } from "../../src/standalone/terminal.ts"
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

async function runReporterCase(reporter: string, testBody: string) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-recheck-dot-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const rawWorkspace = path.join(root, "workspace")
  mkdirSync(rawWorkspace)
  writeFileSync(path.join(rawWorkspace, "a.test.cjs"), testBody)
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, rawWorkspace, "fixture")
  const boundary = createBoundaryContext(rawWorkspace, dirs, config)
  const workspace = boundary.workspace
  const args = ["--test", `--test-reporter=${reporter}`, "a.test.cjs"]
  createStandaloneContract(dirs.data, workspace, {
    objective: "Run the example",
    allowedPaths: ["a.test.cjs"],
    criteria: [
      { id: "example", statement: "Example ran and passed", command: ["node", ...args].join(" ") },
    ],
  })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  let turn = 0
  const result = await runTask(
    {
      workspace,
      prompt: "Run the example",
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
              finishReason: "tool_calls" as const,
              toolCalls: [{ id: "t", name: "run_command", input: { command: "node", args } }],
              toolInputErrors: [],
            }
          : { text: "Done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] },
    },
  )
  return { result, pack: result.proofPack!, cleanup, dirs, workspace, root }
}

const skipped = 'require("node:test").skip("example", () => {})\n'
const passing = 'require("node:test")("example", () => {})\n'

test("RECHECK-092: skipped-only suite under the dot reporter must not verify", async () => {
  const c = await runReporterCase("dot", skipped)
  try {
    assert.notEqual(c.result.claimStatus, "verified", "dot-reporter skipped-only suite verified")
    assert.notEqual(c.pack.criteria[0]?.status, "passed")
    assert.equal(c.pack.checks[0]?.observedUnparsed, true, "unparsed marker must be sealed")
    assert.equal(verifyProofPack(c.pack).ok, c.pack.verified === false)
  } finally {
    c.cleanup()
  }
})

test("RECHECK-092: passing suite under the dot reporter is still non-affirmative (no summary)", async () => {
  // The dot reporter prints no parseable counts, so even a passing run cannot
  // certify — affirmative evidence requires a readable summary (e.g. TAP).
  const c = await runReporterCase("dot", passing)
  try {
    assert.notEqual(c.result.claimStatus, "verified")
    assert.equal(c.pack.criteria[0]?.status, "failed")
  } finally {
    c.cleanup()
  }
})

test("RECHECK-092: passing suite under TAP positively controls verification", async () => {
  const c = await runReporterCase("tap", passing)
  try {
    assert.equal(c.result.claimStatus, "verified")
    assert.equal(verifyProofPack(c.pack).ok, true)
  } finally {
    c.cleanup()
  }
})

test("RECHECK-092: manual review onto a tampered unverified seal is refused", async () => {
  const c = await runReporterCase("tap", passing)
  try {
    assert.equal(c.result.claimStatus, "verified")
    // Tamper with the saved run record's proof (break the seal) while keeping it unverified-shaped.
    const runFile = path.join(c.dirs.data, "runs", `${c.result.runId}.json`)
    const saved = JSON.parse(readFileSync(runFile, "utf8"))
    saved.proofPack.criteria[0].statement = "tampered statement"
    saved.claimStatus = "done_unverified"
    saved.proofPack.verified = false
    saved.proofPack.claimStatus = "done_unverified"
    writeFileSync(runFile, JSON.stringify(saved))
    const env = {
      ...taskEnv(),
      BASHWINK_HOME: path.join(c.root, "home"),
    }
    const io = { write: () => {}, writeError: () => {}, ask: async () => null, close: () => {} }
    const code = await runStandalone(
      [
        "proof",
        "review",
        c.result.runId,
        "--criterion",
        "example",
        "--verdict",
        "fail",
        "--by",
        "qa",
      ],
      { cwd: c.workspace, io: io as never, env, paths: c.dirs } as never,
    )
    assert.equal(code, 1, "review attached onto a broken seal")
  } finally {
    c.cleanup()
  }
})
