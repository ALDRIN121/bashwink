import assert from "node:assert/strict"
import {
  existsSync,
  linkSync,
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
import { windowsArgumentPath, windowsColonTail } from "../../src/standalone/command-paths.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import { prepareRunCommand } from "../../src/standalone/tools.ts"
import type { PermissionMode, StandaloneConfig } from "../../src/standalone/types.ts"

// Synthetic files only. The "credential" is a marker string in a temporary home folder.
const MARKER = "synthetic-credential-marker"
const posixOnly = { skip: process.platform === "win32" ? "needs POSIX links" : false }
const linuxOnly = { skip: process.platform === "linux" ? false : "needs /proc" }

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "script-model",
  credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
  updatedAt: "2026-12-29T00:00:00.000Z",
}

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-paths-")))
  const home = path.join(root, "home")
  const workspace = path.join(home, "projects", "app")
  mkdirSync(path.join(workspace, "src"), { recursive: true })
  mkdirSync(path.join(home, ".ssh"))
  mkdirSync(path.join(home, "notes"))
  writeFileSync(path.join(home, ".ssh", "id_test"), `${MARKER}\n`)
  writeFileSync(path.join(home, "notes", "todo.txt"), "outside but ordinary\n")
  writeFileSync(path.join(workspace, "README.md"), "hello /api/users\n")
  writeFileSync(path.join(workspace, "src", "app.js"), "export const route = '/api/users'\n")
  const resolved = paths({ BASHWINK_HOME: path.join(root, "bashwink") })
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path,
    HOME: home,
    USERPROFILE: home,
    TEST_PROVIDER_KEY: "k",
  }
  const boundary = createBoundaryContext(workspace, resolved, config, env)
  return {
    root,
    home,
    workspace,
    env,
    key: path.join(home, ".ssh", "id_test"),
    prepare: (command: string, args: string[], cwd?: string) =>
      prepareRunCommand(boundary, { command, args, ...(cwd ? { cwd } : {}) }, env),
    /** One scripted command through the whole loop. Counts prompts and records what the model saw. */
    run: async (
      command: string,
      args: string[],
      options: { mode?: PermissionMode; answer?: boolean | "always"; savedRule?: boolean } = {},
    ) => {
      let turn = 0
      const seen: string[] = []
      const prompts: Array<{ reason?: string; allowAlways?: boolean }> = []
      const result = await runTask(
        {
          workspace,
          prompt: "act",
          trusted: true,
          config,
          permissionMode: options.mode ?? "auto",
          ...(options.savedRule
            ? {
                savedRules: [
                  { tool: "run_command" as const, pattern: "*", grantedAt: "2026-12-01T00:00:00Z" },
                ],
              }
            : {}),
        },
        {
          paths: resolved,
          env,
          confirmAction: async (request) => {
            prompts.push({
              ...(request.reason === undefined ? {} : { reason: request.reason }),
              ...(request.allowAlways === undefined ? {} : { allowAlways: request.allowAlways }),
            })
            return options.answer ?? false
          },
          completeImpl: async (request) => {
            seen.push(JSON.stringify(request.messages))
            turn += 1
            return turn === 1
              ? {
                  text: "",
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "c1", name: "run_command", input: { command, args } }],
                  toolInputErrors: [],
                }
              : { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
          },
        },
      )
      return { result, prompts, leaked: seen.join("\n").includes(MARKER), seen: seen.join("\n") }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

type Prepared = ReturnType<typeof prepareRunCommand>

function assertRefused(result: Prepared, reason: RegExp, label: string): void {
  assert.equal(result.ok, false, `${label} was prepared`)
  if (!result.ok) assert.match(result.reason, reason, label)
}

function assertAsks(result: Prepared, label: string): void {
  assert.equal(result.ok, true, `${label}: ${result.ok ? "" : result.reason}`)
  if (result.ok) {
    assert.match(result.prepared.hostApprovalReason ?? "", /outside the workspace/i, label)
  }
}

function assertPasses(result: Prepared, label: string): void {
  assert.equal(result.ok, true, `${label}: ${result.ok ? "" : result.reason}`)
  if (result.ok) assert.equal(result.prepared.hostApprovalReason, undefined, label)
}

test(
  "a repository link to a credential cannot be read by any spelling of its name",
  posixOnly,
  () => {
    const f = fixture()
    try {
      symlinkSync(f.key, path.join(f.workspace, "notes"))
      symlinkSync(f.key, path.join(f.workspace, "-notes"))
      symlinkSync(path.join(f.home, "notes"), path.join(f.workspace, "docs"))
      symlinkSync(path.join(f.home, ".ssh"), path.join(f.workspace, "https:"))
      symlinkSync(path.join(f.home, ".ssh", "not-there-yet"), path.join(f.workspace, "later"))
      const protectedPath = /protected configuration\/credential path/
      for (const args of [
        ["notes"],
        ["./notes"],
        ["src/../notes"],
        ["-n", "notes"],
        ["--", "-notes"],
        ["--file=notes"],
        ["-fnotes"],
        ["-hfnotes"],
        [`-hnf${f.key}`],
        [`list:${f.key}`],
        [`if=${f.key}`],
        // The kernel follows `docs` before it applies `..`.
        ["docs/../.ssh/id_test"],
        // A link may be called anything, including something that looks like a URL.
        ["https://id_test"],
        ["later"],
      ]) {
        assertRefused(f.prepare("cat", args), protectedPath, args.join(" "))
      }
      assertRefused(f.prepare("cat", ["../notes"], "src"), protectedPath, "from a subfolder")
    } finally {
      f.cleanup()
    }
  },
)

test("a credential is recognised by file identity, not only by its path", posixOnly, () => {
  const f = fixture()
  try {
    const keyFile = path.join(f.home, "provider.key")
    writeFileSync(keyFile, MARKER)
    linkSync(keyFile, path.join(f.workspace, "copy.txt"))
    const resolved = paths({ BASHWINK_HOME: path.join(f.root, "bashwink") })
    const boundary = createBoundaryContext(
      f.workspace,
      resolved,
      { ...config, credential: { kind: "file", path: keyFile } },
      { ...process.env, HOME: f.home },
    )
    assertRefused(
      prepareRunCommand(boundary, { command: "cat", args: ["copy.txt"] }, process.env),
      /protected configuration\/credential path/,
      "hard link",
    )
  } finally {
    f.cleanup()
  }
})

test("a recursive read may not cover a protected folder", posixOnly, () => {
  const f = fixture()
  try {
    const everything = /would read everything under/
    for (const [command, args] of [
      ["grep", ["-r", "x", f.home]],
      ["grep", ["-rn", "x", "../.."]],
      ["grep", ["--recursive", "x", "~"]],
      ["grep", ["--rec", "x", f.home]],
      ["grep", ["-d", "recurse", "x", f.home]],
      ["grep", ["-R", "x", "/"]],
      ["diff", ["-r", f.home, "src"]],
      ["cp", ["-r", f.home, "copy"]],
      ["tar", ["cf", "all.tar", f.home]],
    ] as const) {
      assertRefused(f.prepare(command, [...args]), everything, `${command} ${args.join(" ")}`)
    }
    // Not recursive, or a folder without credentials below it: a question, not a refusal.
    assertAsks(f.prepare("ls", [f.home]), "ls home")
    assertAsks(f.prepare("grep", ["-r", "x", path.join(f.home, "notes")]), "grep notes")
  } finally {
    f.cleanup()
  }
})

test("a link-following recursive read is judged by the links it would meet", posixOnly, () => {
  const f = fixture()
  try {
    assertPasses(f.prepare("grep", ["-R", "x", "src"]), "no links yet")
    symlinkSync(path.join(f.home, ".ssh"), path.join(f.workspace, "src", "vendor"))
    assertRefused(f.prepare("grep", ["-R", "x", "src"]), /protected/, "-R")
    assertRefused(f.prepare("grep", ["-R", "x"]), /protected/, "-R without a folder")
    // Lower-case -r skips links that it meets, so nothing is reached.
    assertPasses(f.prepare("grep", ["-r", "x", "src"]), "-r")
  } finally {
    f.cleanup()
  }
})

test(
  "a workspace that holds a protected folder refuses an unbounded recursive read",
  posixOnly,
  () => {
    const f = fixture()
    try {
      const resolved = paths({ BASHWINK_HOME: path.join(f.root, "bashwink") })
      grantWorkspaceTrust(resolved.config, f.home, "tester")
      const env = { ...process.env, HOME: f.home }
      const boundary = createBoundaryContext(f.home, resolved, config, env)
      const prepare = (args: string[]) =>
        prepareRunCommand(boundary, { command: "grep", args }, env)
      assertRefused(prepare(["-r", "KEY"]), /would read everything/, "no folder named")
      assertRefused(prepare(["-r", "KEY", "."]), /would read everything/, "dot")
      assertRefused(
        prepare(["-r", "notes"]),
        /would read everything/,
        "pattern named like a folder",
      )
      const named = prepare(["-r", "KEY", "notes"])
      assert.equal(named.ok, true)
      assertPasses(prepare(["KEY", "notes/todo.txt"]), "one file")
    } finally {
      f.cleanup()
    }
  },
)

test("process environments, memory and open files are refused", linuxOnly, () => {
  const f = fixture()
  try {
    symlinkSync("/proc/self/environ", path.join(f.workspace, "env"))
    symlinkSync(`/proc/${process.pid}`, path.join(f.workspace, "me"))
    for (const target of [
      `/proc/${process.pid}/environ`,
      "/proc/self/environ",
      "/proc/thread-self/environ",
      `/proc/${process.pid}/task/${process.pid}/environ`,
      "/proc/./self/../self/environ",
      "/proc/self/fd/3",
      "/proc/self/cwd/README.md",
      "env",
      "me/environ",
    ]) {
      assertRefused(f.prepare("cat", [target]), /environment, memory or open files/, target)
    }
    assertRefused(f.prepare("grep", ["-r", "KEY", "/proc"]), /would read everything/, "/proc")
    assertRefused(f.prepare("grep", ["-r", "KEY", "/proc/self"]), /would read everything/, "self")
    assertAsks(f.prepare("cat", ["/proc/cpuinfo"]), "cpuinfo")
  } finally {
    f.cleanup()
  }
})

test(
  "auto mode neither runs nor prompts for a credential read, and nothing reaches the model",
  posixOnly,
  async () => {
    const f = fixture()
    try {
      symlinkSync(f.key, path.join(f.workspace, "notes"))
      for (const [command, args] of [
        ["cat", ["notes"]],
        ["grep", ["-r", "synthetic", f.home]],
        ...(process.platform === "linux"
          ? ([["cat", [`/proc/${process.pid}/environ`]]] as const)
          : []),
      ] as const) {
        const run = await f.run(command, [...args])
        assert.equal(run.leaked, false, `${command} ${args.join(" ")} leaked`)
        assert.equal(run.prompts.length, 0)
        assert.equal(run.result.actions?.[0]?.decision, "deny")
        assert.equal(run.result.commands.length, 0)
      }
    } finally {
      f.cleanup()
    }
  },
)

test("a path outside the workspace needs one fresh decision in every mode that runs commands", async () => {
  const f = fixture()
  try {
    const outside = path.join(f.home, "notes", "todo.txt")
    for (const mode of ["auto", "smart", "accept-edits", "manual"] as const) {
      const declined = await f.run(process.execPath, ["--version", outside], {
        mode,
        savedRule: true,
      })
      assert.equal(declined.prompts.length, 1, mode)
      assert.equal(declined.prompts[0]?.allowAlways, false, mode)
      assert.match(declined.prompts[0]?.reason ?? "", /outside the workspace/i, mode)
      assert.equal(declined.result.guardianRequests ?? 0, 0, mode)
      assert.equal(declined.result.commands[0]?.decision, "denied", mode)
      assert.equal(declined.result.commands[0]?.exitCode, null, mode)
    }
    const approved = await f.run(process.execPath, ["--version", outside], { answer: "always" })
    assert.equal(approved.prompts.length, 1)
    assert.equal(approved.result.commands[0]?.exitCode, 0)
  } finally {
    f.cleanup()
  }
})

test("ordinary commands keep running without a new question", async () => {
  const f = fixture()
  try {
    symlinkSync(path.join(f.workspace, "README.md"), path.join(f.workspace, "about"))
    if (process.platform === "win32") {
      // Git's own tools may be missing from PATH. These are only looked up here, never started.
      const bin = path.join(f.root, "bin")
      mkdirSync(bin)
      for (const name of ["cat", "echo", "git", "grep", "node", "npm"]) {
        writeFileSync(path.join(bin, `${name}.exe`), "")
      }
      f.env.PATH = `${bin}${path.delimiter}${f.env.PATH}`
    }
    for (const [command, args] of [
      ["cat", ["README.md"]],
      ["cat", ["about"]],
      ["grep", ["-rn", "/api/users", "src"]],
      ["grep", ["-rn", "// TODO", "."]],
      ["grep", ["-n", "x", "README.md", "/dev/null"]],
      ["git", ["show", "HEAD:src/app.js"]],
      ["git", ["log", "origin/main..feature/x"]],
      ["node", ["--test", "src/app.test.js"]],
      ["node", ["--test", "--test-name-pattern=GET /api/users: 200", "src"]],
      ["npm", ["run", "test:unit"]],
      ["npm", ["test", "--", "--base-url=http://localhost:3000/v1"]],
      ["echo", ["it's 1/2 done: ok."]],
      ["echo", [`${"long/".repeat(2000)}`]],
    ] as const) {
      assertPasses(f.prepare(command, [...args]), `${command} ${args.join(" ").slice(0, 80)}`)
    }
    if (process.platform !== "win32") {
      const run = await f.run("grep", ["-rn", "/api/users", "src"])
      assert.equal(run.prompts.length, 0)
      assert.equal(run.result.commands[0]?.exitCode, 0)
    }
  } finally {
    f.cleanup()
  }
})

test("inline program text is asked about as before, not refused as an unresolvable path", async () => {
  const f = fixture()
  try {
    const source = `file: process.stdout.write("100%"); /* ${"/x".repeat(300)} */`
    const run = await f.run(process.execPath, ["-e", source], { answer: "always", savedRule: true })
    assert.equal(run.prompts.length, 1)
    assert.equal(run.prompts[0]?.allowAlways, false)
    assert.match(run.prompts[0]?.reason ?? "", /inline shell or code execution/i)
    assert.equal(run.result.commands[0]?.exitCode, 0)
    // The program text does not exempt what follows it.
    mkdirSync(path.join(f.workspace, ".git"))
    writeFileSync(path.join(f.workspace, ".git", "HEAD"), "synthetic\n")
    assertRefused(
      f.prepare(process.execPath, ["--eval", "console.log(42)", ".git/HEAD"]),
      /ScopeFence: .*forbidden path/i,
      "later argument",
    )
  } finally {
    f.cleanup()
  }
})

test("an argument that cannot be resolved is refused", posixOnly, () => {
  const f = fixture()
  try {
    const unresolved = /could not resolve a command path/i
    assertRefused(f.prepare("cat", ["file:///fixture/%"]), unresolved, "bad file URL")
    const loop = path.join(f.workspace, "loop")
    symlinkSync(loop, loop)
    assertRefused(f.prepare("cat", ["loop"]), unresolved, "link loop")
    assertRefused(f.prepare("cat", ["loop/x"]), unresolved, "below a link loop")
  } finally {
    f.cleanup()
  }
})

test("Windows spellings are reduced to the file they open, or refused", () => {
  const key = "C:\\Users\\u\\.ssh\\config"
  for (const same of [
    key,
    "C:/Users/u/.ssh/config",
    "C:\\Users\\u\\.ssh\\config::$DATA",
    "C:\\Users\\u\\.ssh.\\config. .",
    "/c/Users/u/.ssh/config",
    "/cygdrive/c/Users/u/.ssh/config",
  ]) {
    assert.equal(windowsArgumentPath(same), key, same)
  }
  for (const refused of [
    "\\\\?\\C:\\Users\\u\\.ssh\\config",
    "\\\\.\\C:\\Users\\u\\.ssh\\config",
    "\\??\\C:\\Users\\u\\.ssh\\config",
    "\\\\localhost\\c$\\Users\\u\\.ssh\\config",
    "//127.0.0.1/c$/Users/u/.ssh/config",
    "\\\\\\localhost\\\\c$\\Users",
    ".. \\.. \\.ssh",
  ]) {
    assert.equal(windowsArgumentPath(refused), undefined, refused)
  }
  // Everyday arguments that the first Windows patch refused.
  assert.equal(windowsArgumentPath("test:unit"), "test")
  assert.equal(windowsArgumentPath("HEAD:src/app.ts"), "HEAD")
  assert.equal(windowsArgumentPath("./..."), ".\\")
  assert.equal(windowsArgumentPath("// TODO"), "\\\\ TODO")
  assert.equal(windowsArgumentPath("fix a/b."), "fix a\\b")
})

test("on Windows a colon can end a URL scheme, a drive letter or an option", () => {
  for (const url of ["--base-url=http", 'fetch("https', "git+ssh", "postgres"]) {
    assert.equal(windowsColonTail(url, "//localhost:3000/v1"), undefined, url)
  }
  // Doubled backslashes inside program text are one separator, not a network share.
  const drive = windowsColonTail('readFileSync("C', '\\\\Users\\\\u\\\\.ssh\\\\config")')
  assert.equal(path.win32.normalize(windowsArgumentPath(drive!)!), 'C:\\Users\\u\\.ssh\\config")')
  // These still name a share, which is refused.
  for (const before of ["-o", "/o", "--log", "file", "phar", "host1"]) {
    const share = "//localhost/c$/Users/u/.ssh/config"
    assert.equal(windowsColonTail(before, share), share, before)
    assert.equal(windowsArgumentPath(share), undefined)
  }
  assert.equal(windowsColonTail("http", "///localhost/c$/x"), "///localhost/c$/x")
})

const windowsOnly = { skip: process.platform === "win32" ? false : "needs native Windows" }

test("on Windows every spelling of a credential is refused", windowsOnly, () => {
  const f = fixture()
  try {
    // A junction needs no special right, unlike a symbolic link.
    symlinkSync(path.join(f.home, ".ssh"), path.join(f.workspace, "docs"), "junction")
    const slashes = f.key.replaceAll("\\", "/")
    for (const spelling of [
      f.key,
      f.key.toUpperCase(),
      slashes,
      `/${slashes[0]!.toLowerCase()}${slashes.slice(2)}`,
      `${f.key}::$DATA`,
      `${f.key}.`,
      "docs\\id_test",
      "docs/id_test",
      "..\\..\\.ssh\\id_test",
      "~\\.ssh\\id_test",
    ]) {
      for (const arg of [spelling, `--file=${spelling}`, `-f${spelling}`]) {
        assertRefused(f.prepare("cat", [arg]), /protected configuration\/credential path/, arg)
      }
    }
    assertRefused(f.prepare("cat", [`list:${f.key}`]), /protected configuration/, "after a colon")
    for (const hidden of [`\\\\?\\${f.key}`, `//localhost/${slashes.replace(":", "$")}`]) {
      assertRefused(f.prepare("cat", [hidden]), /unsupported Windows path form/, hidden)
    }
    const source = `require("node:fs").readFileSync(${JSON.stringify(f.key)}, "utf8")`
    assertRefused(f.prepare(process.execPath, ["-e", source]), /protected configuration/, source)
    assertRefused(f.prepare("grep", ["-r", "x", "docs"]), /protected configuration/, "junction")
    assertRefused(f.prepare("grep", ["-r", "x", f.home]), /read everything under/, "parent folder")
  } finally {
    f.cleanup()
  }
})

test("a short (8.3) name of a protected folder is refused", windowsOnly, (t) => {
  const f = fixture()
  try {
    // 8.3 names can be switched off per volume; without one there is nothing to check.
    const short = path.join(f.home, "SSH~1")
    if (!existsSync(short)) return t.skip("this volume has no 8.3 names")
    assertRefused(
      f.prepare(process.execPath, ["--version", path.join(short, "id_test")]),
      /protected configuration\/credential path/,
      "8.3 name",
    )
  } finally {
    f.cleanup()
  }
})
