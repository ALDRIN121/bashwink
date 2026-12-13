import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { queuePath, readQueue } from "../../src/standalone/memory-review.ts"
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

async function runOnce(testBody: string) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-reach-"))
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  const raw = path.join(root, "workspace")
  mkdirSync(raw)
  writeFileSync(path.join(raw, "a.test.cjs"), testBody)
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
  const env = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    BW_TEST_KEY: "k",
    BASHWINK_HOME: path.join(root, "home"),
  }
  const result = await runTask(
    { workspace, prompt: "run", trusted: true, config, contract, permissionMode: "manual" },
    {
      paths: dirs,
      env,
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
  return { result, cleanup, dirs, workspace, env }
}

test("REACH: proof review-pack CLI renders claims from a real run", async () => {
  const c = await runOnce('require("node:test")("ok", () => {})\n')
  try {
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
    const code = await runStandalone(["proof", "review-pack", c.result.runId], {
      cwd: c.workspace,
      io: io as never,
      env: c.env,
      paths: c.dirs,
    } as never)
    assert.equal(code, 0, out.join(""))
    assert.match(out.join(""), /ReviewPack run/)
    assert.match(out.join(""), /works/)
    assert.match(out.join(""), /evidence#/)
  } finally {
    c.cleanup()
  }
})

test("REACH: sealed failing check queues a verified-failure candidate; passing run queues none", async () => {
  const failing = await runOnce('require("node:test")("bad", () => { throw new Error("nope") })\n')
  try {
    const queue = readQueue(queuePath(failing.dirs.data))
    assert.ok(
      queue.candidates.some((cand) => cand.kind === "verified-failure"),
      JSON.stringify(queue.candidates.map((x) => x.kind)),
    )
  } finally {
    failing.cleanup()
  }
  const passing = await runOnce('require("node:test")("ok", () => {})\n')
  try {
    const queue = readQueue(queuePath(passing.dirs.data))
    assert.equal(queue.candidates.length, 0)
    assert.ok(existsSync(path.join(passing.dirs.data, "runs", `${passing.result.runId}.json`)))
    void readFileSync
  } finally {
    passing.cleanup()
  }
})
