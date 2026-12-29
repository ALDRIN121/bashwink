import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { verifyProofPack } from "../../src/standalone/proof.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import {
  isStaticCheckInvocation,
  isTestRunnerInvocation,
  mayRunTests,
  parseObservedTestResults,
} from "../../src/standalone/test-results.ts"
import type { StandaloneConfig, TaskResult } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "script-model",
  credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
  updatedAt: "2026-12-29T00:00:00.000Z",
}

// On Windows a bare `npm` finds the shell script beside `npm.cmd`, which Node cannot start.
const NPM = process.platform === "win32" ? "npm.cmd" : "npm"

const REAL_TEST = `import test from "node:test"
import assert from "node:assert/strict"
import { add } from "./src.mjs"
test("adds", () => assert.equal(add(1, 2), 3))
`
const BREAK = { path: "src.mjs", oldText: "a + b", newText: "a - b" }
const KEEP = { path: "src.mjs", oldText: "a + b", newText: "b + a" }

interface Scenario {
  readonly files?: Readonly<Record<string, string>>
  readonly edit?: { readonly path: string; readonly oldText: string; readonly newText: string }
  readonly commands: ReadonlyArray<readonly [string, ...string[]]>
  readonly criterion?: string
  readonly prompt?: string
}

/** Run scripted steps in manual mode with every action approved, and return the sealed result. */
async function scenario(input: Scenario): Promise<TaskResult> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-verified-")))
  try {
    const workspace = path.join(root, "workspace")
    mkdirSync(workspace)
    const files = { "src.mjs": "export const add = (a, b) => a + b\n", ...input.files }
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(path.join(workspace, name), text)
    }
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(dirs.config, workspace, "tester")
    if (input.criterion) {
      createStandaloneContract(dirs.data, workspace, {
        objective: "change it",
        allowedPaths: ["src.mjs"],
        criteria: [{ id: "c1", statement: "check passes", command: input.criterion }],
      })
    }
    const contract = input.criterion
      ? approveActiveContract(dirs.data, workspace, "tester")
      : undefined
    const steps = [
      ...(input.edit ? [{ name: "edit_file", input: { ...input.edit } }] : []),
      ...input.commands.map(([command, ...args]) => ({
        name: "run_command",
        input: { command, args },
      })),
    ]
    let turn = 0
    const result = await runTask(
      {
        workspace,
        prompt: input.prompt ?? "do it",
        trusted: true,
        config,
        permissionMode: "manual",
        ...(contract ? { contract } : {}),
      },
      {
        paths: dirs,
        env: {
          ...process.env,
          PATH: process.env.PATH ?? process.env.Path,
          TEST_PROVIDER_KEY: "k",
        },
        confirmAction: async () => "once",
        completeImpl: async () => {
          const step = steps[turn]
          turn += 1
          return step
            ? {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: `c${turn}`, ...step }],
                toolInputErrors: [],
              }
            : { text: "Done.", finishReason: "stop", toolCalls: [], toolInputErrors: [] }
        },
      },
    )
    assert.equal(result.outcome, "completed", result.stopReason ?? "")
    assert.equal(verifyProofPack(result.proofPack!).ok, true, "the sealed proof is consistent")
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function assertUnverified(result: TaskResult, reason: RegExp): void {
  const reasons = result.proofPack?.unverifiedReasons.join("\n") ?? ""
  assert.equal(result.claimStatus, "done_unverified", reasons)
  assert.match(reasons, reason)
}

test("a broken change is not verified by a test file that contains no test", async () => {
  for (const args of [
    ["x.test.mjs"],
    ["--test", "x.test.mjs"],
    ["--test", "--test-reporter=spec", "x.test.mjs"],
    ["--test"],
  ]) {
    const result = await scenario({
      files: { "x.test.mjs": "" },
      edit: BREAK,
      commands: [["node", ...args]],
    })
    assertUnverified(result, /test file exited 0 without reporting a test/)
    // The command itself did succeed, and is not reported as a failure.
    assert.equal(result.proofPack?.checks[0]?.status, "passed")
    assert.equal(result.proofPack?.checks[0]?.kind, "command")
  }
})

test("an empty test file does not verify a run without edits either", async () => {
  const result = await scenario({
    files: { "x.test.mjs": "// nothing here yet\n" },
    commands: [["node", "x.test.mjs"]],
  })
  assertUnverified(result, /nothing was verified/)
})

test("a lint or type check is reported as itself and never as a passing test", async () => {
  const pkg = JSON.stringify({ scripts: { lint: "node --version", typecheck: "node --version" } })
  for (const edit of [BREAK, undefined]) {
    const result = await scenario({
      files: { "package.json": pkg },
      ...(edit ? { edit } : {}),
      commands: [[NPM, "run", "lint"]],
    })
    assertUnverified(result, /Lint or type checks passed; they do not show that any test ran/)
    assert.equal(result.proofPack?.checks[0]?.kind, "static")
    assert.match(result.proofSummary ?? "", /lint\/type check, not a test/)
  }
})

test("a question answered after a plain command is not verified", async () => {
  const result = await scenario({
    prompt: "Is the login code safe?",
    commands: [["git", "--version"]],
  })
  assertUnverified(result, /none of them was a test or an approved criterion/)
})

test("one observed passing test still verifies, however the file is started", async () => {
  for (const args of [["--test", "x.test.mjs"], ["x.test.mjs"], ["--test"]]) {
    const result = await scenario({
      files: { "x.test.mjs": REAL_TEST, "empty.test.mjs": "" },
      edit: KEEP,
      commands: [["node", ...args]],
    })
    assert.equal(result.claimStatus, "verified", args.join(" "))
    assert.equal(result.proofPack?.checks[0]?.observedPasses, 1, "an empty file adds no pass")
  }
  const noEdit = await scenario({
    files: { "x.test.mjs": REAL_TEST },
    commands: [["node", "--test", "x.test.mjs"]],
  })
  assert.equal(noEdit.claimStatus, "verified")
})

test("a package script counts as a test only when its output shows one passing", async () => {
  const run = (script: string) =>
    scenario({
      files: {
        "x.test.mjs": REAL_TEST,
        "package.json": JSON.stringify({ scripts: { check: script, "test:unit": script } }),
      },
      edit: KEEP,
      commands: [[NPM, "run", "test:unit"]],
    })
  const tested = await run("node --test x.test.mjs")
  assert.equal(tested.claimStatus, "verified")
  const untested = await run("node --version")
  assertUnverified(untested, /No recognized test or verification suite passed/)
  assert.equal(untested.proofPack?.checks[0]?.status, "passed")
})

test("a lint check that the user approved as the criterion still verifies", async () => {
  const result = await scenario({
    files: { "package.json": JSON.stringify({ scripts: { lint: "node --version" } }) },
    edit: KEEP,
    commands: [[NPM, "run", "lint"]],
    criterion: `${NPM} run lint`,
  })
  assert.equal(result.proofPack?.criteria[0]?.status, "passed")
  assert.equal(result.claimStatus, "verified")
})

test("offline verification refuses a verified claim that rests on a plain command", async () => {
  const result = await scenario({ commands: [["git", "--version"]] })
  const forged = verifyProofPack({
    ...result.proofPack!,
    verified: true,
    claimStatus: "verified",
    unverifiedReasons: [],
  })
  assert.equal(forged.ok, false)
  assert.ok(forged.issues.some((issue) => /without a passed test or criterion/.test(issue)))
})

test("the command shapes do not overlap: a runner, a possible runner, or a static check", () => {
  const shape = (line: string): string => {
    const [command, ...args] = line.split(" ")
    return [
      isTestRunnerInvocation(command!, args) ? "test" : "",
      mayRunTests(command!, args) ? "maybe" : "",
      isStaticCheckInvocation(command!, args) ? "static" : "",
    ]
      .filter(Boolean)
      .join("+")
  }
  for (const [line, expected] of [
    ["node --test x.test.js", "test"],
    ["python3 -m unittest", "test"],
    ["npm run test", "test"],
    ["cargo test", "test"],
    ["node x.test.js", "maybe"],
    ["npm run test:unit", "maybe"],
    ["npm run check", "maybe+static"],
    ["npm run lint", "static"],
    ["tsc --noEmit", "static"],
    ["cargo clippy", "static"],
    ["node x.js", ""],
    ["ls", ""],
  ] as const) {
    assert.equal(shape(line), expected, line)
  }
})

test("unittest totals are read, so a passing suite is not taken for an unreadable one", () => {
  const read = (end: string, ran = 3) =>
    parseObservedTestResults(`...\n${"-".repeat(70)}\nRan ${ran} tests in 0.001s\n\n${end}\n`)
  assert.deepEqual(read("OK"), { passes: 3, failures: 0, skipped: 0 })
  assert.deepEqual(read("OK (skipped=1)"), { passes: 2, failures: 0, skipped: 1 })
  assert.deepEqual(read("FAILED (failures=1, errors=1)"), { passes: 1, failures: 2, skipped: 0 })
  assert.deepEqual(read("NO TESTS RAN", 0), { passes: 0, failures: 0, skipped: 0 })
})
