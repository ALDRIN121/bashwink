import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { ProgramBroker } from "../../src/standalone/program-broker.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:9",
  model: "test-model",
  credential: { kind: "none" },
  updatedAt: "2026-12-14T00:00:00.000Z",
}

function fixture(approve = true) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-broker-"))
  const workspace = path.join(root, "ws")
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(workspace, "a.txt"), "alpha\nbeta\n")
  const profile = path.join(root, "profile")
  const dirs = paths({ BASHWINK_HOME: profile })
  grantWorkspaceTrust(dirs.config, workspace, "fixture")
  const boundary = createBoundaryContext(workspace, dirs, config)
  const ledgerDir = path.join(root, "ledger")
  const ledger = RunLedger.create({
    dir: ledgerDir,
    runId: "broker-run",
    limits: { maxRequests: 100, maxTokens: 100_000, maxCostUsd: 100 },
  })
  const confirmCalls: string[] = []
  const broker = new ProgramBroker(
    {
      programId: "prog-1",
      actorId: "parent",
      runId: "broker-run",
      tools: ["list_files", "read_file", "edit_file", "run_command"],
      maxRequests: 10,
      maxTokens: 10_000,
    },
    {
      boundary,
      config,
      ledger,
      policyContext: { workspace: boundary.workspace, trusted: true, mode: "manual" },
      confirm: async (input) => {
        confirmCalls.push(input.tool)
        return approve
      },
    },
  )
  return {
    root,
    workspace,
    broker,
    ledger,
    confirmCalls,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("BW-098 broker: read tool dispatches through the boundary with ledger settlement", async () => {
  const f = fixture()
  try {
    const result = await f.broker.handle({ tool: "read_file", input: { path: "a.txt" } })
    assert.equal(result.ok, true, result.reason ?? "broker call failed")
    assert.match(result.output, /alpha/)
    assert.equal(f.ledger.usage().requests, 1)
    assert.equal(f.ledger.usage().pending, 0)
  } finally {
    f.cleanup()
  }
})

test("BW-098 broker: nested execute_code and session spawning are hard-forbidden", async () => {
  const f = fixture()
  try {
    for (const tool of ["execute_code", "spawn_session", "agent"]) {
      const result = await f.broker.handle({ tool, input: {} })
      assert.equal(result.ok, false, tool)
      assert.match(result.reason ?? "", /forbidden/)
    }
    assert.equal(f.ledger.usage().requests, 0, "forbidden requests never spend")
  } finally {
    f.cleanup()
  }
})

test("BW-098 broker: a tool outside the program grant refuses without dispatch", async () => {
  const f = fixture()
  try {
    const narrow = new ProgramBroker(
      {
        programId: "prog-2",
        actorId: "parent",
        runId: "broker-run",
        tools: ["read_file"],
        maxRequests: 10,
        maxTokens: 10_000,
      },
      {
        boundary: (f.broker as unknown as { deps: { boundary: never } }).deps.boundary,
        config,
        ledger: (f.broker as unknown as { deps: { ledger: RunLedger } }).deps.ledger,
        policyContext: { workspace: f.workspace, trusted: true, mode: "manual" },
        confirm: async () => true,
      },
    )
    const result = await narrow.handle({
      tool: "edit_file",
      input: { path: "a.txt", newText: "x" },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason ?? "", /outside the program grant/)
    assert.match(readFileSync(path.join(f.workspace, "a.txt"), "utf8"), /alpha/)
  } finally {
    f.cleanup()
  }
})

test("BW-098 broker: edit requires operator confirmation; decline leaves the file untouched", async () => {
  const declined = fixture(false)
  try {
    const result = await declined.broker.handle({
      tool: "edit_file",
      input: { path: "a.txt", oldText: "alpha", newText: "CHANGED" },
    })
    assert.equal(result.ok, false)
    assert.match(readFileSync(path.join(declined.workspace, "a.txt"), "utf8"), /^alpha/m)
  } finally {
    declined.cleanup()
  }

  const approved = fixture(true)
  try {
    const result = await approved.broker.handle({
      tool: "edit_file",
      input: { path: "a.txt", oldText: "alpha", newText: "CHANGED" },
    })
    assert.equal(result.ok, true, result.reason ?? "broker call failed")
    // R4-008: guest edits are proposals — nothing is applied until the host
    // explicitly applies the proposal (stale-target revalidated at apply).
    assert.ok(result.proposal !== undefined, "edit must return a proposal, not apply directly")
    assert.match(
      readFileSync(path.join(approved.workspace, "a.txt"), "utf8"),
      /^alpha/m,
      "proposal alone must not modify the file",
    )
    const applied = approved.broker.applyProposal(result.proposal)
    assert.equal(applied.ok, true, applied.reason ?? "apply failed")
    assert.match(readFileSync(path.join(approved.workspace, "a.txt"), "utf8"), /CHANGED/)
    assert.ok(approved.confirmCalls.includes("edit_file"))
  } finally {
    approved.cleanup()
  }
})

test("BW-098 broker: paths escaping the workspace refuse at the boundary", async () => {
  const f = fixture()
  try {
    const result = await f.broker.handle({ tool: "read_file", input: { path: "../outside.txt" } })
    assert.equal(result.ok, false)
  } finally {
    f.cleanup()
  }
})
