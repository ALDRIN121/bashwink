/**
 * R4-001/R4-005 acceptance:
 * - A writer granted only edit_file never launches a shell worker.
 * - A program executor requires execute_code in the CHILD grant (parent
 *   grant alone no longer permits dispatch).
 * - An authorized read-only worker runs confined with zero writable
 *   roots; its write attempt fails at the boundary and no changes land.
 * - Shared step ceiling + run deadline refuse/cancel actively.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-001b-"))
  const repo = path.join(root, "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: repo })
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo })
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repo })
  writeFileSync(path.join(repo, "seed.txt"), "seed\n")
  execFileSync("git", ["add", "."], { cwd: repo })
  execFileSync("git", ["commit", "-qm", "seed"], { cwd: repo })
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()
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
  grantWorkspaceTrust(paths({ BASHWINK_HOME: home }).config, repo, "fixture")
  const env = {
    ...process.env,
    BASHWINK_HOME: home,
    HOME: root,
    BASHWINK_EVIDENCE: "off",
  }
  return { root, repo, head, home, env }
}

async function runTeam(
  f: ReturnType<typeof fixture>,
  runId: string,
  extra: readonly string[] = [],
) {
  const io = fakeIo()
  const code = await runStandalone(
    [
      "team",
      "run",
      "--file",
      path.join(f.root, "team.json"),
      "--repo",
      f.repo,
      "--run",
      runId,
      ...extra,
    ],
    { cwd: f.repo, env: f.env, io },
  )
  const resultsFile = path.join(f.home, "data", "phase4", runId, "results.json")
  const results = existsSync(resultsFile)
    ? (JSON.parse(readFileSync(resultsFile, "utf8")) as {
        envelope: { id: string }
        status: string
        reasons: string[]
        artifact?: { claim: string; changedPaths: string[]; knownRisks: string[] }
      }[])
    : []
  return { code, out: io.out.join("\n"), err: io.err.join("\n"), results }
}

function writeWorker(f: ReturnType<typeof fixture>, body: string): string {
  const file = path.join(f.root, "worker.cjs")
  writeFileSync(file, body)
  return file
}

function spec(f: ReturnType<typeof fixture>, workerFile: string, children: readonly unknown[], parent?: unknown) {
  writeFileSync(
    path.join(f.root, "team.json"),
    JSON.stringify({
      children,
      ...(parent !== undefined ? { parent } : {}),
      executor: { kind: "shell", command: "node", args: [workerFile, "{{childId}}"] },
    }),
  )
}

const GOOD_WORKER = [
  "const fs = require('fs');",
  "fs.mkdirSync('src', { recursive: true });",
  "fs.writeFileSync('src/value.cjs', 'module.exports = 1;\\n');",
  "console.log('wrote');",
  "",
].join("\n")

test("R4-001: writer granted only edit_file never launches its shell worker", async () => {
  const f = fixture()
  try {
    const worker = writeWorker(f, GOOD_WORKER)
    const child = {
      id: "kid-1",
      goal: "write value",
      mode: "write",
      readablePaths: ["."],
      writablePaths: ["src"],
      testChecks: ["node --check src/value.cjs"],
      model: "cli-model",
      budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 30_000 },
      tools: ["edit_file"],
      network: false,
      credentials: [],
      cancellable: true,
      depth: 0,
    }
    spec(f, worker, [child])
    const ran = await runTeam(f, "r4-001-edit-only")
    assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`)
    assert.equal(
      existsSync(path.join(f.repo, ".bashwink-worktrees", "kid-1", "src", "value.cjs")),
      false,
      "denied executor must have zero launches/effects",
    )
    const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")
    assert.ok(kid1 !== undefined, `${ran.out}\n${ran.err}`)
    // R4-001 (round 5): insufficient grant is a scheduler REJECTION
    // (never spawnable) -- classified before allocation, zero launches.
    assert.equal(kid1.status, "rejected")
    assert.match(kid1.reasons.join(" "), /run_command|shell dispatch|refused|checks cannot run/i)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-001: program executor requires execute_code in the CHILD grant (parent alone refuses)", async () => {
  const f = fixture()
  try {
    const program = path.join(f.root, "program.cjs")
    writeFileSync(program, "console.log('program ran');\n")
    const child = {
      id: "kid-1",
      goal: "run program",
      mode: "read",
      readablePaths: ["."],
      writablePaths: [],
      testChecks: ["node --check seed.txt"],
      model: "cli-model",
      budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 30_000 },
      tools: ["read_file"],
      network: false,
      credentials: [],
      cancellable: true,
      depth: 0,
    }
    // Parent grant DOES carry execute_code; the child does not.
    const parent = {
      tools: ["list_files", "read_file", "execute_code"],
      writablePaths: ["."],
      readablePaths: ["."],
      network: false,
      credentials: [],
      budget: { maxRequests: 100, maxTokens: 100_000, maxSteps: 20, timeoutMs: 60_000 },
      model: "cli-model",
    }
    writeFileSync(
      path.join(f.root, "team.json"),
      JSON.stringify({ children: [child], parent }),
    )
    const ran = await runTeam(f, "r4-001-program-guard", ["--executor-program", program])
    assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`)
    const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")
    assert.ok(kid1 !== undefined, `${ran.out}\n${ran.err}`)
    // R4-001 (round 5): insufficient grant rejects at validation (never spawnable).
    assert.equal(kid1.status, "rejected")
    assert.match(kid1.reasons.join(" "), /execute_code|checks cannot run/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-001: authorized read-only worker runs confined; write attempt leaves no changes", async () => {
  const f = fixture()
  try {
    const worker = writeWorker(
      f,
      [
        "const fs = require('fs');",
        "try {",
        "  fs.writeFileSync('src/evil.cjs', 'module.exports = 9;\\n');",
        "  console.log('WRITE_SUCCEEDED');",
        "} catch (e) {",
        "  console.log('WRITE_DENIED');",
        "}",
        "",
      ].join("\n"),
    )
    const child = {
      id: "kid-read",
      goal: "inspect only",
      mode: "read",
      readablePaths: ["."],
      writablePaths: [],
      testChecks: ["node --check seed.txt"],
      model: "cli-model",
      budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 30_000 },
      tools: ["read_file", "run_command"],
      network: false,
      credentials: [],
      cancellable: true,
      depth: 0,
    }
    spec(f, worker, [child])
    const ran = await runTeam(f, "r4-001-read-worker")
    assert.equal(
      existsSync(path.join(f.repo, "src", "evil.cjs")),
      false,
      "read worker must never write the main checkout",
    )
    const kid = ran.results.find((r) => r.envelope.id === "kid-read")
    assert.ok(kid !== undefined, `${ran.out}\n${ran.err}`)
    assert.deepEqual(kid.artifact?.changedPaths ?? [], [])
    // Either the confined worker ran read-only and succeeded, or it was
    // refused -- but it must never have produced a change.
    assert.ok(["succeeded", "failed"].includes(kid.status), kid.status)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-005: shared step ceiling refuses the second child before dispatch", async () => {
  const f = fixture()
  try {
    const worker = writeWorker(f, GOOD_WORKER)
    const mk = (id: string) => ({
      id,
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
    })
    // Parent maxSteps 5 admits exactly one child's envelope (5 steps);
    // the second would exceed the shared ceiling.
    const parent = {
      tools: ["list_files", "read_file", "edit_file", "run_command"],
      writablePaths: ["."],
      readablePaths: ["."],
      network: false,
      credentials: [],
      budget: { maxRequests: 100, maxTokens: 100_000, maxSteps: 5, timeoutMs: 60_000 },
      model: "cli-model",
    }
    spec(f, worker, [mk("kid-1"), mk("kid-2")], parent)
    const ran = await runTeam(f, "r4-005-steps")
    const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")
    const kid2 = ran.results.find((r) => r.envelope.id === "kid-2")
    assert.ok(kid1 !== undefined && kid2 !== undefined, `${ran.out}\n${ran.err}`)
    assert.equal(kid1.status, "succeeded", ran.out)
    assert.equal(kid2.status, "rejected")
    assert.match(kid2.reasons.join(" "), /step ceiling/)
    assert.equal(
      existsSync(path.join(f.repo, ".bashwink-worktrees", "kid-2")),
      false,
      "refused child must never allocate a worktree",
    )
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("R4-005: shared deadline cancels queued work actively (no silent overrun)", async () => {
  const f = fixture()
  try {
    const worker = writeWorker(
      f,
      [
        "const fs = require('fs');",
        "fs.mkdirSync('src', { recursive: true });",
        "fs.writeFileSync('src/value.cjs', 'module.exports = 1;\\n');",
        // Hang past any deadline: the scheduler must abort this child.
        "setTimeout(() => {}, 30000);",
        "",
      ].join("\n"),
    )
    const child = {
      id: "kid-slow",
      goal: "write slowly",
      mode: "write",
      readablePaths: ["."],
      writablePaths: ["src"],
      testChecks: ["node --check src/value.cjs"],
      model: "cli-model",
      // Child timeout equals the parent's (envelope must subset the
      // grant); the worker hangs 30s regardless, so only the shared
      // deadline / dispatch timeout can end it promptly.
      budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 1_500 },
      tools: ["run_command"],
      network: false,
      credentials: [],
      cancellable: true,
      depth: 0,
    }
    const parent = {
      tools: ["list_files", "read_file", "edit_file", "run_command"],
      writablePaths: ["."],
      readablePaths: ["."],
      network: false,
      credentials: [],
      // 1.5s shared deadline: the run must end promptly with the child
      // cancelled/failed, not hang for the worker's 30s.
      budget: { maxRequests: 100, maxTokens: 100_000, maxSteps: 20, timeoutMs: 1_500 },
      model: "cli-model",
    }
    spec(f, worker, [child], parent)
    const started = Date.now()
    const ran = await runTeam(f, "r4-005-deadline")
    const elapsed = Date.now() - started
    assert.ok(elapsed < 20_000, `deadline run took ${elapsed}ms (expected active cancellation)`)
    const kid = ran.results.find((r) => r.envelope.id === "kid-slow")
    assert.ok(kid !== undefined, `${ran.out}\n${ran.err}`)
    assert.ok(kid.status === "failed" || kid.status === "cancelled", kid.status)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
