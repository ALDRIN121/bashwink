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
import { runStandalone } from "../../src/standalone/terminal.ts"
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
  const root = mkdtempSync(path.join(tmpdir(), "bw-governor2-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const raw = path.join(root, "workspace")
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
  const env = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    BW_TEST_KEY: "k",
    BASHWINK_HOME: path.join(root, "home"),
  }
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
      env,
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
  return { result, cleanup, dirs, workspace, root, env }
}

test("RECHECK2-BW064: manual review cannot upgrade a high-risk run without governor evidence", async () => {
  const c = await runAuthChange()
  try {
    assert.equal(c.result.claimStatus, "done_unverified")
    const govReasons = (c.result.proofPack?.unverifiedReasons ?? []).filter((r) =>
      /governor/i.test(r),
    )
    assert.equal(govReasons.length, 2, JSON.stringify(c.result.proofPack?.unverifiedReasons))

    const out: string[] = []
    const io = {
      write: (s: string) => {
        out.push(s)
      },
      writeError: (s: string) => {
        out.push(s)
      },
      ask: async () => null,
      close: () => {},
    }
    const code = await runStandalone(
      [
        "proof",
        "review",
        c.result.runId,
        "--criterion",
        "works",
        "--verdict",
        "pass",
        "--by",
        "fixture",
      ],
      { cwd: c.workspace, io: io as never, env: c.env, paths: c.dirs } as never,
    )
    assert.equal(code, 0)
    const saved = JSON.parse(
      readFileSync(path.join(c.dirs.data, "runs", `${c.result.runId}.json`), "utf8"),
    )
    assert.notEqual(saved.claimStatus, "verified", "manual review erased the governor requirement")
    assert.ok(
      (saved.proofPack.unverifiedReasons ?? []).some((r: string) => /governor/i.test(r)),
      JSON.stringify(saved.proofPack.unverifiedReasons),
    )
    // Offline verification of the (unverified) receipt: consistent, and still
    // not verified — consistency never upgrades a claim.
    assert.equal(saved.proofPack.verified, false)
    assert.equal(verifyProofPack(saved.proofPack).ok, true)
  } finally {
    c.cleanup()
  }
})

test("RECHECK2-BW064: tampered verified seal over high-risk files fails offline verification", async () => {
  const c = await runAuthChange()
  try {
    const pack = {
      ...c.result.proofPack!,
      verified: true,
      claimStatus: "verified" as const,
      unverifiedReasons: [],
    }
    const check = verifyProofPack(pack)
    assert.equal(check.ok, false, "offline verifier accepted governor-bypassing verified claim")
    assert.ok(
      check.issues.some((i) => /governor/i.test(i)),
      JSON.stringify(check.issues),
    )
  } finally {
    c.cleanup()
  }
})
