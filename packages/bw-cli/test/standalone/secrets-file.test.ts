/** `.env` files are read only after the user says so, and their secrets are hidden even then. */
import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { searchWorkspaceCode } from "../../src/standalone/code-search.ts"
import {
  createBoundaryContext,
  grantWorkspaceTrust,
  isSecretsFile,
} from "../../src/standalone/security.ts"
import { runTask, type ApprovalRequest } from "../../src/standalone/task-loop.ts"
import { prepareEditFile } from "../../src/standalone/tools.ts"
import type { PermissionMode, StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "script-model",
  credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
  updatedAt: "2026-12-30T00:00:00.000Z",
}
const VALUE = ["hunter", "2-abc"].join("")
const ENV_TEXT = `# database\nDB_HOST=db.internal\nDB_PASSWORD=${VALUE}\n`

function fixture(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-secrets-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  writeFileSync(path.join(workspace, ".env"), ENV_TEXT)
  writeFileSync(path.join(workspace, ".env.example"), "DB_PASSWORD=\nDB_HOST=db.internal\n")
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, workspace, "tester")
  const run = async (
    name: string,
    input: Record<string, unknown>,
    mode: PermissionMode,
    answer: boolean,
  ) => {
    const prompts: ApprovalRequest[] = []
    let sent = ""
    let turn = 0
    const result = await runTask(
      { workspace, prompt: "look", trusted: true, config, permissionMode: mode },
      {
        paths: dirs,
        env: {
          ...process.env,
          PATH: process.env.PATH ?? process.env.Path,
          TEST_PROVIDER_KEY: "k",
        },
        confirmAction: async (request) => {
          prompts.push(request)
          return answer
        },
        completeImpl: async (request) => {
          sent = JSON.stringify(request.messages)
          turn += 1
          return turn === 1
            ? {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: "c1", name, input }],
                toolInputErrors: [],
              }
            : { text: "Done.", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    const log = path.join(dirs.data, "evidence", "evidence.jsonl")
    return { result, prompts, sent, log: existsSync(log) ? readFileSync(log, "utf8") : "" }
  }
  return { root, workspace, dirs, run }
}

const MODES: PermissionMode[] = ["ask", "manual", "accept-edits", "smart", "auto"]

test("which files count as secrets files", () => {
  for (const name of [
    ".env",
    "a/.env",
    "a\\.env",
    ".ENV",
    ".env.local",
    ".env.production",
    ".envrc",
  ])
    assert.equal(isSecretsFile(name), true, name)
  for (const name of [
    ".env.example",
    ".env.sample",
    ".env.template",
    "env",
    "x.env.ts",
    ".environment",
  ])
    assert.equal(isSecretsFile(name), false, name)
})

test("read_file asks before a .env file in every mode, and a no sends nothing", async (t) => {
  for (const mode of MODES) {
    const f = fixture(t)
    const { result, prompts, sent, log } = await f.run("read_file", { path: ".env" }, mode, false)
    assert.deepEqual(
      prompts.map((p) => p.kind),
      ["read_file"],
      mode,
    )
    assert.equal(result.outcome, "completed", mode)
    assert.match(sent, /did not allow reading '\.env'/, mode)
    for (const text of [sent, log]) assert.doesNotMatch(text, /db\.internal/, mode)
  }
})

test("after a yes the file is read, with its secrets hidden", async (t) => {
  const f = fixture(t)
  const { prompts, sent, log } = await f.run("read_file", { path: ".env" }, "auto", true)
  assert.equal(prompts.length, 1)
  assert.match(sent, /DB_HOST=db\.internal/)
  assert.match(sent, /DB_PASSWORD=\[REDACTED\]/)
  for (const text of [sent, log]) assert.equal(text.includes(VALUE), false)
})

test("a template and a missing .env file are not worth a question", async (t) => {
  const f = fixture(t)
  assert.equal(
    (await f.run("read_file", { path: ".env.example" }, "manual", false)).prompts.length,
    0,
  )
  assert.equal((await f.run("read_file", { path: "x/.env" }, "manual", false)).prompts.length, 0)
})

const posixOnly = { skip: process.platform === "win32" ? "needs POSIX tools and links" : false }

test("another name for the file asks too", posixOnly, async (t) => {
  const f = fixture(t)
  symlinkSync(".env", path.join(f.workspace, "notes.txt"))
  const { prompts } = await f.run("read_file", { path: "notes.txt" }, "auto", false)
  assert.equal(prompts.length, 1)
})

test("a command that names a .env file asks, also in auto mode", posixOnly, async (t) => {
  const f = fixture(t)
  for (const args of [[".env"], ["./.env"], [path.join(f.workspace, ".env")]]) {
    const { prompts, sent } = await f.run("run_command", { command: "cat", args }, "auto", false)
    assert.equal(prompts.length, 1, args.join(" "))
    assert.match(prompts[0]?.reason ?? "", /normally holds secrets/)
    assert.doesNotMatch(sent, /db\.internal/)
  }
  const template = { command: "cat", args: [".env.example"] }
  assert.equal((await f.run("run_command", template, "auto", false)).prompts.length, 0)
})

test("search_code leaves .env files out and says so", (t) => {
  const f = fixture(t)
  const boundary = createBoundaryContext(f.workspace, f.dirs, config)
  writeFileSync(path.join(f.workspace, "a.txt"), "db.internal\n")
  const { output } = searchWorkspaceCode(boundary, { query: "db.internal" })
  assert.match(output, /^a\.txt:1:1/m)
  assert.doesNotMatch(output, /^\.env:/m)
  assert.match(output, /skipped: \.env \(holds secrets/)
})

test("an edit cannot write the mark over a hidden value", (t) => {
  const f = fixture(t)
  writeFileSync(path.join(f.workspace, "app.ini"), `[db]\ndb_password=${VALUE}\n`)
  const boundary = createBoundaryContext(f.workspace, f.dirs, config)
  const edit = prepareEditFile(boundary, {
    path: "app.ini",
    oldText: "[db]",
    newText: "[db]\ndb_password=[REDACTED]",
  })
  assert.equal(edit.ok, false)
  assert.match(edit.ok ? "" : edit.reason, /hidden from you/)
})
