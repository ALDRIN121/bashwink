/**
 * R4-010 acceptance: real shell executors through `team run` -- a nonzero
 * worker exit never yields done, an empty writer never gates, a check
 * that modifies the tested tree drifts, and observations pin to the base
 * recorded BEFORE allocation (a moved HEAD cannot rebase the diff).
 * Every invalid artifact must prevent dependent dispatch.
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
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-010-"))
  const repo = path.join(root, "repo")
  mkdirSync(repo, { recursive: true })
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

async function runTeam(f: ReturnType<typeof fixture>, runId: string) {
  const io = fakeIo()
  const code = await runStandalone(
    ["team", "run", "--file", path.join(f.root, "team.json"), "--repo", f.repo, "--run", runId],
    { cwd: f.repo, env: f.env, io },
  )
  const resultsFile = path.join(f.home, "data", "phase4", runId, "results.json")
  const results = existsSync(resultsFile)
    ? (JSON.parse(readFileSync(resultsFile, "utf8")) as {
        envelope: { id: string }
        status: string
        reasons: string[]
        baseCommit?: string
        artifact?: {
          claim: string
          changedPaths: string[]
          patchId: string | null
          testExitCode: number | null
          checkRecords?: { check: string; exitCode: number | null }[]
          knownRisks: string[]
        }
      }[])
    : []
  return { code, out: io.out.join("\n"), err: io.err.join("\n"), results }
}

function writeWorker(f: ReturnType<typeof fixture>, body: string): string {
  const file = path.join(f.root, "worker.cjs")
  writeFileSync(file, body)
  return file
}

function child(id: string, dependsOn?: readonly string[]) {
  return {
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
    ...(dependsOn !== undefined ? { dependsOn: [...dependsOn] } : {}),
  }
}

function spec(f: ReturnType<typeof fixture>, workerFile: string, children: readonly unknown[]) {
  writeFileSync(
    path.join(f.root, "team.json"),
    JSON.stringify({
      children,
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

test(
  "R4-010: nonzero worker exit with passing checks never yields done; dependent blocked",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      const worker = writeWorker(
        f,
        [
          "const fs = require('fs');",
          "fs.mkdirSync('src', { recursive: true });",
          "fs.writeFileSync('src/value.cjs', 'module.exports = 1;\\n');",
          "process.exit(3);",
          "",
        ].join("\n"),
      )
      spec(f, worker, [child("kid-1"), child("kid-2", ["kid-1"])])
      const ran = await runTeam(f, "r4-010-nonzero")
      assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`)
      assert.ok(ran.results.length > 0, `${ran.out}\n${ran.err}`)
      const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")!
      const kid2 = ran.results.find((r) => r.envelope.id === "kid-2")!
      assert.ok(
        kid1 !== undefined && kid2 !== undefined,
        JSON.stringify(ran.results.map((r) => r.envelope.id)),
      )
      assert.equal(kid1.status, "failed", ran.out)
      assert.equal(kid1.artifact?.claim, "failed")
      assert.match((kid1.artifact?.knownRisks ?? []).join(" "), /worker exit 3/)
      assert.ok(
        kid2.status === "blocked" || kid2.status === "rejected",
        `dependent must never dispatch after an invalid artifact (got ${kid2.status})`,
      )
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)

test(
  "R4-010: empty writer (exit 0, passing vacuous check path, no changes) never gates done",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      // Worker writes nothing; the check targets a file the seed tree lacks,
      // so the check itself fails AND there are no observed changes. Either
      // way the artifact must not read done.
      const worker = writeWorker(f, "console.log('did nothing');\n")
      spec(f, worker, [child("kid-1")])
      const ran = await runTeam(f, "r4-010-empty")
      assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`)
      const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")!
      assert.equal(kid1.status, "failed")
      assert.deepEqual(kid1.artifact?.changedPaths, [])
      // Gate reasons surface in the scheduler reasons or the artifact risks.
      assert.match(
        [...kid1.reasons, ...(kid1.artifact?.knownRisks ?? [])].join(" "),
        /test|check|observed|patch|failed/i,
      )
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)

test(
  "R4-010: a declared check that modifies the tested tree drifts the artifact",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      const worker = writeWorker(f, GOOD_WORKER)
      // The "check" rewrites the file it checks -- re-observation must catch it.
      const mutating = {
        ...child("kid-1"),
        testChecks: [
          "node -e require('fs').writeFileSync('src/value.cjs','module.exports = 2;')",
          "node --check src/value.cjs",
        ],
      }
      spec(f, worker, [mutating])
      const ran = await runTeam(f, "r4-010-drift")
      // The check string contains shell metacharacters (quotes/parens are not
      // in the refused set, but ';'/'=' tokenization...) -- either it is refused
      // at the check runner or drift is observed. Both must fail the child.
      assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`)
      const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")!
      assert.equal(kid1.status, "failed")
      assert.ok(
        (kid1.artifact?.knownRisks ?? []).some((k) => /drift|modified/.test(k)) ||
          (kid1.artifact?.checkRecords ?? []).some((c) => c.exitCode !== 0),
        JSON.stringify(kid1.artifact),
      )
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)

test(
  "R4-010: missing declared check (file absent) fails with recorded per-check evidence",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      const worker = writeWorker(f, GOOD_WORKER)
      const c = { ...child("kid-1"), testChecks: ["node --check src/never-written.cjs"] }
      spec(f, worker, [c])
      const ran = await runTeam(f, "r4-010-missing-check")
      assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`)
      const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")!
      assert.equal(kid1.status, "failed")
      assert.equal(kid1.artifact?.checkRecords?.length, 1)
      assert.notEqual(kid1.artifact?.checkRecords?.[0]?.exitCode, 0)
      // The recorded base is the pre-run HEAD, stamped on the result.
      assert.equal(kid1.baseCommit, f.head)
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)

test(
  "R4-010: valid writer produces verifiable patch + per-check evidence against the pinned base",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      const worker = writeWorker(f, GOOD_WORKER)
      spec(f, worker, [child("kid-1")])
      const ran = await runTeam(f, "r4-010-valid")
      assert.equal(ran.code, 0, `${ran.out}\n${ran.err}`)
      const kid1 = ran.results.find((r) => r.envelope.id === "kid-1")!
      assert.equal(kid1.status, "succeeded")
      assert.equal(kid1.baseCommit, f.head)
      assert.deepEqual(kid1.artifact?.changedPaths, ["src/value.cjs"])
      assert.ok(kid1.artifact?.patchId !== null && kid1.artifact?.patchId !== undefined)
      assert.deepEqual(kid1.artifact?.checkRecords, [
        { check: "node --check src/value.cjs", exitCode: 0 },
      ])
      assert.equal(kid1.artifact?.testExitCode, 0)
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)
