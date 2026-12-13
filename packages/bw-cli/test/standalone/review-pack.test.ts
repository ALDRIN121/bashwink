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
import { buildReviewPack, renderReviewPack } from "../../src/standalone/review-pack.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import { runIndependentCheck } from "../../src/standalone/verifier.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

async function runCase() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-reviewpack-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const raw = path.join(root, "workspace")
  mkdirSync(raw)
  writeFileSync(path.join(raw, "a.test.cjs"), 'require("node:test")("ok", () => {})\n')
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, raw, "fixture")
  const workspace = createBoundaryContext(raw, dirs, config).workspace
  createStandaloneContract(dirs.data, workspace, {
    objective: "Check",
    allowedPaths: ["a.test.cjs"],
    criteria: [
      { id: "works", statement: "tests pass", command: "node --test a.test.cjs" },
      { id: "looks", statement: "layout reviewed manually" },
    ],
  })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  let turn = 0
  const result = await runTask(
    { workspace, prompt: "run tests", trusted: true, config, contract, permissionMode: "manual" },
    {
      paths: dirs,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path, BW_TEST_KEY: "k" },
      confirmAction: async () => "once",
      completeImpl: async () =>
        turn++ === 0
          ? {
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
          : { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] },
    },
  )
  return { root, result, dirs, cleanup }
}

test("BW-065: every claim links to evidence or is explicitly unverified", async () => {
  const c = await runCase()
  try {
    const pack = buildReviewPack(c.result.proofPack!)
    const byId = new Map(pack.claims.map((x) => [x.criterionId, x]))
    const works = byId.get("works")!
    assert.equal(works.status, "verified")
    assert.equal(works.via, "command")
    assert.ok(
      works.links.some((l) => l.startsWith("evidence#")),
      JSON.stringify(works.links),
    )

    const looks = byId.get("looks")!
    assert.equal(looks.status, "unverified")
    assert.ok(looks.reason !== undefined && looks.reason.length > 0)

    const rendered = renderReviewPack(pack)
    assert.match(rendered, /UNVERIFIED/)
    assert.match(rendered, /evidence#/)
  } finally {
    c.cleanup()
  }
})

test("BW-065: disagreement between proof and independent verdict is surfaced", async () => {
  // Same runCase shape, but the run itself verifies (single command criterion).
  const root = mkdtempSync(path.join(tmpdir(), "bw-reviewpack-dis-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  try {
    const raw = path.join(root, "workspace")
    mkdirSync(raw)
    writeFileSync(path.join(raw, "a.test.cjs"), 'require("node:test")("ok", () => {})\n')
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(dirs.config, raw, "fixture")
    const workspace = createBoundaryContext(raw, dirs, config).workspace
    createStandaloneContract(dirs.data, workspace, {
      objective: "Check",
      allowedPaths: ["a.test.cjs"],
      criteria: [{ id: "works", statement: "tests pass", command: "node --test a.test.cjs" }],
    })
    const contract = approveActiveContract(dirs.data, workspace, "fixture")
    let turn = 0
    const result = await runTask(
      { workspace, prompt: "run tests", trusted: true, config, contract, permissionMode: "manual" },
      {
        paths: dirs,
        env: { ...process.env, PATH: process.env.PATH ?? process.env.Path, BW_TEST_KEY: "k" },
        confirmAction: async () => "once",
        completeImpl: async () =>
          turn++ === 0
            ? {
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
            : { text: "done", finishReason: "stop" as const, toolCalls: [], toolInputErrors: [] },
      },
    )
    assert.equal(result.claimStatus, "verified")
    // Independent check without a baseline artifact -> unverified verdict.
    const { report } = runIndependentCheck({
      evidenceFile: result.proofPack!.evidenceFile,
      verifierDir: path.join(root, "verifier"),
      scope: "fixture",
    })
    const pack = buildReviewPack(result.proofPack!, report)
    assert.ok(pack.disagreements.length > 0, JSON.stringify(pack.disagreements))
    assert.ok(pack.risks.some((r) => r.includes("independent")))
  } finally {
    cleanup()
  }
})
