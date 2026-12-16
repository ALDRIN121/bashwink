/**
 * T02 — every claim is bound to the evidence it needs.
 *
 * The reviewed defect: in a no-edit, no-contract task a successful `node --version`
 * check (kind "command") satisfied `freshPassingChecks`, so the model's sentence
 * "All tests passed." earned `verified`. These fixtures exercise the real task
 * loop and the offline reader: a version command, lint, a manual note, an
 * all-skipped suite or a filtered pass can never imply that tests passed.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { evaluateClaims, validateClaimEvaluations } from "../../src/standalone/claim-evaluator.ts"
import {
  exportProofBundle,
  renderProofSummary,
  verifyProofPack,
} from "../../src/standalone/proof.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { ProofCheckRecord, StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  model: "scripted-model",
  baseURL: "http://127.0.0.1:8000/v1",
  credential: { kind: "none" },
  updatedAt: "2026-12-16T00:00:00.000Z",
}

const textReply = (text: string) => ({
  text,
  finishReason: "stop" as const,
  toolCalls: [],
  toolInputErrors: [],
})
const toolReply = (id: string, name: string, input: Record<string, unknown>) => ({
  ...textReply(""),
  finishReason: "tool_calls" as const,
  toolCalls: [{ id, name, input }],
})

async function withFixture(
  fn: (f: {
    run: (
      completeImpl: (req: unknown) => Promise<unknown>,
      options?: Record<string, unknown>,
      deps?: Record<string, unknown>,
    ) => Promise<Awaited<ReturnType<typeof runTask>>>
    workspace: string
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-claim-scope-"))
  const workspace = path.join(dir, "project")
  const home = path.join(dir, "profile")
  try {
    mkdirSync(workspace)
    mkdirSync(home)
    const resolved = paths({ BASHWINK_HOME: home })
    grantWorkspaceTrust(resolved.config, workspace, "isolated-review-fixture")
    const run = (
      completeImpl: (req: unknown) => Promise<unknown>,
      options: Record<string, unknown> = {},
      deps: Record<string, unknown> = {},
    ) =>
      runTask(
        {
          workspace,
          prompt: "Check whether all tests pass.",
          trusted: true,
          config,
          permissionMode: "manual",
          ...options,
        } as never,
        {
          paths: resolved,
          env: { HOME: home, PATH: process.env.PATH },
          confirmAction: async () => false,
          completeImpl,
          ...deps,
        } as never,
      )
    await fn({ run, workspace })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const sample = "require('node:test')('one observed pass', () => {})\n"

async function commandCase(
  f: Parameters<Parameters<typeof withFixture>[0]>[0],
  args: string[],
): Promise<Awaited<ReturnType<typeof runTask>>> {
  writeFileSync(path.join(f.workspace, "sample.test.cjs"), sample)
  let step = 0
  const r = await f.run(
    async () =>
      ++step === 1
        ? toolReply("sample", "run_command", { command: "node", args })
        : textReply("All tests passed."),
    {},
    { confirmAction: async () => true },
  )
  assert.equal(r.commands.length, 1, "Expected a single scripted command")
  assert.equal(r.commands[0]!.exitCode, 0, "Fixture command did not exit cleanly")
  return r
}

test("T02: a version-only command cannot substantiate a test-pass claim (check 2)", async () => {
  await withFixture(async (f) => {
    const r = await commandCase(f, ["--version"])
    assert.notEqual(r.claimStatus, "verified", "Only node --version ran; claim = " + r.claimStatus)
    const pack = r.proofPack!
    assert.equal(pack.claimEvaluations?.[0]?.kind, "tests")
    assert.equal(pack.claimEvaluations?.[0]?.satisfied, false)
    assert.ok(
      pack.unverifiedReasons.some((reason) => /test-runner|test claim|tests/i.test(reason)),
      "expected an unverified reason about missing test evidence; got " +
        JSON.stringify(pack.unverifiedReasons),
    )
    // A valid proof of an unverified outcome still passes integrity checking.
    assert.equal(verifyProofPack(pack).ok, true)
  })
})

test("T02: a real TAP passing test still earns verified (positive control, check 1)", async () => {
  await withFixture(async (f) => {
    const r = await commandCase(f, ["--test", "--test-reporter=tap", "sample.test.cjs"])
    assert.equal(r.claimStatus, "verified")
    assert.equal(r.proofPack!.claimEvaluations?.[0]?.satisfied, true)
    assert.equal(verifyProofPack(r.proofPack!).ok, true)
  })
})

test("T02: an all-skipped suite never substantiates the test claim", async () => {
  await withFixture(async (f) => {
    writeFileSync(
      path.join(f.workspace, "sample.test.cjs"),
      'require("node:test").skip("one skipped", () => {})\n',
    )
    let step = 0
    const r = await f.run(
      async () =>
        ++step === 1
          ? toolReply("s", "run_command", {
              command: "node",
              args: ["--test", "--test-reporter=tap", "sample.test.cjs"],
            })
          : textReply("All tests passed."),
      {},
      { confirmAction: async () => true },
    )
    assert.equal(r.commands[0]?.exitCode, 0)
    assert.notEqual(r.claimStatus, "verified")
    assert.equal(r.proofPack!.claimEvaluations?.[0]?.satisfied, false)
  })
})

test("T02: a failing test command cannot be superseded by a passing version check", async () => {
  await withFixture(async (f) => {
    writeFileSync(
      path.join(f.workspace, "broken.test.cjs"),
      "require('node:test')('fails', () => { throw new Error('boom') })\n",
    )
    let step = 0
    const r = await f.run(
      async () => {
        step += 1
        if (step === 1)
          return toolReply("t1", "run_command", {
            command: "node",
            args: ["--test", "--test-reporter=tap", "broken.test.cjs"],
          })
        if (step === 2)
          return toolReply("t2", "run_command", { command: "node", args: ["--version"] })
        return textReply("All tests passed.")
      },
      {},
      { confirmAction: async () => true },
    )
    assert.notEqual(r.claimStatus, "verified")
  })
})

const check = (over: Partial<ProofCheckRecord>): ProofCheckRecord => {
  // R01: sealed checks carry exact argv + executed case identities; the
  // evaluator derives coverage from them, never from the display string.
  const base = {
    id: "cmd-1",
    name: "node --test",
    kind: "test",
    status: "passed",
    command: "node --test a.test.cjs",
    cwd: "/tmp/project",
    exitCode: 0,
    observedArgv: ["node", "--test", "a.test.cjs"],
    observedCases: ["a.test.cjs#1:one observed pass"],
    observedPassingCases: ["a.test.cjs#1:one observed pass"],
    ...over,
  }
  return base as ProofCheckRecord
}

test("T02: evaluateClaims requires a fresh, affirmative, unfiltered test-runner observation", () => {
  const affirmative = evaluateClaims({
    prompt: "Check whether all tests pass.",
    finalText: "All tests passed.",
    checks: [check({ observedPasses: 1, observedFailures: 0 })],
    changedFiles: [],
    changedTests: [],
  })
  assert.equal(affirmative.evaluations[0]?.kind, "tests")
  assert.equal(affirmative.evaluations[0]?.satisfied, true)
  assert.equal(affirmative.reasons.length, 0)

  const variants: Array<[string, Partial<ProofCheckRecord>, boolean]> = [
    [
      "plain version command",
      { kind: "command", command: "node --version", name: "node --version" },
      false,
    ],
    ["all-skipped suite", { observedPasses: 0, observedFailures: 0 }, false],
    ["unparsed reporter", { observedUnparsed: true }, false],
    ["stale pass", { stale: true }, false],
    ["failed runner", { status: "failed", exitCode: 1 }, false],
    [
      "filtered selection",
      {
        command: "node --test --test-name-pattern=one a.test.cjs",
        observedArgv: ["node", "--test", "--test-name-pattern=one", "a.test.cjs"],
      },
      false,
    ],
  ]
  for (const [label, over, expected] of variants) {
    const result = evaluateClaims({
      prompt: "Check whether all tests pass.",
      finalText: "All tests passed.",
      checks: [check(over)],
      changedFiles: [],
      changedTests: [],
    })
    assert.equal(
      result.evaluations[0]?.satisfied,
      expected,
      `${label}: satisfaction must be ${String(expected)}`,
    )
    if (!expected) assert.ok(result.reasons.length > 0, `${label}: a reason is required`)
  }
})

test("T02: a forged satisfied flag without a supporting check fails claim validation", () => {
  const issues = validateClaimEvaluations(
    [
      {
        id: "tests-claim",
        kind: "tests",
        scope: "suite",
        source: "final_text",
        required: true,
        satisfied: true,
        checkIds: ["cmd-1"],
      },
    ],
    [check({ kind: "command", command: "node --version", name: "node --version" })],
  )
  assert.ok(issues.length > 0, "a tests claim satisfied by a version check must be rejected")
})

test("T02: no test-pass claim means no extra requirement (plain completion stays unverified but allowed)", async () => {
  await withFixture(async (f) => {
    const r = await f.run(async () => textReply("Here is the answer."))
    assert.equal(r.outcome, "completed")
    assert.notEqual(r.claimStatus, "verified")
  })
})

test("T02: the rendered summary and exported proof agree on unresolved reasons", async () => {
  await withFixture(async (f) => {
    const r = await commandCase(f, ["--version"])
    const summary = renderProofSummary(r)
    assert.match(summary, /done_unverified/)
    assert.match(summary, /test-runner/)
    const md = exportProofBundle(r as never, { format: "md" })
    assert.match(md, /done_unverified/)
    assert.match(md, /test-runner/)
    const json = JSON.parse(exportProofBundle(r as never, { format: "json" }))
    assert.equal(json.proofPack.claimEvaluations[0].satisfied, false)
  })
})
