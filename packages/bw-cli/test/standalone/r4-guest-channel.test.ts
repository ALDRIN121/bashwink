/**
 * R4-023 acceptance: the guest broker channel is a bounded, authenticated
 * per-run transport. Malformed, oversized, duplicate and substituted
 * channel entries are refused without dispatch; no host I/O follows a
 * guest-controlled path; a genuine request still round-trips.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { executeCodeIsolated, nodeBinaryPath } from "../../src/standalone/execute-code.ts"
import { ProgramBroker } from "../../src/standalone/program-broker.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
import { paths } from "../../src/paths.ts"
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

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-023-"))
  const workspace = path.join(root, "ws")
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(workspace, "a.txt"), "alpha\nbeta\n")
  const profile = path.join(root, "profile")
  const dirs = paths({ BASHWINK_HOME: profile })
  grantWorkspaceTrust(dirs.config, workspace, "fixture")
  const boundary = createBoundaryContext(workspace, dirs, config)
  const ledger = RunLedger.create({
    dir: path.join(root, "ledger"),
    runId: "r4-023-run",
    limits: { maxRequests: 1000, maxTokens: 10_000_000, maxCostUsd: -1 },
  })
  const broker = new ProgramBroker(
    {
      programId: "prog-1",
      actorId: "parent",
      runId: "r4-023-run",
      tools: ["read_file", "edit_file", "run_command"],
      maxRequests: 50,
      maxTokens: 100_000,
    },
    {
      boundary,
      config,
      ledger,
      policyContext: { workspace: boundary.workspace, trusted: true, mode: "manual" },
      confirm: async () => true,
      timeoutMs: 10_000,
    },
  )
  return { root, workspace, broker, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test(
  "R4-023: real guest round-trips one allowed read; malformed/oversized/duplicate frames never dispatch",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      // The guest abuses the channel itself: valid request, garbage line,
      // oversized frame, duplicate seq — only the valid one may dispatch.
      const program = [
        "const fs = require('fs');",
        "const path = require('path');",
        "const scratch = process.cwd();",
        "const req = path.join(scratch, '.bw-broker-requests.ndjson');",
        "const append = (o) => fs.appendFileSync(req, (typeof o === 'string' ? o : JSON.stringify(o)) + String.fromCharCode(10));",
        "const main = async () => {",
        "  const ok = await globalThis.brokerRequest('read_file', { path: 'a.txt' });",
        "  console.log('OK=' + ok.ok);",
        "  append('not json at all');",
        "  append({ seq: 900, tool: 'read_file', input: { path: 'a.txt', pad: 'x'.repeat(70000) } });",
        "  append({ seq: 1, tool: 'read_file', input: { path: 'a.txt' } });",
        "  await new Promise((r) => setTimeout(r, 300));",
        "  console.log('DONE');",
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
      assert.match(record.output ?? "", /OK=true/)
      assert.match(record.output ?? "", /DONE/)
      // Exactly one broker dispatch (the valid read). Duplicate seq 1 and
      // the oversized seq 900 frame never reached the broker.
      assert.equal(f.broker.requestsUsed(), 1, `requestsUsed=${f.broker.requestsUsed()}`)
    } finally {
      f.cleanup()
    }
  },
)

test(
  "R4-023: guest-planted response symlink is never followed (no external write)",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      const outside = path.join(f.root, "outside.txt")
      writeFileSync(outside, "ORIGINAL\n")
      // Guest pre-plants `.bw-broker-response-1.json` as a symlink to a
      // file outside scratch. The host must refuse the O_EXCL write —
      // the outside file must be byte-identical afterwards.
      const program = [
        "const fs = require('fs');",
        "const path = require('path');",
        "const scratch = process.cwd();",
        "try { fs.symlinkSync(" +
          JSON.stringify(outside) +
          ", path.join(scratch, '.bw-broker-response-1.json')); } catch {}",
        "const main = async () => {",
        "  const r = await globalThis.brokerRequest('read_file', { path: 'a.txt' });",
        "  console.log('R=' + (r && r.ok));",
        "};",
        "main().then(() => {}, (e) => { console.log('ERR'); process.exit(0); });",
      ].join("\n")
      const record = await executeCodeIsolated({
        config,
        programId: "guest-prog-2",
        programText: program,
        runtimePath: nodeBinaryPath(),
        workDir: f.workspace,
        timeoutMs: 60_000,
        broker: f.broker,
      })
      assert.equal(record.outcome, "completed", record.detail)
      assert.equal(
        readFileSync(outside, "utf8"),
        "ORIGINAL\n",
        "host must never write through a guest symlink",
      )
      // The request itself may have dispatched (response undeliverable);
      // what matters is zero external effect.
      assert.ok(existsSync(path.join(f.workspace, "a.txt")))
    } finally {
      f.cleanup()
    }
  },
)
