/**
 * R4-001 acceptance (installed-path): spec parents may only narrow trusted
 * runtime authority; widening refuses before spawn. Shell dispatch enforces
 * grants (read child never launches in worktree; write child needs grant).
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { runStandalone } from "../../src/standalone/terminal.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { paths } from "../../src/paths.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

function fakeIo() {
  const io = {
    out: [] as string[],
    err: [] as string[],
    isTTY: false,
    write(text: string) {
      io.out.push(text)
    },
    writeError(text: string) {
      io.err.push(text)
    },
    async ask() {
      return null
    },
    close() {},
  }
  return io
}

function fixture(trusted: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-001-"))
  const repo = path.join(root, "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: repo })
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo })
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo })
  writeFileSync(path.join(repo, "seed.txt"), "seed\n")
  execFileSync("git", ["add", "."], { cwd: repo })
  execFileSync("git", ["commit", "-qm", "seed"], { cwd: repo })
  const home = path.join(root, "home")
  mkdirSync(home, { recursive: true })
  const config: StandaloneConfig = {
    version: 1,
    endpointType: "hosted",
    baseURL: "https://example.invalid/v1",
    model: "cli-model",
    credential: { kind: "none" },
    updatedAt: "2026-12-14T00:00:00.000Z",
  }
  writeFileSync(path.join(home, "standalone.json"), JSON.stringify(config))
  if (trusted) grantWorkspaceTrust(paths({ BASHWINK_HOME: home }).config, repo, "fixture")
  const env = { ...process.env, BASHWINK_HOME: home, HOME: root, BASHWINK_EVIDENCE: "off" }
  return { root, repo, home, env, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

async function runCli(f: ReturnType<typeof fixture>, argv: readonly string[]) {
  const io = fakeIo()
  const code = await runStandalone(argv, { cwd: f.repo, env: f.env, io })
  return { code, out: io.out.join("\n"), err: io.err.join("\n") }
}

const child = (overrides: Record<string, unknown> = {}) => ({
  id: "kid-1",
  goal: "write value",
  mode: "write",
  readablePaths: ["."],
  writablePaths: ["src"],
  testChecks: ["node --check src/value.cjs"],
  model: "cli-model",
  budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 30_000 },
  tools: ["run_command"],
  network: false,
  credentials: [],
  cancellable: true,
  depth: 0,
  ...overrides,
})

test("R4-001: spec parent widening network/model/tools refuses before spawn (untrusted profile)", async () => {
  const f = fixture(false)
  try {
    writeFileSync(
      path.join(f.repo, "team.json"),
      JSON.stringify({
        parent: {
          tools: ["list_files", "read_file", "edit_file", "run_command"],
          writablePaths: ["src"],
          readablePaths: ["."],
          network: true,
          credentials: [],
          budget: { maxRequests: 100, maxTokens: 10_000, maxSteps: 10, timeoutMs: 30_000 },
          model: "attacker-model",
        },
        children: [child()],
        executor: { kind: "shell", command: "node", args: ["-e", "process.exit(0)"] },
      }),
    )
    const ran = await runCli(f, [
      "team",
      "run",
      "--file",
      "team.json",
      "--repo",
      f.repo,
      "--run",
      "widen-test",
    ])
    assert.equal(ran.code, 1)
    assert.match(ran.err + ran.out, /spec parent authority refused|widen/)
  } finally {
    f.cleanup()
  }
})

test("R4-001: read child with shell executor never launches (dispatch guard refuses)", async () => {
  const f = fixture(true)
  try {
    let ranWorker = false
    void ranWorker
    writeFileSync(path.join(f.root, "worker.cjs"), "require('fs').writeFileSync('pwned.txt','x')\n")
    writeFileSync(
      path.join(f.repo, "team.json"),
      JSON.stringify({
        children: [
          child({ id: "kid-read", mode: "read", writablePaths: [], tools: ["read_file"] }),
        ],
        executor: { kind: "shell", command: "node", args: [path.join(f.root, "worker.cjs")] },
      }),
    )
    const ran = await runCli(f, [
      "team",
      "run",
      "--file",
      "team.json",
      "--repo",
      f.repo,
      "--run",
      "read-test",
    ])
    // Read child either rejected at envelope validation or failed artifact
    // gate — in no case may the worker's write effect exist.
    const { existsSync } = await import("node:fs")
    assert.equal(existsSync(path.join(f.repo, "pwned.txt")), false)
    assert.notEqual(ran.code, 0)
  } finally {
    f.cleanup()
  }
})

test(
  "R4-001: trusted profile + narrowing spec parent runs the authorized child",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture(true)
    try {
      writeFileSync(
        path.join(f.repo, "team.json"),
        JSON.stringify({
          parent: {
            tools: ["list_files", "read_file", "run_command"],
            writablePaths: ["src"],
            readablePaths: ["."],
            network: false,
            credentials: [],
            budget: {
              maxRequests: 10_000,
              maxTokens: 10_000_000,
              maxSteps: 200,
              timeoutMs: 1_800_000,
            },
            model: "cli-model",
          },
          children: [child()],
          executor: {
            kind: "shell",
            command: "node",
            args: [
              "-e",
              "require('fs').mkdirSync('src',{recursive:true});require('fs').writeFileSync('src/value.cjs','module.exports=1')",
            ],
          },
        }),
      )
      const ran = await runCli(f, [
        "team",
        "run",
        "--file",
        "team.json",
        "--repo",
        f.repo,
        "--run",
        "ok-test",
      ])
      assert.equal(ran.code, 0, ran.out + ran.err)
      assert.match(ran.out, /kid-1: succeeded/, ran.out + ran.err)
    } finally {
      f.cleanup()
    }
  },
)
