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

async function runManualCase() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-audit-manual-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const rawWorkspace = path.join(root, "workspace")
  mkdirSync(rawWorkspace)
  writeFileSync(path.join(rawWorkspace, "a.test.cjs"), 'require("node:test")("ok", () => {})\n')
  writeFileSync(path.join(rawWorkspace, "b.js"), "first\n")
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, rawWorkspace, "fixture")
  const boundary = createBoundaryContext(rawWorkspace, dirs, config)
  const workspace = boundary.workspace
  createStandaloneContract(dirs.data, workspace, {
    objective: "Check example",
    allowedPaths: ["a.test.cjs", "b.js"],
    criteria: [
      { id: "works", statement: "Example runs and passes", command: "node --test a.test.cjs" },
      { id: "appearance", statement: "Review layout" },
    ],
  })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  let turn = 0
  const result = await runTask(
    {
      workspace,
      prompt: "Check example",
      trusted: true,
      config,
      contract,
      permissionMode: "manual",
    },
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
                  input: { command: "node", args: ["--test", "a.test.cjs"] },
                },
              ],
              toolInputErrors: [],
            }
          : { text: "Done", finishReason: "stop", toolCalls: [], toolInputErrors: [] },
    },
  )
  assert.equal(result.claimStatus, "done_unverified")
  const io = {
    write: () => {},
    writeError: () => {},
    ask: async () => null,
    close: () => {},
  }
  const env = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    BASHWINK_HOME: path.join(root, "home"),
  }
  const review = (verdict: "pass" | "fail") =>
    runStandalone(
      [
        "proof",
        "review",
        result.runId,
        "--criterion",
        "appearance",
        "--verdict",
        verdict,
        "--by",
        "qa-human",
      ],
      { cwd: workspace, io: io as never, env, paths: dirs } as never,
    )
  const savedClaim = () =>
    JSON.parse(readFileSync(path.join(dirs.data, "runs", `${result.runId}.json`), "utf8"))
  return { root, workspace, dirs, result, review, savedClaim, cleanup }
}

test("AUDIT-092: manual review on an unchanged tree upgrades with attribution", async () => {
  const c = await runManualCase()
  try {
    const code = await c.review("pass")
    assert.equal(code, 0)
    const saved = c.savedClaim()
    assert.equal(saved.claimStatus, "verified")
    assert.equal(verifyProofPack(saved.proofPack).ok, true)
    const criterion = saved.proofPack.criteria.find((x: { id: string }) => x.id === "appearance")
    assert.equal(criterion.status, "passed")
    assert.equal(criterion.via, "manual")
    assert.equal(criterion.reviewedBy, "qa-human")
  } finally {
    c.cleanup()
  }
})

test("AUDIT-092: manual review after the tree changed must not verify the new bytes", async () => {
  const c = await runManualCase()
  try {
    // Change a contract file between the run and the review.
    const bPath = path.join(c.workspace, "b.js")
    writeFileSync(bPath, "revised after run\n")
    const code = await c.review("pass")
    assert.equal(code, 0, "the review is still recorded as an attributed observation")
    const saved = c.savedClaim()
    assert.notEqual(
      saved.claimStatus,
      "verified",
      "review bound to the old tree digest verified a changed tree",
    )
    // The recorded manual outcome stays attributable to the historical final
    // tree, but the claim must remain unverified for the current bytes.
    const review = saved.proofPack.manualReviews?.[0]
    assert.equal(review?.criterionId, "appearance")
    assert.equal(review?.verdict, "pass")
    assert.equal(
      saved.proofPack.criteria.find((x: { id: string }) => x.id === "appearance")?.status,
      "passed",
    )
  } finally {
    c.cleanup()
  }
})
