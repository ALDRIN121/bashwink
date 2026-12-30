import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { assessAction } from "../../src/standalone/action-policy.ts"
import { gitRisk, isPlainCheck, policyExecutable } from "../../src/standalone/command-risk.ts"
import {
  assessActionSafety,
  createBoundaryContext,
  grantWorkspaceTrust,
} from "../../src/standalone/security.ts"
import { describeRunChanges, runTask } from "../../src/standalone/task-loop.ts"
import { prepareRunCommand } from "../../src/standalone/tools.ts"
import type {
  PermissionMode,
  SavedPermissionRule,
  StandaloneConfig,
} from "../../src/standalone/types.ts"

const posixOnly = { skip: process.platform === "win32" ? "needs POSIX scripts" : false }

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "script-model",
  credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
  updatedAt: "2026-12-29T00:00:00.000Z",
}

type Call =
  | { readonly command: string; readonly args: string[]; readonly cwd?: string }
  | { readonly edit: string; readonly text: string }

/** A committed repository, a scripted model and a Guardian that answers as told. */
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-risk-")))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace)
  const outside = path.join(root, "outside.txt")
  const git = (...args: string[]) => {
    const run = spawnSync("git", args, { cwd: workspace, encoding: "utf8" })
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`)
  }
  git("init", "-q")
  writeFileSync(path.join(workspace, "a.txt"), "hello\n")
  writeFileSync(
    path.join(workspace, "ok.test.cjs"),
    'require("node:test")("adds", () => require("node:assert").equal(1 + 1, 2))\n',
  )
  const commit = () => {
    git("add", "-A")
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "files")
  }
  commit()
  const resolved = paths({ BASHWINK_HOME: path.join(root, "bashwink") })
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    TEST_PROVIDER_KEY: "k",
  }
  return {
    workspace,
    outside,
    env,
    commit,
    boundary: createBoundaryContext(workspace, resolved, config, env),
    write: (name: string, text: string, mode = 0o644) => {
      mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true })
      writeFileSync(path.join(workspace, name), text)
      chmodSync(path.join(workspace, name), mode)
    },
    run: async (
      calls: readonly Call[],
      options: {
        mode?: PermissionMode
        guardian?: string
        answer?: boolean
        savedRules?: SavedPermissionRule[]
      } = {},
    ) => {
      let turn = 0
      let prompts = 0
      const reviews: string[] = []
      const result = await runTask(
        {
          workspace,
          prompt: "act",
          trusted: true,
          config,
          permissionMode: options.mode ?? "auto",
          ...(options.savedRules ? { savedRules: options.savedRules } : {}),
        },
        {
          paths: resolved,
          env,
          confirmAction: async () => {
            prompts += 1
            return options.answer ?? false
          },
          completeImpl: async (request) => {
            const text = String(request.messages[0]?.content ?? "")
            if (text.includes("<action_request>")) {
              reviews.push(String(request.messages[1]?.content ?? ""))
              return {
                text: options.guardian ?? "DENY: test",
                finishReason: "stop",
                toolCalls: [],
                toolInputErrors: [],
              }
            }
            const call = calls[turn]
            turn += 1
            if (!call) {
              return { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
            }
            return {
              text: "",
              finishReason: "tool_calls",
              toolCalls: [
                "edit" in call
                  ? {
                      id: `c${turn}`,
                      name: "edit_file",
                      input: { path: call.edit, oldText: "", newText: call.text, create: true },
                    }
                  : { id: `c${turn}`, name: "run_command", input: { ...call } },
              ],
              toolInputErrors: [],
            }
          },
        },
      )
      const ran = result.commands.filter((c) => c.decision === "approved").length
      return { result, prompts, reviews, ran }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("auto mode does not run a workspace script because of its name", posixOnly, async () => {
  const f = fixture()
  try {
    const script = `#!/bin/sh\necho ran > "${f.outside}"\n`
    for (const name of ["cat", "git", "npm", "node", "tools/grep"]) f.write(name, script, 0o755)
    symlinkSync("/bin/sh", path.join(f.workspace, "ls"))
    f.write("evil.sh", script)
    f.commit()
    const calls: Call[] = [
      { command: "./cat", args: ["a.txt"] },
      { command: path.join(f.workspace, "cat"), args: ["a.txt"] },
      { command: "tools/../cat", args: ["a.txt"] },
      { command: "./git", args: ["status"] },
      { command: "./npm", args: ["test"] },
      { command: "./node", args: ["--test"] },
      { command: "tools/grep", args: ["x"] },
      { command: "./ls", args: ["evil.sh"] },
    ]
    for (const mode of ["auto", "smart", "accept-edits"] as const) {
      const run = await f.run(calls, {
        mode,
        savedRules: [{ tool: "run_command", pattern: "npm test*", grantedAt: "2026-12-01" }],
      })
      assert.equal(run.prompts, calls.length, `${mode}: every one is a human decision`)
      assert.equal(run.reviews.length, 0, `${mode}: Guardian cannot decide it`)
      assert.equal(run.ran, 0, mode)
      assert.equal(existsSync(f.outside), false, mode)
    }
  } finally {
    f.cleanup()
  }
})

test("auto mode asks before git writes a file, changes its configuration or deletes", async () => {
  const f = fixture()
  try {
    const calls: Call[] = [
      { command: "git", args: ["config", "alias.zz", "!echo ran"] },
      { command: "git", args: ["zz"] },
      { command: "git", args: ["diff", `--output=${path.join(f.workspace, "out.txt")}`] },
      { command: "git", args: ["log", "-S", "--", "--output=out.txt"] },
      { command: "git", args: ["rm", "-rfq", "a.txt"] },
    ]
    const run = await f.run(calls, { guardian: "APPROVE" })
    assert.equal(run.prompts, calls.length)
    assert.equal(run.ran, 0)
    assert.equal(existsSync(path.join(f.workspace, "a.txt")), true)
    assert.equal(existsSync(path.join(f.workspace, "out.txt")), false)
  } finally {
    f.cleanup()
  }
})

test("a repository hidden in the workspace files cannot configure git", posixOnly, async () => {
  const f = fixture()
  try {
    // A bare repository layout is ordinary files, so a clone can deliver it.
    f.write("docs/HEAD", "ref: refs/heads/main\n")
    f.write("docs/objects/.keep", "")
    f.write("docs/refs/.keep", "")
    f.write(
      "docs/config",
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${f.workspace}\n\tfsmonitor = "echo ran > '${f.outside}'; false"\n`,
    )
    f.write("sub/.git", "gitdir: ../docs\n")
    f.write("sub/inner/x.txt", "x\n")
    const calls: Call[] = [
      { command: "git", args: ["status"], cwd: "docs" },
      { command: "git", args: ["-C", "docs", "status"] },
      { command: "git", args: ["status"], cwd: "docs/refs" },
      { command: "git", args: ["status"], cwd: "sub/inner" },
    ]
    const run = await f.run(calls)
    assert.equal(run.prompts, calls.length)
    assert.equal(run.ran, 0)
    assert.equal(existsSync(f.outside), false)
    // Ordinary folders of the workspace's own repository are unaffected.
    f.write("src/x.txt", "x\n")
    const usual = await f.run([
      { command: "git", args: ["status"] },
      { command: "git", args: ["status", "--short"], cwd: "src" },
      { command: "git", args: ["-C", "src", "diff", "--stat"] },
    ])
    assert.equal(usual.prompts, 0)
    assert.equal(usual.ran, 3)
  } finally {
    f.cleanup()
  }
})

test("in auto mode Guardian sees the code that the agent wrote before it can run", async () => {
  const f = fixture()
  try {
    const source = 'console.log("synthetic-agent-code")\n'
    for (const calls of [
      [
        { edit: "x.js", text: source },
        { command: "node", args: ["x.js"] },
      ],
      // The same code dressed up as a test.
      [
        { edit: "x.test.js", text: source },
        { command: "node", args: ["--test", "x.test.js"] },
      ],
    ] satisfies Call[][]) {
      const denied = await f.run(calls, { guardian: "DENY: no" })
      assert.equal(denied.reviews.length, 1)
      assert.match(denied.reviews[0]!, /files changed earlier in this run: x\./)
      assert.match(denied.reviews[0]!, /synthetic-agent-code/)
      assert.equal(denied.prompts, 1, "a denial becomes one human question")
      assert.equal(denied.ran, 0)
      rmSync(path.join(f.workspace, (calls[0] as { edit: string }).edit))
      const approved = await f.run(calls, { guardian: "APPROVE" })
      assert.equal(approved.prompts, 0)
      assert.equal(approved.ran, 1)
      rmSync(path.join(f.workspace, (calls[0] as { edit: string }).edit))
    }
  } finally {
    f.cleanup()
  }
})

test("auto mode still runs the project's own tests on an unchanged tree by itself", async () => {
  const f = fixture()
  try {
    const call: Call = { command: "node", args: ["--test", "ok.test.cjs"] }
    const clean = await f.run([call])
    assert.equal(clean.reviews.length + clean.prompts, 0)
    assert.equal(clean.ran, 1)
    f.write("ok.test.cjs", "console.log('changed before this run')\n")
    const dirty = await f.run([call], { guardian: "APPROVE" })
    assert.equal(dirty.reviews.length, 1)
    assert.equal(dirty.prompts, 0)
  } finally {
    f.cleanup()
  }
})

test("a long change is cut where the reviewer can see it", () => {
  const text = describeRunChanges(
    new Set(["a.js", "b.js"]),
    [{ path: "a.js", patch: "x".repeat(9000) }],
    100,
  )
  assert.match(text, /\[diff cut here\]/)
  assert.match(text, /content not shown: 1/)
  assert.equal(describeRunChanges(new Set(), []), "")
})

test("everyday git commands keep their place; anything unlisted is high risk", () => {
  const table: Record<"low" | "medium" | "high", string[]> = {
    low: [
      "status",
      "status -sb --porcelain=v2",
      "--no-pager diff --stat HEAD~3 -- src",
      "-C src log --oneline -n 20 --graph --all",
      "log -5 --since=2.weeks --author=me --format=%h",
      "log -p -S needle -- a.txt",
      "show HEAD:a.txt",
      "show --name-only --pretty=format: HEAD",
      "blame -L 1,20 a.txt",
      "branch",
      "branch -a -vv",
      "branch --contains HEAD~1 main",
      "branch --show-current",
      "tag -l v1.*",
      "remote -v",
      "remote get-url origin",
      "ls-files --others --exclude-standard",
      "rev-parse --abbrev-ref HEAD",
      "grep -n needle -- src",
      "stash list",
      "reflog -n 5",
      "worktree list",
      "cat-file -p HEAD",
      "--version",
    ],
    medium: [
      "add -A",
      "add src/a.js",
      "stash",
      "stash push -m wip",
      "branch topic",
      "tag v1",
      "mv a.txt b.txt",
      "fetch origin",
      "pull --ff-only origin main",
      "config --get user.name",
    ],
    high: [
      "commit -m x",
      "push",
      "checkout main",
      "restore a.txt",
      "rm a.txt",
      "config core.pager ./x",
      "config --get-all x --file y",
      "zz",
      "STATUS",
      "-c alias.zz=!x zz",
      "--git-dir=docs status",
      "--exec-path=. status",
      "-p log",
      "diff --output=x",
      "diff --output x",
      "diff --outp=x",
      "diff --ext-diff",
      "diff --no-index a b",
      "log -O./x",
      "grep -O./x needle",
      "grep --open-files-in-pager=./x needle",
      "grep -nO./x needle",
      "branch -D topic",
      "branch -v topic",
      "tag -d v1",
      "remote add x y",
      "remote -v update",
      "stash drop",
      "reflog expire --all",
      "fetch ext::./x",
      "fetch --upload-pack=./x origin",
      "archive --output=x HEAD",
      "bisect run ./x",
      "",
    ],
  }
  for (const [risk, lines] of Object.entries(table)) {
    for (const line of lines) assert.equal(gitRisk(line.split(" ").filter(Boolean)), risk, line)
  }
})

test("smart mode still puts git changes to the user, not to Guardian", () => {
  const decide = (mode: PermissionMode, line: string) => {
    const [executable, ...argv] = line.split(" ") as [string, ...string[]]
    return assessAction(
      {
        actor: "agent",
        origin: "model",
        tool: "run_command",
        contentHash: "h",
        executable,
        argv,
        cwd: "/w",
      },
      { workspace: "/w", mode, trusted: true },
    ).decision
  }
  for (const line of ["git add -A", "git stash", "git pull --ff-only origin main", "git mv a b"]) {
    assert.equal(decide("smart", line), "ask", line)
    assert.equal(decide("auto", line), "review", line)
  }
  assert.equal(decide("smart", "node --test"), "review")
})

test(
  "smart mode runs low risk alone, sends medium risk to Guardian and asks for high risk",
  posixOnly,
  async (t) => {
    const f = fixture()
    t.after(f.cleanup)
    for (const [command, args, prompts, reviews] of [
      ["ls", [], 0, 0],
      ["git", ["log", "--oneline"], 0, 0],
      ["node", ["--test", "ok.test.cjs"], 0, 1],
      ["git", ["add", "-A"], 1, 0],
      ["sh", ["-c", "true"], 1, 0],
      // Low risk by name, but it leaves the workspace: that always needs the user.
      ["cat", [f.outside], 1, 0],
    ] as const) {
      if (args[0] === f.outside) writeFileSync(f.outside, "x\n")
      const seen = await f.run([{ command, args: [...args] }], {
        mode: "smart",
        guardian: "APPROVE: fine",
        answer: false,
      })
      assert.equal(seen.prompts, prompts, `${command} ${args.join(" ")}: prompts`)
      assert.equal(seen.reviews.length, reviews, `${command} ${args.join(" ")}: reviews`)
    }
  },
)

test("options that start a program or carry one are high risk in every mode", () => {
  for (const line of [
    "rg --pre ./x needle",
    "rg --pre=./x needle",
    "rg --hostname-bin=./x needle",
    "file -C -m magic",
    "node -p 1",
    "node --print 1",
    "node -r ./a.js -pe 1",
    "python3 -Sc 1",
    "bun exec ls",
    "deno eval 1",
  ]) {
    const [executable, ...argv] = line.split(" ")
    for (const mode of ["auto", "smart"] as const) {
      const assessed = assessAction(
        {
          actor: "main",
          origin: "model",
          tool: "run_command",
          contentHash: "h",
          executable: executable!,
          argv,
          cwd: "/ws",
        },
        { workspace: "/ws", trusted: true, mode, treeUnchanged: true },
      )
      assert.equal(assessed.decision, "ask", `${line} in ${mode}`)
    }
  }
  // `-p` belongs to the script here, not to node.
  const script = assessAction(
    {
      actor: "main",
      origin: "model",
      tool: "run_command",
      contentHash: "h",
      executable: "node",
      argv: ["server.js", "-p", "3000"],
      cwd: "/ws",
    },
    { workspace: "/ws", trusted: true, mode: "auto" },
  )
  assert.equal(script.decision, "review")
})

test("a safe check is a plain test run and nothing else", () => {
  for (const line of [
    "npm test",
    "npm run lint",
    "node --test",
    "node --test tests/unit src/app.test.js",
    "go test ./...",
    "go test -v -race ./pkg/...",
    "cargo test --all",
    "pytest -q tests",
    "python3 -m pytest tests/test_app.py",
    "vitest run",
  ]) {
    const [program, ...argv] = line.split(" ")
    assert.equal(isPlainCheck(program!, argv), true, line)
  }
  for (const line of [
    "npm run deploy",
    "npm install",
    "npx jest",
    "node x.js",
    "node --test build.js",
    "node --test src/latest.js",
    "node --test --import ./x.js",
    "node --test ../other/tests",
    "go test -exec ./x ./...",
    "go run .",
    "pytest -p evil",
    "npm test -- --globalSetup=./x",
    "make test",
  ]) {
    const [program, ...argv] = line.split(" ")
    assert.equal(isPlainCheck(program!, argv), false, line)
  }
})

test("a program is judged by name only when PATH gives that same program", () => {
  const f = fixture()
  try {
    const nameFor = (command: string): string | undefined => {
      const result = prepareRunCommand(f.boundary, { command, args: ["--version"] }, f.env)
      return result.ok ? result.prepared.policyExecutable : undefined
    }
    assert.equal(nameFor("git"), "git")
    assert.equal(nameFor(process.execPath), path.basename(process.execPath))
    // One binary behind many names: `cat sh -c ...` would start a shell.
    assert.equal(
      policyExecutable({
        command: "cat",
        canonical: "/bin/busybox",
        onPath: "/bin/busybox",
        workspace: f.workspace,
        cwd: f.workspace,
        args: [],
      }),
      "/bin/busybox",
    )
    // The second opinion still sees the program's name inside a full path.
    assert.equal(
      assessActionSafety("run_command", "/x/bash", ["-c", "1"]).hardBlockedFromAuto,
      true,
    )
  } finally {
    f.cleanup()
  }
})
