import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { TaskContract } from "../../src/contract.ts"
import { paths } from "../../src/paths.ts"
import {
  createStandaloneContract,
  approveActiveContract,
} from "../../src/standalone/contract-store.ts"
import { createStandaloneRecorder, evidenceRangeOf } from "../../src/standalone/security.ts"
import { captureWorkspaceTreeDigest } from "../../src/standalone/workspace-digest.ts"
import { runIndependentVerification } from "../../src/standalone/verifier.ts"

const env = { ...process.env, PATH: process.env.PATH ?? process.env.Path }

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

interface FixtureOptions {
  readonly mutate?: (args: {
    root: string
    baseDir: string
    candidateDir: string
    baseline: Record<string, unknown>
  }) => void
  readonly baselineOverride?: Record<string, unknown>
  readonly contractAllowed?: readonly string[]
}

function fixture(options: FixtureOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r3002-"))
  const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
  const body =
    'const test=require("node:test"),x=require("./value.cjs"),h=require("./helper.cjs"),e=require("./expected.cjs");\n' +
    'test("required example",()=>require("node:assert/strict").equal(x,e))\n'
  const helperBody = "module.exports = 1\n"
  const mk = (name: string, value: number, extra: Record<string, string> = {}): string => {
    const dir = path.join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "a.test.cjs"), body)
    writeFileSync(path.join(dir, "value.cjs"), `module.exports=${value}\n`)
    writeFileSync(path.join(dir, "helper.cjs"), helperBody)
    writeFileSync(path.join(dir, "expected.cjs"), "module.exports=1\n")
    writeFileSync(
      path.join(dir, "package.json"),
      '{"name":"fixture","scripts":{"test":"node --test a.test.cjs"}}\n',
    )
    for (const [rel, content] of Object.entries(extra)) writeFileSync(path.join(dir, rel), content)
    return dir
  }
  const baseDir = mk("base", 0)
  const candidateDir = mk("candidate", 1)
  const baseline: Record<string, unknown> = {
    version: 1,
    files: {
      "a.test.cjs": { digest: sha(body), role: "test" },
      "helper.cjs": { digest: sha(helperBody), role: "assertion-helper" },
      "expected.cjs": { digest: sha("module.exports=1\n"), role: "assertion-helper" },
      "package.json": {
        digest: sha(readFileSync(path.join(baseDir, "package.json"), "utf8")),
        role: "runner-config",
      },
      "value.cjs": {
        digest: sha(readFileSync(path.join(baseDir, "value.cjs"), "utf8")),
        role: "implementation",
      },
    },
    protected: ["a.test.cjs", "helper.cjs", "expected.cjs", "package.json"],
    treeDigest: captureWorkspaceTreeDigest(baseDir).digest,
  }
  options.mutate?.({ root, baseDir, candidateDir, baseline })
  const baselineFile = path.join(root, "baseline.json")
  writeFileSync(baselineFile, JSON.stringify(options.baselineOverride ?? baseline) + "\n")

  const evidenceDir = path.join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  const rec = createStandaloneRecorder(evidenceDir, "run-1")
  rec.recordTool(
    "after",
    { id: "t1", tool: "read_file", sessionID: "run-1" },
    { status: "completed" },
  )
  rec.recordTool(
    "after",
    { id: "proof-binding", tool: "proof_binding", sessionID: "run-1" },
    { status: "completed", input: { digest: "d" } },
  )
  createStandaloneContract(dirs.data, candidateDir, {
    objective: "Verify",
    allowedPaths: options.contractAllowed ?? [
      "a.test.cjs",
      "value.cjs",
      "helper.cjs",
      "expected.cjs",
      "package.json",
    ],
    criteria: [{ id: "example", statement: "passes", command: "node --test a.test.cjs" }],
  })
  const contract = approveActiveContract(dirs.data, candidateDir, "fixture")
  const range = evidenceRangeOf(path.join(evidenceDir, "evidence.jsonl"))
  const finalTreeDigest = captureWorkspaceTreeDigest(candidateDir).digest
  return {
    root,
    dirs,
    baseDir,
    candidateDir,
    baselineFile,
    baseline,
    evidenceFile: path.join(evidenceDir, "evidence.jsonl"),
    contract: contract as TaskContract,
    range,
    finalTreeDigest,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

async function run(f: ReturnType<typeof fixture>) {
  return runIndependentVerification({
    evidenceFile: f.evidenceFile,
    baselineFile: f.baselineFile,
    verifierDir: path.join(f.root, "verifier"),
    scope: "fixture",
    contract: f.contract,
    runBinding: {
      runId: "run-1",
      workspace: f.candidateDir,
      contractId: f.contract.id,
      contractRevision: f.contract.revision,
      ...(f.finalTreeDigest === undefined ? {} : { finalTreeDigest: f.finalTreeDigest }),
      evidenceEntries: f.range.entries,
      evidencePrefixDigest: f.range.prefixDigest,
    },
    baseDir: f.baseDir,
    candidateDir: f.candidateDir,
    env,
    paths: f.dirs,
    authority: { actor: "fixture" },
    capability: { source: "fixture", protectedWritePrevention: true, osIsolation: true },
  })
}

test("R3-002: an incomplete snapshot without a treeDigest refuses before dispatch", async () => {
  const f = fixture({
    baselineOverride: {
      version: 1,
      files: {
        "a.test.cjs": { digest: "0".repeat(64), role: "test" },
      },
      protected: ["a.test.cjs"],
    },
  })
  try {
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified")
    assert.match(report.findings.join(" "), /treeDigest|incomplete/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: a protected entry absent from the frozen file map refuses before dispatch", async () => {
  const f = fixture()
  try {
    const invalid = {
      ...(f.baseline as Record<string, unknown>),
      protected: [...(f.baseline["protected"] as string[]), "missing-helper.cjs"],
    }
    writeFileSync(f.baselineFile, JSON.stringify(invalid) + "\n")
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified")
    assert.match(report.findings.join(" "), /absent from the frozen file map/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: changing an editable assertion helper cannot earn acceptance", async () => {
  const f = fixture({
    mutate: ({ candidateDir }) => {
      writeFileSync(path.join(candidateDir, "helper.cjs"), "module.exports = 999\n")
    },
  })
  try {
    // Rebind the run to the mutated candidate tree, as a sealed run would be.
    const { report } = await run(f)
    assert.notEqual(report.verdict, "pass", JSON.stringify(report.findings))
    assert.equal(report.verdict, "unverified")
    assert.equal(report.comparisons?.[0]?.classification, "inconclusive")
  } finally {
    f.cleanup()
  }
})

test("R3-002: a candidate-only dependency with no frozen role refuses before dispatch", async () => {
  const f = fixture({
    mutate: ({ candidateDir }) => {
      writeFileSync(path.join(candidateDir, "extra.cjs"), "module.exports = 1\n")
      writeFileSync(
        path.join(candidateDir, "a.test.cjs"),
        'const test=require("node:test"),x=require("./value.cjs"),e=require("./expected.cjs");\n' +
          'test("required example",()=>require("node:assert/strict").equal(x,e))\n' +
          'require("./extra.cjs")\n',
      )
    },
  })
  try {
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(
      report.findings.join(" "),
      /candidate-only test dependency|test-dependency closure is uncertain|byte|digest/,
    )
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: altered runner configuration is protected and cannot pass as implementation", async () => {
  const f = fixture({
    mutate: ({ candidateDir }) => {
      writeFileSync(
        path.join(candidateDir, "package.json"),
        '{"name":"fixture","scripts":{"test":"node --test a.test.cjs --changed"}}\n',
      )
    },
  })
  try {
    const { report } = await run(f)
    assert.notEqual(report.verdict, "pass", JSON.stringify(report.findings))
    assert.equal(report.verdict, "unverified")
    assert.equal(report.comparisons?.[0]?.classification, "inconclusive")
  } finally {
    f.cleanup()
  }
})

test("R3-002: a genuine implementation-only red-to-green still passes", async () => {
  const f = fixture()
  try {
    const { report } = await run(f)
    assert.equal(report.verdict, "pass", JSON.stringify(report.findings))
    assert.deepEqual(
      report.comparisons?.map((c) => c.classification),
      ["fixed"],
    )
  } finally {
    f.cleanup()
  }
})
