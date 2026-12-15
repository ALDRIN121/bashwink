import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runStandalone } from "../../src/standalone/terminal.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import { loadRunRecord } from "../../src/standalone/security.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

function ioCapture() {
  const out: string[] = []
  return {
    out,
    io: {
      write: (s: string) => {
        out.push(s)
      },
      writeError: (s: string) => {
        out.push(s)
      },
      ask: async () => null,
      close: () => {},
    },
  }
}

async function runOk(root: string, name: string, dirs: ReturnType<typeof paths>) {
  const raw = path.join(root, name)
  mkdirSync(raw)
  writeFileSync(path.join(raw, "a.test.cjs"), 'require("node:test")("ok", () => {})\n')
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
    { workspace, prompt: "run", trusted: true, config, contract, permissionMode: "manual" },
    {
      paths: dirs,
      env: {
        ...process.env,
        PATH: process.env.PATH ?? process.env.Path,
        BW_TEST_KEY: "k",
        BASHWINK_HOME: dirs.config,
      },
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
  return { workspace, result }
}

test("RECHECK3-BW065: ReviewPack never adopts another project's independent report", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-packbind-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    const a = await runOk(root, "projA", dirs)
    const b = await runOk(root, "projB", dirs)
    void b

    // Plant a foreign "pass" report (project B's contract/workspace) newest.
    const reportsDir = path.join(dirs.data, "verifier-reports")
    mkdirSync(reportsDir, { recursive: true })
    writeFileSync(
      path.join(reportsDir, "report-foreign.json"),
      JSON.stringify({
        version: 1,
        independent: true,
        generatedAt: new Date().toISOString(),
        scope: "foreign",
        binding: {
          workspace: b.workspace,
          contractId: "ctr_foreign",
          contractRevision: 1,
          evidenceDigest: "f".repeat(64),
        },
        verdict: "pass",
        findings: ["other.test.cjs independent pass"],
        comparisons: [
          { criterionId: "other", classification: "fixed", testPath: "other.test.cjs" },
        ],
      }),
    )

    const cap = ioCapture()
    const code = await runStandalone(["proof", "review-pack", a.result.runId], {
      cwd: a.workspace,
      io: cap.io as never,
      env: { ...process.env, BASHWINK_HOME: dirs.config },
      paths: dirs,
    } as never)
    assert.equal(code, 0)
    const text = cap.out.join("")
    assert.ok(!text.includes("other.test.cjs"), "foreign report leaked into A's pack")
    assert.match(text, /Independent verification: unknown/)

    // Positive control: a report bound to A's exact run attaches (R3-004:
    // runId + candidate final-tree digest + sealed evidence range).
    const runRecord = loadRunRecord(dirs.data, a.result.runId)!
    const digest = createHash("sha256")
      .update(readFileSync(a.result.proofPack!.evidenceFile))
      .digest("hex")
    void digest
    const bound = a.result.proofPack!.binding!.contract!
    writeFileSync(
      path.join(reportsDir, "report-bound.json"),
      JSON.stringify({
        version: 1,
        independent: true,
        generatedAt: new Date().toISOString(),
        scope: "bound",
        binding: {
          workspace: a.workspace,
          contractId: bound.id,
          contractRevision: bound.revision,
          evidenceDigest: digest,
          runId: a.result.runId,
          candidateDigest: a.result.proofPack!.binding!.finalTreeDigest,
          evidenceEntries: runRecord.evidenceRange!.entries,
          evidencePrefixDigest: runRecord.evidenceRange!.prefixDigest,
        },
        verdict: "pass",
        findings: ["bound finding"],
        comparisons: [{ criterionId: "works", classification: "fixed", testPath: "a.test.cjs" }],
      }),
    )
    const cap2 = ioCapture()
    const code2 = await runStandalone(["proof", "review-pack", a.result.runId], {
      cwd: a.workspace,
      io: cap2.io as never,
      env: { ...process.env, BASHWINK_HOME: dirs.config },
      paths: dirs,
    } as never)
    assert.equal(code2, 0)
    assert.match(cap2.out.join(""), /bound finding/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
