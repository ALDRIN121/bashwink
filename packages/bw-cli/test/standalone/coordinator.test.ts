import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  MessageBoard,
  allocateWorktree,
  integrateChildren,
  patchDigest,
  releaseWorktree,
  scheduleChildren,
  validateChildArtifact,
  validateChildEnvelope,
  writeScopesOverlap,
  type ChildArtifact,
  type ChildEnvelope,
  type ParentGrant,
} from "../../src/standalone/coordinator.ts"

const parent: ParentGrant = {
  tools: ["list_files", "read_file", "edit_file", "run_command"],
  writablePaths: ["src", "docs"],
  readablePaths: ["."],
  network: false,
  credentials: [],
  budget: { maxRequests: 100, maxTokens: 200_000, maxSteps: 100, maxCostUsd: 5, timeoutMs: 30_000 },
  model: "test-model",
}

function envelope(overrides: Partial<ChildEnvelope> = {}): ChildEnvelope {
  return {
    id: "child-a",
    goal: "make the change",
    mode: "write",
    readablePaths: ["."],
    writablePaths: ["src"],
    testChecks: ["node --test"],
    model: "test-model",
    budget: { maxRequests: 20, maxTokens: 50_000, maxSteps: 50, maxCostUsd: 1, timeoutMs: 10_000 },
    tools: ["read_file", "edit_file", "run_command"],
    network: false,
    credentials: [],
    cancellable: true,
    depth: 0,
    ...overrides,
  }
}

function artifact(overrides: Partial<ChildArtifact> = {}): ChildArtifact {
  return {
    childId: "child-a",
    changedPaths: ["src/value.cjs"],
    patchId: patchDigest("patch"),
    commitId: null,
    testExitCode: 0,
    checkRecords: [{ check: "node --test", exitCode: 0 }],
    knownRisks: [],
    claim: "done",
    requestsUsed: 3,
    tokensUsed: 1_000,
    stepsUsed: 4,
    costUsd: 0,
    ...overrides,
  }
}

function releaseAll(
  root: string,
  results: readonly { worktree?: string; branch?: string }[],
): void {
  for (const r of results) {
    if (r.worktree !== undefined) {
      releaseWorktree({
        repoDir: root,
        worktree: r.worktree,
        force: true,
        ...(r.branch !== undefined ? { branch: r.branch } : {}),
      })
    }
  }
}

function makeRepo(): string {
  const root = mkdtempSync(path.join(tmpdir(), "bw-coordinator-"))
  const gitRun = (args: string[], cwd = root) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" })
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
    return r.stdout
  }
  gitRun(["init", "-q"])
  gitRun(["config", "user.email", "test@example.invalid"])
  gitRun(["config", "user.name", "Test"])
  mkdirSync(path.join(root, "src"), { recursive: true })
  writeFileSync(path.join(root, "src", "value.cjs"), "module.exports = 0\n")
  writeFileSync(path.join(root, "src", "other.cjs"), "module.exports = 0\n")
  gitRun(["add", "-A"])
  gitRun(["commit", "-qm", "base"])
  return root
}

test("BW-033/073: envelope widening the parent grant is rejected before spawn", () => {
  assert.deepEqual(validateChildEnvelope(envelope(), parent), [])
  assert.match(
    validateChildEnvelope(envelope({ writablePaths: ["../outside"] }), parent).join(" "),
    /escapes/,
  )
  assert.match(
    validateChildEnvelope(envelope({ writablePaths: ["secrets"] }), parent).join(" "),
    /outside the parent grant/,
  )
  assert.match(
    validateChildEnvelope(envelope({ tools: ["run_command", "deploy"] }), parent).join(" "),
    /not in the parent grant/,
  )
  assert.match(validateChildEnvelope(envelope({ network: true }), parent).join(" "), /network/)
  assert.match(
    validateChildEnvelope(envelope({ credentials: ["AWS_KEY"] }), parent).join(" "),
    /credential/,
  )
  assert.match(
    validateChildEnvelope(
      envelope({ budget: { ...envelope().budget, maxRequests: 101 } }),
      parent,
    ).join(" "),
    /exceeds the parent/,
  )
  assert.match(
    validateChildEnvelope(
      envelope({ budget: { ...envelope().budget, maxSteps: 500 } }),
      parent,
    ).join(" "),
    /exceeds/,
  )
  assert.match(
    validateChildEnvelope(envelope({ depth: 1 }), parent).join(" "),
    /recursive delegation/,
  )
  assert.match(
    validateChildEnvelope(envelope({ mode: "read", writablePaths: ["src"] }), parent).join(" "),
    /read-only/,
  )
  assert.match(validateChildEnvelope(envelope({ testChecks: [] }), parent).join(" "), /test check/)
  assert.match(validateChildEnvelope(envelope({ goal: " " }), parent).join(" "), /goal/)
})

test("BW-036: a false 'done' claim fails the artifact gate", () => {
  assert.deepEqual(validateChildArtifact(envelope(), artifact()), [])
  assert.match(
    validateChildArtifact(envelope(), artifact({ testExitCode: 1 })).join(" "),
    /failing tests/,
  )
  assert.match(
    validateChildArtifact(envelope(), artifact({ testExitCode: null })).join(" "),
    /requires a recorded test exit code/,
  )
  assert.match(
    validateChildArtifact(envelope(), artifact({ changedPaths: ["docs/not-mine.cjs"] })).join(" "),
    /outside the child's writable scope|writable scope/,
  )
  assert.match(
    validateChildArtifact(envelope(), artifact({ requestsUsed: 999 })).join(" "),
    /exceeded its request budget/,
  )
  assert.match(
    validateChildArtifact(
      envelope({ mode: "read", writablePaths: [] }),
      artifact({ changedPaths: ["src/x.cjs"] }),
    ).join(" "),
    /read-only child reported a change/,
  )
  // R4-010: aggregate exit alone never suffices -- every declared check
  // needs its own recorded exit code.
  assert.match(
    validateChildArtifact(envelope(), artifact({ checkRecords: [] })).join(" "),
    /per-check exit records/,
  )
  assert.match(
    validateChildArtifact(
      envelope(),
      artifact({ checkRecords: [{ check: "node --test", exitCode: 1 }] }),
    ).join(" "),
    /recorded exit 1/,
  )
  assert.match(
    validateChildArtifact(
      envelope(),
      artifact({ checkRecords: [{ check: "other", exitCode: 0 }] }),
    ).join(" "),
    /has no recorded exit code/,
  )
})

test("BW-034/035/038: two independent writers get distinct worktrees and both succeed", async () => {
  const root = makeRepo()
  try {
    const a = envelope({ id: "writer-a", writablePaths: ["src"] })
    const b = envelope({ id: "writer-b", writablePaths: ["docs"] })
    const results = await scheduleChildren([a, b], parent, {
      repoDir: root,
      executor: async ({ envelope: env, worktree }) => {
        assert.ok(worktree)
        const target = env.id === "writer-a" ? "src/value.cjs" : "docs/note.md"
        mkdirSync(path.dirname(path.join(worktree, target)), { recursive: true })
        writeFileSync(path.join(worktree, target), "changed\n")
        return artifact({ childId: env.id, changedPaths: [target] })
      },
    })
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded"],
    )
    assert.notEqual(results[0]!.worktree, results[1]!.worktree)
    assert.notEqual(results[0]!.branch, results[1]!.branch)
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-035/099: overlapping write scopes serialize below the writer cap", async () => {
  const root = makeRepo()
  try {
    const a = envelope({ id: "overlap-a", writablePaths: ["src"] })
    const b = envelope({ id: "overlap-b", writablePaths: ["src/sub"] })
    assert.equal(writeScopesOverlap(a, b), true)
    let active = 0
    let maxActive = 0
    const results = await scheduleChildren([a, b], parent, {
      repoDir: root,
      executor: async ({ envelope: env }) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 60))
        active -= 1
        return artifact({
          childId: env.id,
          changedPaths: [env.id === "overlap-a" ? "src/value.cjs" : "src/sub/value.cjs"],
        })
      },
    })
    assert.equal(maxActive, 1)
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded"],
    )
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-035: at most two writers run at once", async () => {
  const root = makeRepo()
  try {
    const kids = [0, 1, 2, 3].map((i) =>
      envelope({ id: `parallel-${i}`, writablePaths: [`src/dir${i}`] }),
    )
    let active = 0
    let maxActive = 0
    const results = await scheduleChildren(kids, parent, {
      repoDir: root,
      executor: async ({ envelope: env }) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 50))
        active -= 1
        return artifact({
          childId: env.id,
          changedPaths: [`src/dir${env.id.split("-")[1]}/value.cjs`],
        })
      },
    })
    assert.ok(maxActive <= 2, `maxActive=${maxActive}`)
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded", "succeeded", "succeeded"],
    )
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-035: a failed dependency blocks dependents; cycles and unknown deps block", async () => {
  const root = makeRepo()
  try {
    const failing = envelope({ id: "failing", writablePaths: ["src"] })
    const dependent = envelope({ id: "dependent", writablePaths: ["docs"], dependsOn: ["failing"] })
    const orphan = envelope({ id: "orphan", writablePaths: ["docs"], dependsOn: ["ghost"] })
    const results = await scheduleChildren([failing, dependent, orphan], parent, {
      repoDir: root,
      executor: async () => artifact({ childId: "failing", claim: "failed", testExitCode: 1 }),
    })
    const byId = new Map(results.map((r) => [r.envelope.id, r]))
    assert.equal(byId.get("failing")?.status, "failed")
    assert.equal(byId.get("dependent")?.status, "blocked")
    assert.equal(byId.get("orphan")?.status, "blocked")
    assert.match(byId.get("orphan")?.reasons.join(" ") ?? "", /unknown dependency/)
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-035/038: child timeout and executor failure surface as failed, dependents blocked", async () => {
  const root = makeRepo()
  try {
    const slow = envelope({
      id: "slow",
      writablePaths: ["src"],
      budget: { ...envelope().budget, timeoutMs: 80 },
    })
    const after = envelope({ id: "after-slow", writablePaths: ["docs"], dependsOn: ["slow"] })
    const results = await scheduleChildren([slow, after], parent, {
      repoDir: root,
      executor: async () => {
        await new Promise((resolve) => setTimeout(resolve, 500))
        return artifact({ childId: "slow" })
      },
    })
    const byId = new Map(results.map((r) => [r.envelope.id, r]))
    assert.equal(byId.get("slow")?.status, "failed")
    assert.match(byId.get("slow")?.reasons.join(" ") ?? "", /timeout/)
    assert.equal(byId.get("after-slow")?.status, "blocked")
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-037: conflicting child branches are reported, never force-merged", async () => {
  const root = makeRepo()
  try {
    const writer = (id: string, content: string) => ({
      envelope: envelope({ id, writablePaths: ["src"] }),
      content,
    })
    const kids = [
      writer("conflict-a", "module.exports = 1\n"),
      writer("conflict-b", "module.exports = 2\n"),
    ]
    // Serialize the two writers (overlapping scope) but both edit the same line differently.
    const serialized = kids.map((k) => k.envelope)
    const results = await scheduleChildren(serialized, parent, {
      repoDir: root,
      executor: async ({ envelope: env, worktree }) => {
        assert.ok(worktree)
        const content = env.id === "conflict-a" ? "module.exports = 1\n" : "module.exports = 2\n"
        writeFileSync(path.join(worktree, "src", "value.cjs"), content)
        const gitRun = (args: string[]) =>
          spawnSync("git", args, { cwd: worktree, encoding: "utf8" })
        gitRun(["add", "-A"])
        const committed = gitRun(["commit", "-qm", env.id])
        assert.equal(committed.status, 0, committed.stderr)
        return artifact({ childId: env.id, changedPaths: ["src/value.cjs"] })
      },
    })
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded"],
    )
    const base = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).stdout.trim()
    const integration = integrateChildren({ repoDir: root, baseCommit: base, children: results })
    // Exactly one of the two conflicting branches merges cleanly; the other is a reported conflict.
    assert.equal(integration.merged.length + integration.conflicts.length, 2)
    assert.equal(integration.conflicts.length, 1)
    // The integrated tree still has the first branch's content — no silent overwrite.
    const { readFileSync } = await import("node:fs")
    // Normalize line endings: Git for Windows may check the file out as CRLF.
    assert.equal(
      readFileSync(path.join(integration.worktree, "src", "value.cjs"), "utf8").replace(
        /\r\n/g,
        "\n",
      ),
      "module.exports = 1\n",
    )
    releaseWorktree({
      repoDir: root,
      worktree: integration.worktree,
      branch: "bashwink/integration",
      force: true,
    })
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-034: duplicate worktree allocation for one child refuses", () => {
  const root = makeRepo()
  try {
    const first = allocateWorktree({ repoDir: root, childId: "dup-child" })
    assert.throws(() => allocateWorktree({ repoDir: root, childId: "dup-child" }), /already exists/)
    releaseWorktree({ repoDir: root, worktree: first.worktree, branch: first.branch, force: true })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-100: board rejects forged senders, dedupes posts, targets wakeups", async () => {
  const board = new MessageBoard("run-1", new Set(["coord", "child-a", "child-b"]))
  const first = board.post({ id: "p1", sender: "child-a", text: "question?", mentions: ["coord"] })
  const duplicate = board.post({
    id: "p1",
    sender: "child-a",
    text: "question?",
    mentions: ["coord"],
  })
  assert.equal(duplicate.seq, first.seq)
  assert.equal(board.all().length, 1)
  assert.throws(() => board.post({ id: "p2", sender: "mallory", text: "hi" }), /forged authority/)
  assert.throws(() => board.post({ id: "p3", sender: "coord", text: "x".repeat(9000) }), /bound/)
  assert.throws(
    () => board.post({ id: "p4", sender: "coord", text: "hi", mentions: ["mallory"] }),
    /non-member/,
  )
  board.post({ id: "p5", sender: "coord", text: "answer", mentions: ["child-a"] })
  assert.deepEqual(
    board.wakeupsFor("child-a").map((p) => p.id),
    ["p5"],
  )
  assert.deepEqual(
    board.wakeupsFor("coord").map((p) => p.id),
    ["p1"],
  )
  assert.deepEqual(board.wakeupsFor("child-b"), [])
  // R4-014: reusing an id with different content refuses instead of silently returning the first post.
  assert.throws(
    () => board.post({ id: "p1", sender: "child-a", text: "different" }),
    /conflicting reuse refused/,
  )
  // R4-014: a targeted wait resolves on a mention and never on unrelated traffic.
  const pending = board.waitForMention("child-b", 2)
  board.post({ id: "p6", sender: "coord", text: "for a", mentions: ["child-a"] })
  board.post({ id: "p7", sender: "coord", text: "for b", mentions: ["child-b"] })
  assert.equal((await pending).id, "p7")
})

test("BW-033: an unknown child mode is rejected by envelope validation, not treated as read", () => {
  const bogus = { ...envelope(), mode: "writer" } as unknown as ChildEnvelope
  assert.match(validateChildEnvelope(bogus, parent).join("\n"), /must be 'write' or 'read'/)
})

test("BW-035: a synchronous executor settles each child exactly once (no relaunch loop)", async () => {
  const root = makeRepo()
  try {
    const a = envelope({ id: "sync-a", writablePaths: ["src"] })
    const b = envelope({ id: "sync-b", writablePaths: ["src"] })
    let calls = 0
    const results = await scheduleChildren([a, b], parent, {
      repoDir: root,
      executor: async ({ envelope }) => {
        calls += 1
        // Resolves synchronously — the launch loop must not re-run this child.
        return artifact({ childId: envelope.id })
      },
    })
    assert.equal(calls, 2)
    assert.deepEqual(
      results.map((r) => r.status),
      ["succeeded", "succeeded"],
    )
    releaseAll(root, results)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-035: a child already in flight is never relaunched while a sibling completes", async () => {
  const root = makeRepo()
  try {
    // Read-mode children need no worktree, isolating the scheduler guard from git.
    const slow = envelope({ id: "slow-read", mode: "read", writablePaths: [] })
    const quick = envelope({ id: "quick-read", mode: "read", writablePaths: [] })
    let slowCalls = 0
    let releaseSlow: (() => void) | undefined
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const run = scheduleChildren([slow, quick], parent, {
      repoDir: root,
      executor: async ({ envelope }) => {
        if (envelope.id === "slow-read") {
          slowCalls += 1
          await slowGate
        }
        return artifact({ childId: envelope.id, changedPaths: [], patchId: null })
      },
    })
    // Let the quick child finish and the scheduler rescan while slow is in flight.
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(slowCalls, 1, "in-flight child was relaunched during a rescan")
    releaseSlow?.()
    const results = await run
    assert.equal(slowCalls, 1)
    assert.deepEqual(results.map((r) => r.status).sort(), ["succeeded", "succeeded"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("BW-035: a fast child does not pin the scheduler for its whole timeout budget", async () => {
  const root = makeRepo()
  try {
    // Layer isolation: scheduleChildren returning fast proves nothing about the uncleared
    // timer — it pins the *process* event loop, not the await. Measure process exit in a
    // subprocess whose only work is one instant child with a 60s budget: a correct
    // scheduler exits in ~1s; the uncleared-timer defect holds it for the full minute.
    // file URL: a raw Windows path (`D:\...`) is not a valid import specifier.
    const coordinatorUrl = pathToFileURL(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../src/standalone/coordinator.ts",
      ),
    ).href
    const script = `
      const { scheduleChildren } = await import(${JSON.stringify(coordinatorUrl)});
      const parent = { tools: ["read_file", "run_command"], writablePaths: ["."], readablePaths: ["."], network: false, credentials: [], budget: { maxRequests: 100, maxTokens: 200000, maxSteps: 100, timeoutMs: 60000 }, model: "test-model" };
      const env = { id: "fast-child", goal: "g", mode: "read", readablePaths: ["."], writablePaths: [], testChecks: ["true"], model: "test-model", budget: { maxRequests: 20, maxTokens: 50000, maxSteps: 50, timeoutMs: 60000 }, tools: ["read_file", "run_command"], network: false, credentials: [], cancellable: true, depth: 0 };
      const results = await scheduleChildren([env], parent, { executor: async () => ({ childId: "fast-child", changedPaths: [], patchId: null, commitId: null, testExitCode: 0, checkRecords: [{ check: "true", exitCode: 0 }], knownRisks: [], claim: "done", requestsUsed: 1, tokensUsed: 1, stepsUsed: 1, costUsd: 0 }) });
      console.log("STATUS", results[0].status);
    `
    const started = Date.now()
    const r = spawnSync(
      "node",
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        script,
      ],
      { cwd: root, encoding: "utf8", timeout: 20_000 },
    )
    const elapsed = Date.now() - started
    assert.equal(r.status, 0, `subprocess status ${r.status}: ${r.stderr}`)
    assert.match(r.stdout, /STATUS succeeded/)
    assert.ok(
      elapsed < 10_000,
      `subprocess took ${elapsed}ms for an instant child (timer not cleared?)`,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
