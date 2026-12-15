import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { runStandalone } from "../../src/standalone/terminal.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import { captureWorkspaceBaseline } from "../../src/standalone/baseline.ts"
import { captureWorkspaceTreeDigest } from "../../src/standalone/workspace-digest.ts"
import { createStandaloneRecorder, evidenceRangeOf } from "../../src/standalone/security.ts"
import { runMemoryCommand } from "../../src/standalone/memory-cli.ts"
import {
  addMemory,
  emptyMemoryStore,
  memoryStorePath,
  parseMemoryStore,
  resolveProjectIdentity,
  writeMemoryStore,
} from "../../src/standalone/memory.ts"
import { retrievableMemories } from "../../src/standalone/memory-review.ts"
import { compareVerificationTrees } from "../../src/standalone/verification-plan.ts"
import {
  freezeVerificationSnapshot,
  parseVerificationSnapshot,
  runIndependentVerification,
  verificationSnapshotFromWorkspaceBaseline,
} from "../../src/standalone/verifier.ts"
import { queuePath, writeQueue } from "../../src/standalone/memory-review.ts"
import { memorySourceFresh } from "../../src/standalone/memory-search.ts"
import { readMemoryStore } from "../../src/standalone/memory.ts"

/**
 * R3-001: acceptance-capable verification needs a backend that PREVENTS
 * protected writes. The shipped local backend does not (T062-01 gate item),
 * so these downstream-logic fixtures declare an enforcing test double. The
 * real refusal on the local backend is covered in audit-round2.test.ts.
 */
const ENFORCING_FIXTURE = {
  source: "fixture-test-double",
  protectedWritePrevention: true,
  osIsolation: true,
} as const

function sha(b: string): string {
  return createHash("sha256").update(b).digest("hex")
}

function ioCapture() {
  const out: string[] = []
  return {
    out,
    io: {
      write: (s: string) => {
        out.push(s)
      },
      writeError: (s: string) => {
        out.push(s)
      },
    },
  }
}

test("R3-002: installed `proof freeze` parses <dir> positionally and freezes declared files", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-freeze-cli-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const baseDir = path.join(root, "base")
    mkdirSync(baseDir, { recursive: true })
    writeFileSync(path.join(baseDir, "a.test.cjs"), 'require("node:test")("x",()=>{})\n')
    writeFileSync(path.join(baseDir, "value.cjs"), "module.exports=1\n")
    writeFileSync(path.join(baseDir, "expected.cjs"), "module.exports=1\n")
    const outFile = path.join(root, "outside", "baseline.json")
    const out: string[] = []
    const io = {
      write: (s: string) => out.push(s),
      writeError: (s: string) => out.push(s),
      ask: async () => null,
      close: () => {},
    }
    const code = await runStandalone(
      [
        "proof",
        "freeze",
        baseDir,
        "--baseline",
        outFile,
        "--files",
        "a.test.cjs,value.cjs,expected.cjs",
        "--protected",
        "a.test.cjs,expected.cjs",
        "--role",
        "value.cjs=implementation",
        "--role",
        "a.test.cjs=test",
        "--role",
        "expected.cjs=assertion-helper",
      ],
      {
        cwd: root,
        io: io as never,
        env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
        paths: dirs,
      } as never,
    )
    assert.equal(code, 0, out.join(""))
    assert.match(out.join(""), new RegExp(`from ${baseDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
    const snapshot = JSON.parse(readFileSync(outFile, "utf8")) as {
      files: Record<string, { digest: string; role: string }>
      protected: string[]
      treeDigest: string
    }
    assert.deepEqual(Object.keys(snapshot.files).sort(), [
      "a.test.cjs",
      "expected.cjs",
      "value.cjs",
    ])
    assert.deepEqual(snapshot.protected, ["a.test.cjs", "expected.cjs"])
    assert.match(snapshot.treeDigest, /^[0-9a-f]{64}$/)
    assert.deepEqual(parseVerificationSnapshot(snapshot).problems, [])
    assert.equal(snapshot.files["a.test.cjs"]?.role, "test")
    assert.equal(snapshot.files["value.cjs"]?.role, "implementation")
    assert.equal(snapshot.files["expected.cjs"]?.role, "assertion-helper")
    for (const [rel, entry] of Object.entries(snapshot.files)) {
      assert.equal(
        entry.digest,
        createHash("sha256")
          .update(readFileSync(path.join(baseDir, rel)))
          .digest("hex"),
        `frozen hash for ${rel} must match the base tree`,
      )
      assert.ok(entry.role, `frozen role for ${rel} must be explicit`)
    }
    // A missing declared file is refused, never silently omitted.
    const missing = await runStandalone(
      [
        "proof",
        "freeze",
        baseDir,
        "--baseline",
        path.join(root, "outside", "b2.json"),
        "--files",
        "a.test.cjs,absent.cjs",
      ],
      {
        cwd: root,
        io: io as never,
        env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
        paths: dirs,
      } as never,
    )
    assert.equal(missing, 2)
    assert.match(out.join(""), /missing from the tree/)
    // Conflicting/duplicate roles, a dangling --role, and an in-tree output all refuse before writing.
    const freezeArgs = (extra: string[], baseline = path.join(root, "outside", "b3.json")) => [
      "proof",
      "freeze",
      baseDir,
      "--baseline",
      baseline,
      "--files",
      "a.test.cjs,value.cjs,expected.cjs",
      "--protected",
      "a.test.cjs,expected.cjs",
      "--role",
      "value.cjs=implementation",
      ...extra,
    ]
    const conflict = await runStandalone(freezeArgs(["--role", "value.cjs=test"]), {
      cwd: root,
      io: io as never,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
    } as never)
    assert.equal(conflict, 2)
    assert.match(out.join(""), /conflicting roles/)
    const duplicate = await runStandalone(freezeArgs(["--role", "value.cjs=implementation"]), {
      cwd: root,
      io: io as never,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
    } as never)
    assert.equal(duplicate, 2)
    assert.match(out.join(""), /duplicate role/)
    const dangling = await runStandalone(freezeArgs(["--role"]), {
      cwd: root,
      io: io as never,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
    } as never)
    assert.equal(dangling, 2)
    assert.match(out.join(""), /--role expects a/)
    const insideTree = await runStandalone(freezeArgs([], path.join(baseDir, "baseline.json")), {
      cwd: root,
      io: io as never,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
    } as never)
    assert.equal(insideTree, 2)
    assert.match(out.join(""), /inside the frozen tree/)
    // A directory whose name begins with two dots is still INSIDE the frozen tree (segment check,
    // not a `startsWith("..")` prefix check); an alias resolving inside must also refuse.
    const dotDotDir = await runStandalone(
      freezeArgs([], path.join(baseDir, "..foo", "baseline.json")),
      {
        cwd: root,
        io: io as never,
        env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
        paths: dirs,
      } as never,
    )
    assert.equal(dotDotDir, 2)
    assert.match(out.join(""), /inside the frozen tree/)
    // A symlink alias whose target resolves inside the frozen tree must also refuse.
    const aliasDir = path.join(root, "alias-link")
    symlinkSync(baseDir, aliasDir, "dir")
    const alias = await runStandalone(freezeArgs([], path.join(aliasDir, "baseline.json")), {
      cwd: root,
      io: io as never,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
    } as never)
    assert.equal(alias, 2)
    assert.match(out.join(""), /inside the frozen tree/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-002: native conversion refuses a partial capture even with a valid tree digest", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-native-partial-"))
  try {
    const dir = path.join(root, "base")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "a.test.cjs"), 'require("node:test")("x",()=>{})\\n')
    const native = captureWorkspaceBaseline(dir)
    const treeDigest = captureWorkspaceTreeDigest(dir).digest
    assert.ok(treeDigest)
    assert.throws(
      () =>
        verificationSnapshotFromWorkspaceBaseline(
          { ...native, partial: true, partialReason: "file_limit_1" },
          treeDigest,
        ),
      /partial capture/,
    )
    assert.deepEqual(
      parseVerificationSnapshot(verificationSnapshotFromWorkspaceBaseline(native, treeDigest))
        .problems,
      [],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  "R3-002: native WorkspaceBaseline snapshot supports genuine red-to-green",
  { skip: process.platform !== "darwin" },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-native-base-"))
    try {
      const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
      const body =
        'const test=require("node:test"),x=require("./value.cjs");\n' +
        'test("required example",()=>require("node:assert/strict").equal(x,1))\n'
      const mk = (name: string, v: number) => {
        const dir = path.join(root, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(path.join(dir, "a.test.cjs"), body)
        writeFileSync(path.join(dir, "value.cjs"), `module.exports=${v}\n`)
        return dir
      }
      const baseDir = mk("base", 0)
      const candidateDir = mk("candidate", 1)
      execFileSync("git", ["init", "-q"], { cwd: baseDir })
      const native = captureWorkspaceBaseline(baseDir)
      const treeDigest = captureWorkspaceTreeDigest(baseDir).digest
      assert.ok(treeDigest, "native conversion requires a complete base tree digest")
      assert.equal(native.partial, undefined)
      const converted = verificationSnapshotFromWorkspaceBaseline(native, treeDigest)
      assert.deepEqual(parseVerificationSnapshot(converted).problems, [])
      // The native capture hashes test files and package.json only; value.cjs is not part of that
      // capture. Freeze the complete acceptance set through the supported producer with explicit
      // roles instead of surgically editing a converted document.
      const baselineDocument = freezeVerificationSnapshot(
        baseDir,
        ["a.test.cjs", "value.cjs"],
        ["a.test.cjs"],
        { "value.cjs": "implementation", "a.test.cjs": "test" },
      )
      assert.deepEqual(parseVerificationSnapshot(baselineDocument).problems, [])
      const baselineFile = path.join(root, "baseline.json")
      writeFileSync(baselineFile, JSON.stringify(baselineDocument) + "\n")
      const evidenceDir = path.join(root, "evidence")
      mkdirSync(evidenceDir, { recursive: true })
      const rec = createStandaloneRecorder(evidenceDir, "r1")
      rec.recordTool(
        "after",
        { id: "x", tool: "read_file", sessionID: "r1" },
        { status: "completed" },
      )
      // R3-004 (round-2): a run seals a proof_binding anchor inside its
      // evidence range; attribution requires it, not just the entry count.
      rec.recordTool(
        "after",
        { id: "proof-binding", tool: "proof_binding", sessionID: "r1" },
        { status: "completed" },
      )
      createStandaloneContract(dirs.data, candidateDir, {
        objective: "Verify",
        allowedPaths: ["a.test.cjs", "value.cjs"],
        criteria: [{ id: "example", statement: "passes", command: "node --test a.test.cjs" }],
      })
      const contract = approveActiveContract(dirs.data, candidateDir, "fixture")
      const range = evidenceRangeOf(path.join(evidenceDir, "evidence.jsonl"))
      const { report } = await runIndependentVerification({
        evidenceFile: path.join(evidenceDir, "evidence.jsonl"),
        baselineFile,
        verifierDir: path.join(root, "verifier"),
        scope: "fixture",
        contract,
        runBinding: {
          runId: "r1",
          workspace: candidateDir,
          contractId: contract.id,
          contractRevision: contract.revision,
          ...(captureWorkspaceTreeDigest(candidateDir).digest !== undefined
            ? { finalTreeDigest: captureWorkspaceTreeDigest(candidateDir).digest }
            : {}),
          evidenceEntries: range.entries,
          evidencePrefixDigest: range.prefixDigest,
        },
        baseDir,
        candidateDir,
        env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
        paths: dirs,
        authority: { actor: "fixture" },
        capability: ENFORCING_FIXTURE,
      })
      assert.equal(report.verdict, "pass", JSON.stringify(report.findings))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test("R3-002: treeDigest drift in base blocks dispatch; protected helper drift invalidates", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-drift-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const body =
      'const test=require("node:test"),x=require("./value.cjs"),e=require("./expected.cjs");\n' +
      'test("required example",()=>require("node:assert/strict").equal(x,e))\n'
    const mk = (name: string, files: Record<string, string>) => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      for (const [rel, content] of Object.entries(files))
        writeFileSync(path.join(dir, rel), content)
      return dir
    }
    // Helper drift: candidate weakens expected.cjs 1->0 while implementation stays 0.
    const baseDir = mk("base", {
      "a.test.cjs": body,
      "value.cjs": "module.exports=0\n",
      "expected.cjs": "module.exports=1\n",
    })
    const candHelper = mk("cand-helper", {
      "a.test.cjs": body,
      "value.cjs": "module.exports=0\n",
      "expected.cjs": "module.exports=0\n",
    })
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      protectedPaths: ["expected.cjs"],
      command: ["node", "--test", "a.test.cjs"],
      baseDir,
      candidateDir: candHelper,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir: candHelper },
    })
    assert.notEqual(cmp.classification, "fixed")
    assert.match(cmp.reasons.join(" "), /expected\.cjs/)

    // Base drift: freeze records treeDigest; base then changes; preflight refuses.
    const frozen = {
      files: { "a.test.cjs": sha(body) },
      treeDigest: captureWorkspaceTreeDigest(baseDir).digest,
    }
    const baselineFile = path.join(root, "baseline.json")
    writeFileSync(baselineFile, JSON.stringify(frozen))
    writeFileSync(path.join(baseDir, "value.cjs"), "module.exports=9\n") // drift AFTER freeze
    const evidenceDir = path.join(root, "evidence")
    mkdirSync(evidenceDir, { recursive: true })
    const rec = createStandaloneRecorder(evidenceDir, "r1")
    rec.recordTool(
      "after",
      { id: "x", tool: "read_file", sessionID: "r1" },
      { status: "completed" },
    )
    createStandaloneContract(dirs.data, candHelper, {
      objective: "Verify",
      allowedPaths: ["a.test.cjs", "value.cjs", "expected.cjs"],
      criteria: [{ id: "example", statement: "passes", command: "node --test a.test.cjs" }],
    })
    const contract = approveActiveContract(dirs.data, candHelper, "fixture")
    const { report } = await runIndependentVerification({
      evidenceFile: path.join(evidenceDir, "evidence.jsonl"),
      baselineFile,
      verifierDir: path.join(root, "verifier"),
      scope: "fixture",
      contract,
      baseDir,
      candidateDir: candHelper,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture" },
      capability: ENFORCING_FIXTURE,
    })
    assert.equal(report.verdict, "unverified")
    assert.ok(
      report.findings.some((f) => /treeDigest/.test(f)),
      JSON.stringify(report.findings),
    )
    assert.ok(!(report.comparisons ?? []).length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-003: conditionally absent required case cannot be displaced by a duplicate", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-displaced-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const body =
      'const test=require("node:test"),x=require("./value.cjs");\n' +
      'test("dup",{skip:x==="skip"},()=>require("node:assert/strict").equal(x,1))\n' +
      'test("dup",()=>{})\n'
    const mk = (name: string, v: unknown) => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "a.test.cjs"), body)
      writeFileSync(path.join(dir, "value.cjs"), `module.exports=${JSON.stringify(v)}\n`)
      return dir
    }
    const baseDir = mk("base", 0)
    const candidateDir = mk("candidate", "skip")
    const cmp = await compareVerificationTrees({
      testPath: "a.test.cjs",
      command: ["node", "--test", "a.test.cjs"],
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.notEqual(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-004: evidence from another run cannot certify this run; later tree cannot pass earlier run", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-runbind-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const mk = (name: string, v: number) => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path.join(dir, "a.test.cjs"),
        'const t=require("node:test"),x=require("./value.cjs");t("example",()=>require("node:assert/strict").equal(x,1))\n',
      )
      writeFileSync(path.join(dir, "value.cjs"), `module.exports=${v}\n`)
      return dir
    }
    const candidateDir = mk("candidate", 0)
    const baseDir = mk("base", 0)
    // Evidence belongs to a DIFFERENT run (range sealed over other entries).
    const evidenceDir = path.join(root, "evidence")
    mkdirSync(evidenceDir, { recursive: true })
    const rec = createStandaloneRecorder(evidenceDir, "other-run")
    rec.recordTool(
      "after",
      { id: "x", tool: "read_file", sessionID: "other-run" },
      { status: "completed" },
    )
    const evidenceFile = path.join(evidenceDir, "evidence.jsonl")
    const range = evidenceRangeOf(evidenceFile)
    createStandaloneContract(dirs.data, candidateDir, {
      objective: "Verify",
      allowedPaths: ["a.test.cjs", "value.cjs"],
      criteria: [{ id: "example", statement: "passes", command: "node --test a.test.cjs" }],
    })
    const contract = approveActiveContract(dirs.data, candidateDir, "fixture")
    const baselineFile = path.join(root, "baseline.json")
    writeFileSync(
      baselineFile,
      JSON.stringify({
        files: {
          "a.test.cjs": sha(
            'const t=require("node:test"),x=require("./value.cjs");t("example",()=>require("node:assert/strict").equal(x,1))\n',
          ),
        },
      }),
    )
    const runBinding = {
      runId: "run-this-one",
      workspace: candidateDir,
      contractId: contract.id,
      contractRevision: contract.revision,
      evidenceEntries: range.entries + 5, // range belongs to another run
      evidencePrefixDigest: range.prefixDigest,
    }
    const { report } = await runIndependentVerification({
      evidenceFile,
      baselineFile,
      verifierDir: path.join(root, "verifier"),
      scope: "fixture",
      contract,
      baseDir,
      candidateDir,
      runBinding,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture" },
      capability: ENFORCING_FIXTURE,
    })
    assert.equal(report.verdict, "unverified")
    assert.ok(
      report.findings.some((f) => /evidence range/.test(f)),
      JSON.stringify(report.findings),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-005/006: canonical identity (git origin) + expiry survives restart + per-note provenance", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-canon-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const proj = path.join(root, "proj")
    mkdirSync(proj, { recursive: true })
    execFileSync("git", ["init", "-q"], { cwd: proj })
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/proj.git"], {
      cwd: proj,
    })
    const identity = resolveProjectIdentity(proj)
    assert.equal(identity.key, "repo:github.com/example/proj")

    // Expiry round-trip through the writer + parser (restart path).
    const now = new Date().toISOString()
    const past = new Date(Date.now() - 1000).toISOString()
    const future = new Date(Date.now() + 60_000).toISOString()
    writeFileSync(path.join(proj, "alpha.ts"), "a\n")
    writeFileSync(path.join(proj, "beta.ts"), "b\n")
    const mkRec = (id: string, subject: string, file: string, expiresAt?: string) => {
      const added = addMemory(emptyMemoryStore(), {
        kind: "convention",
        scope: identity.key,
        subject,
        content: `see ${file}`,
        provenance: {
          branch: null,
          commit: null,
          capturedAt: now,
          sourceFiles: [file],
          hashes: { [file]: sha(file === "alpha.ts" ? "a\n" : "b\n") },
        },
        now,
      })
      return {
        ...added.record,
        id,
        trust: "reviewed" as const,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      }
    }
    const store = {
      version: 1 as const,
      memories: [
        mkRec("expired1", "alpha-rule", "alpha.ts", past),
        mkRec("future1", "beta-rule", "beta.ts", future),
        mkRec("forever", "plain", "beta.ts"),
      ],
    }
    writeMemoryStore(memoryStorePath(dirs.data), store)
    const parsed = parseMemoryStore(
      JSON.parse(
        // simulate restart read
        JSON.stringify(store),
      ),
    )
    assert.ok(parsed.ok)
    const eligible = retrievableMemories(parsed.store, identity).map((m) => m.id)
    assert.ok(!eligible.includes("expired1"), "expired record recalled after restart")
    assert.ok(eligible.includes("future1"))
    assert.ok(eligible.includes("forever"))
    assert.equal(parsed.store.memories.find((m) => m.id === "expired1")?.expiresAt, past)

    // Malformed expiry can never become indefinitely valid.
    const malformed = parseMemoryStore({
      version: 1,
      memories: [{ ...store.memories[2], id: "badexp", expiresAt: "not-a-date" }],
    })
    assert.ok(malformed.ok)
    assert.ok(
      !retrievableMemories(malformed.store, identity).some((m) => m.id === "badexp"),
      "malformed expiry recalled",
    )
    assert.ok(existsSync(memoryStorePath(dirs.data)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-007/BW-022: completed run extracts a review-only procedure candidate; failed run does not", async () => {
  const { createMemoryContextProvider } = await import("../../src/standalone/memory-search.ts")
  const { readQueue, queuePath } = await import("../../src/standalone/memory-review.ts")
  const root = mkdtempSync(path.join(tmpdir(), "bw-extract-"))
  try {
    const dataDir = path.join(root, "data")
    mkdirSync(dataDir, { recursive: true })
    const workspace = path.join(root, "ws")
    mkdirSync(workspace, { recursive: true })
    const provider = createMemoryContextProvider(dataDir, async () => [])
    const base = {
      version: 1 as const,
      runId: "run-x",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      workspace,
      trusted: true,
      endpoint: "http://127.0.0.1/v1",
      model: "fixture",
      prompt: "run tests",
      changedFiles: [],
      changedTests: [],
      actions: [],
      requests: 1,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      evidenceFile: path.join(dataDir, "evidence.jsonl"),
    }
    await provider.recordCompletion!({
      ...base,
      outcome: "completed",
      commands: [
        { command: "node --test a.test.cjs", exitCode: 0, durationMs: 1, outputDigest: "d" },
      ],
    } as never)
    let queue = readQueue(queuePath(dataDir))
    assert.equal(queue.candidates.length, 1, "completed run produced no candidate")
    assert.equal(queue.candidates[0]!.kind, "command")
    assert.ok(queue.candidates[0]!.content.includes("node --test a.test.cjs"))
    assert.equal(queue.candidates[0]!.projectKey, resolveProjectIdentity(workspace).key)
    // Candidate is review-only: nothing in the store yet.
    const parsed = readMemoryStore(memoryStorePath(dataDir))
    assert.ok(parsed.ok && parsed.store.memories.length === 0)

    await provider.recordCompletion!({
      ...base,
      runId: "run-y",
      outcome: "failed",
      commands: [
        { command: "node --test a.test.cjs", exitCode: 1, durationMs: 1, outputDigest: "d" },
      ],
    } as never)
    queue = readQueue(queuePath(dataDir))
    assert.equal(queue.candidates.length, 1, "failed run must not extract success procedures")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-005: review ownership is mandatory — foreign candidates skipped for every action", async () => {
  const { enqueue, reviewBatch, emptyQueue } = await import("../../src/standalone/memory-review.ts")
  const NOW = new Date().toISOString()
  const future = new Date(Date.now() + 3600_000).toISOString()
  // Foreign candidate (stamped project B) reviewed under project A context.
  let queue = enqueue(
    emptyQueue(),
    [
      {
        kind: "convention",
        subject: "foreign",
        content: "belongs to B",
        sources: [{ kind: "message", ref: "x" }],
        proposedAt: NOW,
      },
    ],
    NOW,
    { projectKey: "project-b", workspace: "/tmp/b" },
  )
  const ctx = {
    scope: "project-a",
    provenance: {
      branch: null,
      commit: null,
      capturedAt: NOW,
      sourceFiles: [],
      hashes: {},
    },
    approvedBy: "fixture",
    evidence: ["e"],
    projectKey: "project-a",
  }
  const id = queue.candidates[0]!.id
  const accept = reviewBatch(queue, emptyMemoryStore(), [{ id, action: "accept" }], ctx)
  assert.equal(accept.accepted.length, 0, "foreign candidate accepted")
  assert.equal(accept.skipped.length, 1)
  const reject = reviewBatch(queue, emptyMemoryStore(), [{ id, action: "reject" }], ctx)
  assert.equal(reject.queue.candidates.length, 1, "foreign candidate rejectable cross-project")
  assert.equal(reject.skipped.length, 1)
  // Same-project candidate under its own context decides normally.
  queue = enqueue(
    emptyQueue(),
    [
      {
        kind: "convention",
        subject: "own",
        content: "belongs to A",
        sources: [{ kind: "message", ref: "x" }],
        proposedAt: NOW,
      },
    ],
    NOW,
    { projectKey: "project-a", workspace: "/tmp/a" },
  )
  const own = reviewBatch(
    queue,
    emptyMemoryStore(),
    [{ id: queue.candidates[0]!.id, action: "accept" }],
    ctx,
  )
  assert.equal(own.accepted.length, 1)
  void future
})

test("R3-006: non-Z offset expiry compares canonically after persistence", () => {
  const identity = resolveProjectIdentity(process.cwd())
  const now = new Date()
  const mk = (expiresAt: string) => {
    const rec = addMemory(emptyMemoryStore(), {
      kind: "convention",
      scope: identity.key,
      subject: `exp-${expiresAt}`,
      content: "x",
      provenance: {
        branch: null,
        commit: null,
        capturedAt: now.toISOString(),
        sourceFiles: [],
        hashes: {},
      },
      now: now.toISOString(),
    }).record
    return { ...rec, trust: "reviewed" as const, expiresAt }
  }
  // Express an instant in +05:30 wall-clock form (digits shifted by +5:30).
  const inOffset = (t: number) => new Date(t + 5.5 * 3600_000).toISOString().replace("Z", "+05:30")
  const offsetFuture = inOffset(now.getTime() + 3600_000)
  const offsetPast = inOffset(now.getTime() - 3600_000)
  const s1 = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope: identity.key,
    subject: "exp-future",
    content: "x",
    provenance: {
      branch: null,
      commit: null,
      capturedAt: now.toISOString(),
      sourceFiles: [],
      hashes: {},
    },
    now: now.toISOString(),
  })
  const s2 = addMemory(s1.store, {
    kind: "convention",
    scope: identity.key,
    subject: "exp-past",
    content: "x",
    provenance: {
      branch: null,
      commit: null,
      capturedAt: now.toISOString(),
      sourceFiles: [],
      hashes: {},
    },
    now: now.toISOString(),
  })
  const store = {
    ...s2.store,
    memories: s2.store.memories.map((m) => ({
      ...m,
      trust: "reviewed" as const,
      expiresAt: m.subject === "exp-future" ? offsetFuture : offsetPast,
    })),
  }
  void mk
  const parsed = parseMemoryStore(store)
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason)
  const kept = retrievableMemories(parsed.store, identity)
  assert.equal(kept.length, 1, "offset expiries must compare by instant, not string")
  assert.ok(kept[0]!.expiresAt!.endsWith("Z"), "expiry normalized to canonical UTC")
})

test("R3-006: batch acceptance stamps per-note provenance (alpha edit keeps beta)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-pernote-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const proj = path.join(root, "proj")
    mkdirSync(proj, { recursive: true })
    writeFileSync(path.join(proj, "alpha.ts"), "alpha v1\n")
    writeFileSync(path.join(proj, "beta.ts"), "beta v1\n")
    const identity = resolveProjectIdentity(proj)
    const now = new Date().toISOString()
    const mkCand = (id: string, file: string) => ({
      id,
      kind: "convention",
      subject: `rule-${file}`,
      content: `see ${file} for details`,
      sources: [{ kind: "file", ref: file }],
      createdAt: now,
      projectKey: identity.key,
      workspace: proj,
    })
    writeQueue(queuePath(dirs.data), {
      version: 1,
      candidates: [mkCand("c-alpha", "alpha.ts") as never, mkCand("c-beta", "beta.ts") as never],
    })
    const cap = ioCapture()
    const code = runMemoryCommand(["accept-all", "--by", "qa", "--evidence", "ev"], {
      io: cap.io,
      dataDir: dirs.data,
      cwd: proj,
    })
    assert.equal(code, 0, cap.out.join(""))
    const parsed = readMemoryStore(memoryStorePath(dirs.data))
    assert.ok(parsed.ok)
    const alpha = parsed.store.memories.find((m) => m.subject === "rule-alpha.ts")
    const beta = parsed.store.memories.find((m) => m.subject === "rule-beta.ts")
    assert.ok(alpha && beta)
    assert.deepEqual(Object.keys(alpha.provenance.hashes), ["alpha.ts"])
    assert.deepEqual(Object.keys(beta.provenance.hashes), ["beta.ts"])
    // Edit alpha only; beta must stay retrievable, alpha must go stale.
    // (Freshness is the provider's filter — apply the same composition.)
    writeFileSync(path.join(proj, "alpha.ts"), "alpha v2 changed\n")
    const fresh = retrievableMemories(parsed.store, identity)
      .filter((m) => memorySourceFresh(proj, m))
      .map((m) => m.subject)
    assert.ok(fresh.includes("rule-beta.ts"), "beta lost when alpha changed")
    assert.ok(!fresh.includes("rule-alpha.ts"), "stale alpha still recalled")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
