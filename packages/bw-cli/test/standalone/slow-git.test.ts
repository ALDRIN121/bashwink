import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { listWorkspaceFiles } from "../../src/standalone/session.ts"
import { runTask } from "../../src/standalone/task-loop.ts"

const skip = process.platform === "win32" ? "the slow git stand-in is a POSIX shell script" : false

/**
 * Runs `fn` in a new Git workspace with a `git` on PATH that takes 450 ms for `slowArg`. With
 * `once`, only the first such call is slow.
 */
async function withSlowGit(
  slowArg: string,
  once: boolean,
  fn: (root: string, workspace: string) => void | Promise<void>,
): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "bw-slow-git-"))
  const originalPath = process.env["PATH"]
  try {
    const workspace = path.join(root, "workspace")
    const bin = path.join(root, "bin")
    mkdirSync(workspace)
    mkdirSync(bin)
    const realGit = spawnSync("/bin/sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim()
    assert.notEqual(realGit, "")
    assert.equal(spawnSync(realGit, ["init", "-q"], { cwd: workspace }).status, 0)
    const marker = path.join(root, "slowed")
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
case " $* " in
*" ${slowArg} "*) ${once ? `mkdir '${marker}' 2>/dev/null && ` : ""}sleep 0.45 ;;
esac
exec '${realGit}' "$@"
`,
      { mode: 0o755 },
    )
    process.env["PATH"] = `${bin}${path.delimiter}${originalPath ?? ""}`
    await fn(root, workspace)
  } finally {
    if (originalPath === undefined) delete process.env["PATH"]
    else process.env["PATH"] = originalPath
    rmSync(root, { recursive: true, force: true })
  }
}

/** Runs one approved shell command in the task loop and returns the files it is said to change. */
async function changedByCommand(
  root: string,
  workspace: string,
  script: string,
): Promise<readonly string[]> {
  const resolved = paths({ BASHWINK_HOME: path.join(root, "profile") })
  mkdirSync(path.join(root, "profile"))
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  let step = 0
  const result = await runTask(
    {
      workspace,
      prompt: "run one command",
      trusted: true,
      config: {
        version: 1,
        endpointType: "local",
        baseURL: "http://127.0.0.1:8080/v1",
        model: "script-model",
        credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
        updatedAt: "2026-11-25T00:00:00.000Z",
      },
    },
    {
      paths: resolved,
      env: { ...process.env, TEST_PROVIDER_KEY: "k" },
      confirmAction: async () => "once",
      completeImpl: async () => {
        step += 1
        return {
          text: step === 1 ? "" : "done",
          finishReason: step === 1 ? "tool_calls" : "stop",
          toolCalls:
            step === 1
              ? [
                  {
                    id: "c1",
                    name: "run_command",
                    input: { command: process.execPath, args: ["-e", script] },
                  },
                ]
              : [],
          toolInputErrors: [],
        }
      },
    },
  )
  assert.equal(result.commands[0]?.exitCode, 0)
  return result.changedFiles
}

test("one slow git status does not report an untouched file as changed", { skip }, async () => {
  await withSlowGit("--ignored=matching", true, async (root, workspace) => {
    writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8")
    assert.deepEqual(await changedByCommand(root, workspace, "0"), [])
  })
})

test("slow git status calls do not hide a file that a command changed", { skip }, async () => {
  await withSlowGit("--ignored=matching", false, async (root, workspace) => {
    writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8")
    writeFileSync(path.join(workspace, "b.txt"), "original\n", "utf8")
    const script = "require('node:fs').writeFileSync('a.txt', 'changed!\\n')"
    assert.deepEqual(await changedByCommand(root, workspace, script), ["a.txt"])
  })
})

test("a slow git ls-files keeps tracked files that .gitignore also matches", { skip }, async () => {
  await withSlowGit("ls-files", false, (_root, workspace) => {
    writeFileSync(path.join(workspace, ".gitignore"), "*.log\n", "utf8")
    writeFileSync(path.join(workspace, "tracked.log"), "tracked\n", "utf8")
    assert.equal(spawnSync("git", ["add", "-f", "tracked.log"], { cwd: workspace }).status, 0)
    assert.equal(listWorkspaceFiles(workspace).includes("tracked.log"), true)
  })
})
