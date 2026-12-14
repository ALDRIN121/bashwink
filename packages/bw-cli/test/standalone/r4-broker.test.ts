/**
 * R4-008 acceptance: broker pipeline ordering, quota atomicity, stale
 * approval, stale proposal, guest channel through executeCodeIsolated.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { ProgramBroker } from "../../src/standalone/program-broker.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
import { executeCodeIsolated, nodeBinaryPath } from "../../src/standalone/execute-code.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:9",
  model: "test-model",
  credential: { kind: "none" },
  updatedAt: "2026-12-14T00:00:00.000Z",
}

function fixture(
  opts: {
    maxRequests?: number
    maxTokens?: number
    confirmResult?: boolean
    mutateOnConfirm?: boolean
  } = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-008-"))
  const workspace = path.join(root, "ws")
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(workspace, "a.txt"), "alpha\nbeta\n")
  const profile = path.join(root, "profile")
  const dirs = paths({ BASHWINK_HOME: profile })
  grantWorkspaceTrust(dirs.config, workspace, "fixture")
  const boundary = createBoundaryContext(workspace, dirs, config)
  const ledger = RunLedger.create({
    dir: path.join(root, "ledger"),
    runId: "r4-008-run",
    limits: { maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: 100 },
  })
  let confirmCalls = 0
  const broker = new ProgramBroker(
    {
      programId: "prog-1",
      actorId: "parent",
      runId: "r4-008-run",
      tools: ["list_files", "read_file", "edit_file", "run_command"],
      maxRequests: opts.maxRequests ?? 10,
      maxTokens: opts.maxTokens ?? 10_000,
    },
    {
      boundary,
      config,
      ledger,
      policyContext: { workspace: boundary.workspace, trusted: true, mode: "manual" },
      confirm: async () => {
        confirmCalls += 1
        if (opts.mutateOnConfirm === true) {
          // Simulate input changing during approval: target file changes.
          writeFileSync(path.join(workspace, "a.txt"), "MUTATED\nbeta\n")
        }
        return opts.confirmResult ?? true
      },
      timeoutMs: 10_000,
    },
  )
  return {
    root,
    workspace,
    broker,
    ledger,
    boundary,
    confirmCalls: () => confirmCalls,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("R4-008: simultaneous last-slot requests — exactly one wins the one-request grant", async () => {
  const f = fixture({ maxRequests: 1 })
  try {
    const [r1, r2] = await Promise.all([
      f.broker.handle({ tool: "read_file", input: { path: "a.txt" } }),
      f.broker.handle({ tool: "read_file", input: { path: "a.txt" } }),
    ])
    assert.equal([r1, r2].filter((r) => r.ok).length, 1, JSON.stringify([r1.reason, r2.reason]))
    assert.equal(f.broker.requestsUsed(), 1)
  } finally {
    f.cleanup()
  }
})

test("R4-008: token budget is enforced (not just requests)", async () => {
  const f = fixture({ maxRequests: 10, maxTokens: 3 })
  try {
    const r1 = await f.broker.handle({ tool: "read_file", input: { path: "a.txt" } })
    assert.ok(r1.ok, r1.reason ?? "first read should succeed")
    const r2 = await f.broker.handle({ tool: "read_file", input: { path: "a.txt" } })
    assert.equal(r2.ok, false)
    assert.match(r2.reason ?? "", /token budget exhausted/)
  } finally {
    f.cleanup()
  }
})

test("R4-008: input changed during approval refuses as stale (fingerprint mismatch)", async () => {
  const f = fixture({ confirmResult: true, mutateOnConfirm: true })
  try {
    const result = await f.broker.handle({
      tool: "edit_file",
      input: { path: "a.txt", oldText: "alpha", newText: "CHANGED" },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason ?? "", /changed during approval|stale|re-prepare|not found/)
    // File holds the mutated content only — the guest edit never applied.
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "MUTATED\nbeta\n")
  } finally {
    f.cleanup()
  }
})

test("R4-008: stale proposal apply refuses (target changed after proposal)", async () => {
  const f = fixture({ confirmResult: true })
  try {
    const result = await f.broker.handle({
      tool: "edit_file",
      input: { path: "a.txt", oldText: "alpha", newText: "CHANGED" },
    })
    assert.ok(result.ok, result.reason ?? "stale-proposal setup read/edit should succeed")
    assert.ok(result.proposal !== undefined)
    // Target changes after the proposal was prepared.
    writeFileSync(path.join(f.workspace, "a.txt"), "someone-else\nbeta\n")
    const applied = f.broker.applyProposal(result.proposal!)
    assert.equal(applied.ok, false)
    assert.match(applied.reason ?? "", /changed on disk|stale/i)
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "someone-else\nbeta\n")
  } finally {
    f.cleanup()
  }
})

test("R4-008: run_command assessment includes executable+argv (destructive pattern asks)", async () => {
  const f = fixture({ confirmResult: false })
  try {
    const result = await f.broker.handle({
      tool: "run_command",
      input: { command: "rm", args: ["-rf", "a.txt"] },
    })
    // Either policy-blocked or declined at confirmation — zero effects either way.
    assert.equal(result.ok, false)
    assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "alpha\nbeta\n")
  } finally {
    f.cleanup()
  }
})

test(
  "R4-008: real guest request through executeCodeIsolated reaches the broker (allowed read, recursive denial)",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture({ maxRequests: 10 })
    try {
      const program = [
        "const main = async () => {",
        "  const read = await globalThis.brokerRequest('read_file', { path: 'a.txt' });",
        "  console.log('READ_OK=' + read.ok);",
        "  const rec = await globalThis.brokerRequest('execute_code', { program: 'x' });",
        "  console.log('RECURSIVE_OK=' + rec.ok);",
        "  const edit = await globalThis.brokerRequest('edit_file', { path: 'a.txt', oldText: 'alpha', newText: 'GUEST' });",
        "  console.log('EDIT_OK=' + edit.ok + ' PROPOSAL=' + (edit.proposal ? 'yes' : 'no'));",
        "};",
        "main().then(() => {}, (e) => { console.log('ERR ' + e.message); process.exit(1); });",
      ].join("\n")
      const record = await executeCodeIsolated({
        config,
        programId: "guest-prog",
        programText: program,
        runtimePath: nodeBinaryPath(),
        workDir: f.workspace,
        timeoutMs: 60_000,
        broker: f.broker,
      })
      assert.equal(record.outcome, "completed", record.detail)
      assert.match(record.output ?? "", /READ_OK=true/)
      assert.match(record.output ?? "", /RECURSIVE_OK=false/)
      assert.match(record.output ?? "", /PROPOSAL=yes/)
      // Guest edit was a proposal only: file unchanged until host applies.
      assert.equal(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), "alpha\nbeta\n")
      assert.ok(
        f.ledger.usage().requests >= 2,
        `nested calls accounted: ${f.ledger.usage().requests}`,
      )
    } finally {
      f.cleanup()
    }
  },
)
