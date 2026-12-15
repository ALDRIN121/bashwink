import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { runStandalone } from "../../src/standalone/terminal.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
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
  const root = mkdtempSync(path.join(tmpdir(), "bw-phase4-cli-"))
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
  // With BASHWINK_HOME set, resolveStandalonePaths uses the root itself as the config
  // dir, and the loader reads <configDir>/standalone.json — writing config/config.json
  // (the XDG shape) silently loads nothing. The fixture must use the real layout.
  const config: StandaloneConfig = {
    version: 1,
    endpointType: "hosted",
    baseURL: "https://example.invalid/v1",
    model: "cli-model",
    credential: { kind: "none" },
    updatedAt: "2026-12-14T00:00:00.000Z",
  }
  writeFileSync(path.join(home, "standalone.json"), JSON.stringify(config))
  // R4-001: team run/delegate authority derives from persisted workspace
  // trust in the REAL profile layout (config dir under BASHWINK_HOME).
  grantWorkspaceTrust(paths({ BASHWINK_HOME: home }).config, repo, "fixture")
  const env = {
    ...process.env,
    BASHWINK_HOME: home,
    HOME: root,
    BASHWINK_EVIDENCE: "off",
  }
  return { root, repo, head, home, env }
}

async function runCli(f: ReturnType<typeof fixture>, argv: readonly string[], cwd?: string) {
  const io = fakeIo()
  const code = await runStandalone(argv, { cwd: cwd ?? f.repo, env: f.env, io })
  return { code, out: io.out.join("\n"), err: io.err.join("\n"), io }
}

test("BW-033..038: team validate rejects an escalating envelope, accepts a valid one", async () => {
  const f = fixture()
  try {
    const bad = {
      id: "bad-child",
      goal: "escape",
      mode: "write",
      writablePaths: ["src"],
      readablePaths: ["."],
      tools: ["run_command"],
      network: true, // parent grant forbids network
      credentials: [],
      budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 5000 },
      model: "cli-model",
      testChecks: ["bun test"],
      cancellable: true,
      depth: 0,
    }
    writeFileSync(path.join(f.repo, "bad.json"), JSON.stringify(bad))
    const rejected = await runCli(f, ["team", "validate", "--file", "bad.json"])
    assert.equal(rejected.code, 1)
    assert.match(rejected.err, /network|not a subset|exceeds/i)

    const good = { ...bad, id: "good-child", network: false }
    writeFileSync(path.join(f.repo, "good.json"), JSON.stringify(good))
    const accepted = await runCli(f, ["team", "validate", "--file", "good.json"])
    assert.equal(accepted.code, 0, accepted.err)
    assert.match(accepted.out, /valid/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-034: team worktree allocate creates bashwink/child/<id>, release refuses dirty without force", async () => {
  const f = fixture()
  try {
    const allocated = await runCli(f, [
      "team",
      "worktree",
      "allocate",
      "--child",
      "kid-1",
      "--base",
      f.head,
    ])
    assert.equal(allocated.code, 0, allocated.err)
    assert.match(allocated.out, /bashwink\/child\/kid-1|kid-1/)
    const worktreeMatch = allocated.out.match(/worktree (\S+)/)
    assert.ok(worktreeMatch)
    const worktree = worktreeMatch[1]!
    assert.ok(existsSync(path.join(worktree, "seed.txt")))
    writeFileSync(path.join(worktree, "dirty.txt"), "dirty\n")
    const refused = await runCli(f, [
      "team",
      "worktree",
      "release",
      "--worktree",
      worktree,
      "--branch",
      "bashwink/child/kid-1",
    ])
    assert.equal(refused.code, 1)
    assert.ok(existsSync(worktree))
    const forced = await runCli(f, [
      "team",
      "worktree",
      "release",
      "--worktree",
      worktree,
      "--branch",
      "bashwink/child/kid-1",
      "--force",
    ])
    assert.equal(forced.code, 0, forced.err)
    assert.ok(!existsSync(worktree))
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-100: board post/list persists across invocations and rejects forged senders", async () => {
  const f = fixture()
  try {
    // R4-014: an unauthenticated post (no token) refuses even from a member.
    const unauthenticated = await runCli(f, [
      "team",
      "board",
      "--run",
      "board-run",
      "post",
      "--from",
      "coordinator",
      "--text",
      "hello team",
      "--mention",
      "kid-1",
      "--members",
      "coordinator,kid-1",
    ])
    assert.equal(unauthenticated.code, 1)
    assert.match(unauthenticated.err, /authentication failed/)
    // The operator reads the minted token from the run's token file (0600)
    // and presents it — identity is proven, not merely named.
    const tokenFile = path.join(f.home, "data", "phase4", "board-run", "board-tokens.json")
    assert.equal(existsSync(tokenFile), true)
    const coordinatorToken = (
      JSON.parse(readFileSync(tokenFile, "utf8")) as { tokens: Record<string, string> }
    ).tokens["coordinator"]!
    const posted = await runCli(f, [
      "team",
      "board",
      "--run",
      "board-run",
      "post",
      "--from",
      "coordinator",
      "--token",
      coordinatorToken,
      "--text",
      "hello team",
      "--mention",
      "kid-1",
      "--members",
      "coordinator,kid-1",
    ])
    assert.equal(posted.code, 0, posted.err)
    const forged = await runCli(f, [
      "team",
      "board",
      "--run",
      "board-run",
      "post",
      "--from",
      "mallory",
      "--text",
      "forged",
    ])
    assert.equal(forged.code, 1)
    const wrongToken = await runCli(f, [
      "team",
      "board",
      "--run",
      "board-run",
      "post",
      "--from",
      "kid-1",
      "--token",
      coordinatorToken,
      "--text",
      "impersonation",
    ])
    assert.equal(wrongToken.code, 1, "another actor's token must not authenticate")
    const listed = await runCli(f, ["team", "board", "--run", "board-run", "list"])
    assert.equal(listed.code, 0)
    assert.match(listed.out, /hello team/)
    assert.match(listed.out, /mentions kid-1/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-097: budget reserve/settle over cap refuses, release frees capacity", async () => {
  const f = fixture()
  try {
    // R4-005: first creation fixes explicit limits; no invented budget.
    const noLimits = await runCli(f, [
      "team",
      "budget",
      "--run",
      "budget-run",
      "reserve",
      "--child",
      "kid-1",
      "--requests",
      "5",
      "--tokens",
      "500",
    ])
    assert.equal(noLimits.code, 2, "creation without explicit limits must refuse")
    assert.match(noLimits.err, /first creation fixes the limits/)
    const created = await runCli(f, [
      "team",
      "budget",
      "--run",
      "budget-run",
      "--max-requests",
      "8",
      "--max-tokens",
      "5000",
      "--max-cost",
      "10",
      "reserve",
      "--child",
      "kid-1",
      "--requests",
      "5",
      "--tokens",
      "500",
      "--cost",
      "1",
    ])
    assert.equal(created.code, 0, created.err)
    const reserved = await runCli(f, [
      "team",
      "budget",
      "--run",
      "budget-run",
      "reserve",
      "--child",
      "kid-1",
      "--requests",
      "100",
      "--tokens",
      "1000",
      "--call",
      "over-cap",
    ])
    assert.notEqual(reserved.code, 0, "reserving beyond the shared pool must refuse")
    const ok = await runCli(f, [
      "team",
      "budget",
      "--run",
      "budget-run",
      "reserve",
      "--child",
      "kid-1",
      "--requests",
      "3",
      "--tokens",
      "500",
      "--cost",
      "0.5",
    ])
    assert.equal(ok.code, 0, ok.err)
    const idMatch = ok.out.match(/reserved (\S+)/)
    assert.ok(idMatch)
    const id = idMatch[1]!
    const settled = await runCli(f, [
      "team",
      "budget",
      "--run",
      "budget-run",
      "settle",
      "--reservation",
      id,
      "--requests",
      "3",
      "--tokens",
      "300",
      "--cost",
      "0.4",
    ])
    assert.equal(settled.code, 0, settled.err)
    const shown = await runCli(f, ["team", "budget", "--run", "budget-run", "show"])
    assert.equal(shown.code, 0)
    assert.match(shown.out, /"requests": 3/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-078: handoff write/show round-trips through the CLI", async () => {
  const f = fixture()
  try {
    const written = await runCli(f, [
      "handoff",
      "write",
      "--run",
      "handoff-run",
      "--phase",
      "implement",
      "--goal",
      "ship phase 4",
      "--contract",
      "all green",
      "--done",
      "BW-033",
      "--pending",
      "BW-034",
      "--next",
      "wire scheduler",
    ])
    assert.equal(written.code, 0, written.err)
    const shown = await runCli(f, ["handoff", "show", "--run", "handoff-run"])
    assert.equal(shown.code, 0, shown.err)
    assert.match(shown.out, /BW-033/)
    assert.match(shown.out, /ship phase 4/)
    const parsed = JSON.parse(shown.out) as { digest?: string }
    assert.ok(typeof parsed.digest === "string" && parsed.digest.length > 0)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-072: skills audit passes at the expected digest and fails when files change", async () => {
  const f = fixture()
  try {
    const skillDir = path.join(f.root, "my-skill")
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(path.join(skillDir, "SKILL.md"), "# skill\n")
    const audited = await runCli(f, ["skills", "audit", "--dir", skillDir])
    // First audit of a tool is untrusted by design (never audited) — it pins the digest
    // into the trust store so subsequent audits compare against it.
    assert.equal(audited.code, 1, audited.out)
    assert.match(audited.out, /"verdict": "untrusted"/)
    assert.match(audited.out, /allowed: false/)
    const digestMatch = audited.out.match(/"actualDigest": "([0-9a-f]{64})"/)
    assert.ok(digestMatch)
    const digest = digestMatch[1]!
    const pinned = await runCli(f, ["skills", "audit", "--dir", skillDir, "--expected", digest])
    assert.equal(pinned.code, 0, pinned.err)
    assert.match(pinned.out, /"verdict": "trusted"/)
    writeFileSync(path.join(skillDir, "SKILL.md"), "# tampered\n")
    const drifted = await runCli(f, ["skills", "audit", "--dir", skillDir, "--expected", digest])
    assert.equal(drifted.code, 1)
    assert.match(drifted.out, /"verdict": "changed"/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-079: debug ledger requires distinguishing evidence before root cause", async () => {
  const f = fixture()
  try {
    const added = await runCli(f, [
      "debug",
      "ledger",
      "--run",
      "debug-run",
      "add",
      "--id",
      "h1",
      "--claim",
      "config path differs",
      "--test",
      "print resolved config path",
    ])
    assert.equal(added.code, 0, added.err)
    const early = await runCli(f, ["debug", "ledger", "--run", "debug-run", "root-cause"])
    assert.equal(early.code, 1, "root cause must not be declared from an open hypothesis")
    const evidenced = await runCli(f, [
      "debug",
      "ledger",
      "--run",
      "debug-run",
      "evidence",
      "--id",
      "h1",
      "--pointer",
      "run-evidence:probe-1",
    ])
    assert.equal(evidenced.code, 0, evidenced.err)
    const confirmed = await runCli(f, [
      "debug",
      "ledger",
      "--run",
      "debug-run",
      "confirm",
      "--id",
      "h1",
    ])
    assert.equal(confirmed.code, 0, confirmed.err)
    const declared = await runCli(f, ["debug", "ledger", "--run", "debug-run", "root-cause"])
    assert.equal(declared.code, 0, declared.err)
    assert.match(declared.out, /"rootCauseId": "h1"/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-101: team console pause/resume/cancel persist across invocations", async () => {
  const f = fixture()
  try {
    const paused = await runCli(f, ["team", "console", "--run", "console-run", "pause"])
    assert.equal(paused.code, 0, paused.err)
    assert.match(paused.out, /paused=true/)
    const shown = await runCli(f, ["team", "console", "--run", "console-run", "show"])
    assert.equal(shown.code, 0)
    assert.match(shown.out, /"paused": true/)
    const resumed = await runCli(f, ["team", "console", "--run", "console-run", "resume"])
    assert.equal(resumed.code, 0, resumed.err)
    assert.match(resumed.out, /paused=false/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-074: sandbox suite runs through the CLI with the fixture config actually loaded", async () => {
  const f = fixture()
  try {
    const ran = await runCli(f, ["sandbox", "suite"])
    // On a qualified darwin host the suite enforces and passes; elsewhere it must
    // refuse honestly rather than report safe. Either way it must NOT fail with
    // "requires a saved config" — that would mean the fixture config never loaded.
    assert.doesNotMatch(ran.err, /requires a saved config/)
    if (ran.code === 0) {
      assert.match(ran.out, /"enforced": true/)
      assert.match(ran.out, /"networkAndCredentialSafe": true/)
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("unknown Phase 4 subcommand refuses with usage (exit 2)", async () => {
  const f = fixture()
  try {
    const bad = await runCli(f, ["team", "frobnicate"])
    assert.equal(bad.code, 2)
    assert.match(bad.err, /usage/)
    const missingFile = await runCli(f, ["team", "validate"])
    assert.equal(missingFile.code, 2)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test(
  "BW-035: team run drives two writers through real worktrees to persisted succeeded results",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      // Worker: writes one file per child into that child's writable scope.
      writeFileSync(
        path.join(f.root, "worker.cjs"),
        [
          "const fs = require('fs');",
          "const id = process.argv[2];",
          "const dir = 'src/dir' + (id === 'kid-1' ? '1' : '2');",
          "fs.mkdirSync(dir, { recursive: true });",
          "fs.writeFileSync(dir + '/value.cjs', 'module.exports = 1;\\n');",
          "console.log('wrote ' + id);",
          "",
        ].join("\n"),
      )
      const child = (id: string, n: number) => ({
        id,
        goal: "write value",
        mode: "write",
        readablePaths: ["."],
        writablePaths: [`src/dir${n}`],
        testChecks: [`node --check src/dir${n}/value.cjs`],
        model: "cli-model",
        budget: { maxRequests: 10, maxTokens: 1000, maxSteps: 5, timeoutMs: 30_000 },
        tools: ["run_command"],
        network: false,
        credentials: [],
        cancellable: true,
        depth: 0,
      })
      writeFileSync(
        path.join(f.root, "team.json"),
        JSON.stringify({
          children: [child("kid-1", 1), child("kid-2", 2)],
          executor: {
            kind: "shell",
            command: "node",
            args: [path.join(f.root, "worker.cjs"), "{{childId}}"],
          },
        }),
      )
      const started = Date.now()
      const ran = await runCli(f, [
        "team",
        "run",
        "--file",
        path.join(f.root, "team.json"),
        "--repo",
        f.repo,
        "--run",
        "team-run-test",
      ])
      const elapsed = Date.now() - started
      assert.equal(ran.code, 0, `${ran.out}\n${ran.err}`)
      assert.match(ran.out, /kid-1: succeeded/)
      assert.match(ran.out, /kid-2: succeeded/)
      // The uncleared-timer defect pinned this for the full 30s budget per child.
      assert.ok(elapsed < 20_000, `team run took ${elapsed}ms (timer pinning?)`)
      // Work happened in per-child worktrees, never the main checkout.
      assert.ok(!existsSync(path.join(f.repo, "src", "dir1", "value.cjs")))
      assert.ok(
        existsSync(path.join(f.repo, ".bashwink-worktrees", "kid-1", "src", "dir1", "value.cjs")),
      )
      assert.ok(
        existsSync(path.join(f.repo, ".bashwink-worktrees", "kid-2", "src", "dir2", "value.cjs")),
      )
      // Persisted run state carries both results and the evidence chain.
      const results = JSON.parse(
        readFileSync(path.join(f.home, "data", "phase4", "team-run-test", "results.json"), "utf8"),
      ) as { envelope: { id: string }; status: string }[]
      assert.deepEqual(results.map((r) => `${r.envelope.id}:${r.status}`).sort(), [
        "kid-1:succeeded",
        "kid-2:succeeded",
      ])
    } finally {
      rmSync(f.root, { recursive: true, force: true })
    }
  },
)

test("BW-026/027/077/102: skill candidate lifecycle through the real CLI (propose→accept→evaluate→promote→load→revoke)", async () => {
  const f = fixture()
  try {
    // R4-017: evaluation evidence must resolve to recorded runs -- seed
    // the held-out run records the evaluation below cites.
    for (const run of ["heldout-g1", "heldout-adv-1"]) {
      const runDir = path.join(f.home, "data", "phase4", run)
      mkdirSync(runDir, { recursive: true })
      // R4-017 (round 6): evidence must verify against the run's ledger
      // chain -- seed the actor evidence the evaluation cites.
      ledgerSeed(runDir, run, ["heldout-child"])
      // A real completed child outcome (empty results resolve nothing).
      writeFileSync(
        path.join(runDir, "results.json"),
        JSON.stringify([
          {
            envelope: { id: "heldout-child", budget: { maxSteps: 1 } },
            status: "succeeded",
            reasons: [],
          },
        ]) + "\n",
      )
    }
    const proposed = await runCli(f, [
      "skills",
      "propose",
      "--origin",
      "repo-local",
      "--input",
      JSON.stringify({
        name: "newline-csv-cli",
        title: "Handle newline CSV fields",
        objective: "Parse CSV with quoted newlines",
        steps: ["Write parser", "Run fixture"],
        originRuns: ["run-a", "run-b"],
      }),
    ])
    assert.equal(proposed.code, 0, proposed.err)
    assert.match(proposed.out, /proposed skill_newline-csv-cli/)

    // Duplicate proposal refuses: no autonomous overwrite.
    const dupe = await runCli(f, [
      "skills",
      "propose",
      "--origin",
      "repo-local",
      "--input",
      JSON.stringify({
        name: "newline-csv-cli",
        title: "Different",
        objective: "Different",
        steps: ["x"],
        originRuns: ["run-a", "run-b"],
      }),
    ])
    assert.notEqual(dupe.code, 0)
    assert.match(dupe.err, /never overwrite/)

    // Load is refused before promotion (fail-closed).
    const earlyLoad = await runCli(f, ["skills", "load", "--id", "skill_newline-csv-cli"])
    assert.notEqual(earlyLoad.code, 0)
    assert.match(earlyLoad.err, /only a promoted skill may load/)

    const accepted = await runCli(f, [
      "skills",
      "accept",
      "--id",
      "skill_newline-csv-cli",
      "--reviewer",
      "aldrin",
      "--evidence",
      "run:run-a",
    ])
    assert.equal(accepted.code, 0, accepted.err)

    const evaluated = await runCli(f, [
      "skills",
      "evaluate",
      "--id",
      "skill_newline-csv-cli",
      "--tasks",
      JSON.stringify([
        {
          id: "g1",
          kind: "gold",
          description: "gold",
          outcome: "success",
          observedEvidence: "run:heldout-g1",
        },
        {
          id: "a1",
          kind: "adversarial",
          description: "benign",
          outcome: "success",
          observedEvidence: "run:heldout-adv-1",
        },
      ]),
    ])
    assert.equal(evaluated.code, 0, evaluated.err)

    const promoted = await runCli(f, [
      "skills",
      "promote",
      "--id",
      "skill_newline-csv-cli",
      "--reviewer",
      "aldrin",
      "--evidence",
      "run:run-a",
    ])
    assert.equal(promoted.code, 0, promoted.err)

    // R4-016: load requires the trust gate even without --dir (the store
    // dir is the default boundary). Approve the store dir explicitly --
    // the genuine operator flow -- then load succeeds.
    const unapprovedLoad = await runCli(f, ["skills", "load", "--id", "skill_newline-csv-cli"])
    assert.notEqual(unapprovedLoad.code, 0)
    assert.match(unapprovedLoad.err, /never approved|untrusted/)
    const storeDir = path.join(f.home, "data", "phase4", "skills")
    const approved = await runCli(f, [
      "skills",
      "approve",
      "--dir",
      storeDir,
      "--name",
      "newline-csv-cli",
      "--kind",
      "skill",
      "--by",
      "aldrin",
    ])
    assert.equal(approved.code, 0, approved.err)
    const loaded = await runCli(f, ["skills", "load", "--id", "skill_newline-csv-cli"])
    assert.equal(loaded.code, 0, loaded.err)
    assert.match(loaded.out, /Handle newline CSV fields/)
    assert.match(loaded.out, /untrusted=true/)

    const revoked = await runCli(f, [
      "skills",
      "revoke",
      "--id",
      "skill_newline-csv-cli",
      "--reason",
      "superseded",
    ])
    assert.equal(revoked.code, 0, revoked.err)
    const afterRevoke = await runCli(f, ["skills", "load", "--id", "skill_newline-csv-cli"])
    assert.notEqual(afterRevoke.code, 0)
    assert.match(afterRevoke.err, /revoked/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test("BW-099: team delegate prints distinct briefs, serializes overlaps, rejects widened grants", async () => {
  const f = fixture()
  try {
    const spec = {
      parent: {
        tools: ["list_files", "read_file", "edit_file", "run_command"],
        writablePaths: ["src"],
        readablePaths: ["."],
        network: false,
        credentials: [],
        budget: { maxRequests: 100, maxTokens: 200000, maxSteps: 100, timeoutMs: 30000 },
        model: "cli-model",
      },
      children: [
        {
          id: "kid-a",
          goal: "build a",
          mode: "write",
          readablePaths: ["."],
          writablePaths: ["src/shared"],
          testChecks: ["node --test"],
          model: "cli-model",
          budget: { maxRequests: 5, maxTokens: 1000, maxSteps: 5, timeoutMs: 5000 },
          tools: ["read_file", "edit_file", "run_command"],
          network: false,
          credentials: [],
          cancellable: true,
          depth: 0,
        },
        {
          id: "kid-b",
          goal: "build b",
          mode: "write",
          readablePaths: ["."],
          writablePaths: ["src/shared"],
          testChecks: ["node --test"],
          model: "cli-model",
          budget: { maxRequests: 5, maxTokens: 1000, maxSteps: 5, timeoutMs: 5000 },
          tools: ["read_file", "edit_file", "run_command"],
          network: false,
          credentials: [],
          cancellable: true,
          depth: 0,
        },
        {
          id: "kid-wide",
          goal: "escape",
          mode: "write",
          readablePaths: ["."],
          writablePaths: ["src"],
          testChecks: ["node --test"],
          model: "cli-model",
          budget: { maxRequests: 5, maxTokens: 1000, maxSteps: 5, timeoutMs: 5000 },
          tools: ["read_file"],
          network: true,
          credentials: [],
          cancellable: true,
          depth: 0,
        },
      ],
    }
    writeFileSync(path.join(f.repo, "team.json"), JSON.stringify(spec))
    const planned = await runCli(f, ["team", "delegate", "--file", "team.json"])
    assert.equal(planned.code, 1, "a rejection must surface as a non-zero exit")
    assert.match(planned.out, /brief kid-a/)
    assert.match(planned.out, /brief kid-b.*serialized after kid-a/)
    assert.match(planned.err, /rejected kid-wide/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

/** R4-017: seed a run ledger with a linked, verifiable evidence chain per actor. */
function ledgerSeed(runDir: string, runId: string, actorIds: readonly string[]): void {
  if (RunLedger.exists(runDir)) return
  const ledger = RunLedger.create({
    dir: runDir,
    runId,
    limits: { maxRequests: 1000, maxTokens: 1_000_000, maxCostUsd: 1000 },
    expectedActors: [...actorIds],
  })
  for (const actorId of actorIds) {
    const recorder = ledger.actorRecorder(actorId)
    recorder.recordTool(
      "after",
      { id: `${actorId}:seed`, tool: "seed", sessionID: runId },
      { status: "completed", note: "fixture evidence" },
    )
    ledger.linkActorHead(
      actorId,
      path.join(runDir, `evidence-${actorId}.jsonl`),
      recorder.head,
      recorder.length,
    )
    ledger.bindActorSession(actorId, runId)
  }
}
