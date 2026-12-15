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
import {
  deriveTestDependencyClosure,
  runIndependentVerification,
} from "../../src/standalone/verifier.ts"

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

test(
  "R3-002: changing an editable assertion helper cannot earn acceptance",
  { skip: process.platform !== "darwin" },
  async () => {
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
  },
)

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

test(
  "R3-002: altered runner configuration is protected and cannot pass as implementation",
  { skip: process.platform !== "darwin" },
  async () => {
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
  },
)

test("R3-002: omitting runner configuration from the snapshot refuses before dispatch", async () => {
  const f = fixture()
  try {
    const files = { ...(f.baseline["files"] as Record<string, unknown>) }
    delete files["package.json"]
    const withoutRunner = {
      ...f.baseline,
      files,
      protected: (f.baseline["protected"] as string[]).filter((rel) => rel !== "package.json"),
    }
    writeFileSync(f.baselineFile, JSON.stringify(withoutRunner) + "\n")
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /runner configuration 'package\.json'/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: omitting a shared assertion helper from the snapshot refuses before dispatch", async () => {
  const f = fixture()
  try {
    const files = { ...(f.baseline["files"] as Record<string, unknown>) }
    delete files["helper.cjs"]
    const partial = {
      ...f.baseline,
      files,
      protected: (f.baseline["protected"] as string[]).filter((rel) => rel !== "helper.cjs"),
    }
    writeFileSync(f.baselineFile, JSON.stringify(partial) + "\n")
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /test dependency has no frozen role: helper\.cjs/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: a literal dynamic import with no frozen role refuses before dispatch", async () => {
  const body =
    'const {test}=require("node:test");\n' +
    'test("dyn", async () => { const h = await import("./dyn-helper.cjs"); require("node:assert/strict").equal(h.value, 1) })\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
      writeFileSync(path.join(baseDir, "dyn-helper.cjs"), "exports.value = 1\n")
      writeFileSync(path.join(candidateDir, "dyn-helper.cjs"), "exports.value = 1\n")
    },
  })
  try {
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /dyn-helper\.cjs|closure is uncertain|dynamic import/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: a changed file-loaded fixture with identical implementation bytes cannot pass", async () => {
  // Identical implementation in both trees; the base assertion FAILS against the base fixture and
  // would PASS in the candidate only because the expected-value fixture changed 1 -> 0.
  const body =
    'const fs=require("node:fs");\n' +
    'const {test}=require("node:test");\n' +
    'test("fixture",()=>require("node:assert/strict").equal(fs.readFileSync("expected.json","utf8"),"0\\n"))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
      writeFileSync(path.join(baseDir, "expected.json"), "1\n")
      writeFileSync(path.join(candidateDir, "expected.json"), "0\n")
      // Identical implementation bytes in both trees (value.cjs is NOT changed here).
      writeFileSync(
        path.join(candidateDir, "value.cjs"),
        readFileSync(path.join(baseDir, "value.cjs")),
      )
    },
  })
  try {
    // Recompute the baseline AFTER preparing the test body so unrelated drift cannot mask the
    // fixture-coverage refusal: freeze the mutated test body, keep the rest of the surface, and
    // recompute the tree digest over the mutated base tree. expected.json stays UNFROZEN.
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    const withMutatedTest = {
      ...f.baseline,
      files,
      treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
    }
    writeFileSync(f.baselineFile, JSON.stringify(withMutatedTest) + "\n")
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /expected\.json|no frozen role/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: cwd-relative fixture reads in nested tests resolve to the frozen input", async () => {
  const body =
    'const fs=require("node:fs");\n' +
    'const {test}=require("node:test");\n' +
    'test("nested",()=>require("node:assert/strict").equal(fs.readFileSync("nested/expected.json","utf8"),"1\\n"))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      for (const dir of [baseDir, candidateDir]) {
        writeFileSync(path.join(dir, "a.test.cjs"), body)
        mkdirSync(path.join(dir, "nested"), { recursive: true })
        writeFileSync(path.join(dir, "nested", "expected.json"), "1\n")
      }
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    files["nested/expected.json"] = { digest: sha("1\n"), role: "fixture" }
    const complete = {
      ...f.baseline,
      files,
      protected: [...(f.baseline["protected"] as string[]), "nested/expected.json"],
      treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
    }
    writeFileSync(f.baselineFile, JSON.stringify(complete) + "\n")
    const { report } = await run(f)
    // The fixture IS frozen, so coverage holds; the verdict follows the comparison (base and
    // candidate both read "1", implementation differs value 0->1 is not asserted here).
    assert.notEqual(report.verdict, "pass", JSON.stringify(report.findings))
    assert.doesNotMatch(report.findings.join(" "), /no frozen role: nested\/expected\.json/)
  } finally {
    f.cleanup()
  }
})

test("R3-002: variable-backed file reads refuse before dispatch", async () => {
  const body =
    'const fs=require("node:fs");\n' +
    'const name="expected.json";\n' +
    'const {test}=require("node:test");\n' +
    'test("var",()=>require("node:assert/strict").ok(fs.readFileSync(name,"utf8").length>0))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    writeFileSync(
      f.baselineFile,
      JSON.stringify({
        ...f.baseline,
        files,
        treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
      }) + "\n",
    )
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /closure is uncertain|variable-backed/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: computed module references refuse before dispatch", async () => {
  const body =
    'const name="./helper.cjs";\n' +
    'const {test}=require("node:test");\n' +
    'test("computed",()=>require("node:assert/strict").equal(require(name),1))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    writeFileSync(
      f.baselineFile,
      JSON.stringify({
        ...f.baseline,
        files,
        treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
      }) + "\n",
    )
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /closure is uncertain|computed/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: quote-prefixed computed require refuses before dispatch", async () => {
  const body =
    'const n="helper";\n' +
    'const {test}=require("node:test");\n' +
    'test("qc",()=>require("node:assert/strict").equal(require("./"+n),1))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
      writeFileSync(path.join(baseDir, "helper.cjs"), "module.exports=1\n")
      writeFileSync(path.join(candidateDir, "helper.cjs"), "module.exports=1\n")
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    writeFileSync(
      f.baselineFile,
      JSON.stringify({
        ...f.baseline,
        files,
        treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
      }) + "\n",
    )
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /closure is uncertain|computed require/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: computed path.join arguments refuse before dispatch", async () => {
  const body =
    'const fs=require("node:fs"),path=require("node:path"),n="expected.json";\n' +
    'const {test}=require("node:test");\n' +
    'test("cj",()=>require("node:assert/strict").equal(fs.readFileSync(path.join(__dirname,n),"utf8"),"1\\n"))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    writeFileSync(
      f.baselineFile,
      JSON.stringify({
        ...f.baseline,
        files,
        treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
      }) + "\n",
    )
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /closure is uncertain|computed path\.join/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test(
  "R3-002: whitespace before call parens still discovers the fixture",
  { skip: process.platform !== "darwin" },
  async () => {
    const body =
      'const fs=require("node:fs");\n' +
      'const {test}=require("node:test");\n' +
      'test("ws",()=>require("node:assert/strict").equal(fs.readFileSync ("expected.json","utf8"),"1\\n"))\n'
    const f = fixture({
      mutate: ({ baseDir, candidateDir }) => {
        writeFileSync(path.join(baseDir, "a.test.cjs"), body)
        writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
        writeFileSync(path.join(baseDir, "expected.json"), "1\n")
        writeFileSync(path.join(candidateDir, "expected.json"), "1\n")
      },
    })
    try {
      const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
      files["a.test.cjs"] = { digest: sha(body), role: "test" }
      files["expected.json"] = { digest: sha("1\n"), role: "fixture" }
      writeFileSync(
        f.baselineFile,
        JSON.stringify({
          ...f.baseline,
          files,
          protected: [...(f.baseline["protected"] as string[]), "expected.json"],
          treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
        }) + "\n",
      )
      const { report } = await run(f)
      // Discovery is proven by the dispatch happening at all (a comparison exists) with the
      // fixture frozen; the base implementation still fails its own assertion, so the honest
      // verdict is unverified/inconclusive, not pass. What must NOT happen is a silent omission.
      assert.ok((report.comparisons ?? []).length > 0, JSON.stringify(report.findings))
      assert.deepEqual(
        [...(report.comparisons ?? [])].map((c) => c.testPath),
        ["a.test.cjs"],
      )
      assert.doesNotMatch(report.findings.join(" "), /no frozen role|closure is uncertain/)
    } finally {
      f.cleanup()
    }
  },
)

test("R3-002: multi-component literal joins resolve with separators, not the neighbor file", async () => {
  const body =
    'const fs=require("node:fs"),path=require("node:path");\n' +
    'const {test}=require("node:test");\n' +
    'test("joinseps",()=>require("node:assert/strict").equal(fs.readFileSync(path.join(__dirname,"data","expected.json"),"utf8"),"1\\n"))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
      mkdirSync(path.join(baseDir, "data"), { recursive: true })
      mkdirSync(path.join(candidateDir, "data"), { recursive: true })
      writeFileSync(path.join(baseDir, "data", "expected.json"), "1\n")
      writeFileSync(path.join(candidateDir, "data", "expected.json"), "1\n")
      // Similarly named neighbor that a separator-dropping join would wrongly select.
      writeFileSync(path.join(baseDir, "dataexpected.json"), "0\n")
      writeFileSync(path.join(candidateDir, "dataexpected.json"), "0\n")
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    files["data/expected.json"] = { digest: sha("1\n"), role: "fixture" }
    writeFileSync(
      f.baselineFile,
      JSON.stringify({
        ...f.baseline,
        files,
        protected: [...(f.baseline["protected"] as string[]), "data/expected.json"],
        treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
      }) + "\n",
    )
    const { report } = await run(f)
    assert.doesNotMatch(
      report.findings.join(" "),
      /no frozen role: data\/expected\.json|closure is uncertain/,
    )
    assert.doesNotMatch(report.findings.join(" "), /dataexpected\.json/)
  } finally {
    f.cleanup()
  }
})

test("R3-002: compact static import of a genuinely unfrozen helper refuses with the specific finding", async () => {
  const body =
    'import{expected}from"./helper.mjs";\n' +
    'import {test} from "node:test";\n' +
    'import assert from "node:assert/strict";\n' +
    'test("compact",()=>assert.equal(expected,1))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
      writeFileSync(path.join(baseDir, "helper.mjs"), "export const expected = 1\n")
      writeFileSync(path.join(candidateDir, "helper.mjs"), "export const expected = 1\n")
    },
  })
  try {
    // Otherwise-consistent recomputed baseline: frozen digests match the trees and treeDigest is
    // recomputed, but helper.mjs is absent from BOTH files and protected — genuinely unfrozen.
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    delete files["helper.mjs"]
    delete files["helper.cjs"]
    const consistent = {
      ...f.baseline,
      files,
      protected: (f.baseline["protected"] as string[]).filter((rel) => rel !== "helper.mjs"),
      treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
    }
    writeFileSync(f.baselineFile, JSON.stringify(consistent) + "\n")
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /test dependency has no frozen role: helper\.mjs/)
    assert.doesNotMatch(
      report.findings.join(" "),
      /digest does not match|treeDigest does not match/,
    )
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: ambiguous extensionless resolution refuses before dispatch", async () => {
  const body =
    'const {test}=require("node:test");\n' +
    'test("ambig",()=>require("node:assert/strict").equal(require("./helper"),1))\n'
  const f = fixture({
    mutate: ({ baseDir, candidateDir }) => {
      writeFileSync(path.join(baseDir, "a.test.cjs"), body)
      writeFileSync(path.join(candidateDir, "a.test.cjs"), body)
      writeFileSync(path.join(baseDir, "helper.cjs"), "module.exports=1\n")
      writeFileSync(path.join(candidateDir, "helper.cjs"), "module.exports=1\n")
      writeFileSync(path.join(baseDir, "helper.js"), "module.exports=2\n")
      writeFileSync(path.join(candidateDir, "helper.js"), "module.exports=2\n")
    },
  })
  try {
    const files = { ...(f.baseline["files"] as Record<string, Record<string, string>>) }
    files["a.test.cjs"] = { digest: sha(body), role: "test" }
    writeFileSync(
      f.baselineFile,
      JSON.stringify({
        ...f.baseline,
        files,
        treeDigest: captureWorkspaceTreeDigest(f.baseDir).digest,
      }) + "\n",
    )
    const { report } = await run(f)
    assert.equal(report.verdict, "unverified", JSON.stringify(report.findings))
    assert.match(report.findings.join(" "), /ambiguous extensionless|closure is uncertain/)
    assert.deepEqual(report.comparisons ?? [], [])
  } finally {
    f.cleanup()
  }
})

test("R3-002: scanner resolves mixed-spacing and compact static forms exactly", () => {
  const cases: Array<[string, string[]]> = [
    ['import {expected} from"./helper.mjs"', ["helper.mjs"]],
    ['export {expected}from"./helper.mjs"', ["helper.mjs"]],
    ['import"./helper.mjs"', ["helper.mjs"]],
    ['import "./helper.mjs"', ["helper.mjs"]],
    ['import{x}from"./helper.mjs"', ["helper.mjs"]],
    ['import { x } from "./helper.mjs"', ["helper.mjs"]],
  ]
  for (const [body, expected] of cases) {
    const dir = mkdtempSync(path.join(tmpdir(), "bw-scan-table-"))
    try {
      writeFileSync(path.join(dir, "a.test.mjs"), body + "\n")
      writeFileSync(path.join(dir, "helper.mjs"), "export const expected = 1\nexport const x = 1\n")
      const closure = deriveTestDependencyClosure(dir, ["a.test.mjs"])
      assert.deepEqual(closure.files, expected, body)
      assert.deepEqual(closure.uncertain, [], body)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("R3-002: scanner requires exact identities for nested cwd and __dirname joins", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-scan-nested-"))
  try {
    mkdirSync(path.join(dir, "tests"), { recursive: true })
    writeFileSync(
      path.join(dir, "tests", "a.test.cjs"),
      'const fs=require("node:fs"),path=require("node:path");\n' +
        'fs.readFileSync("expected.json","utf8");\n' +
        'fs.readFileSync(path.join(__dirname,"expected.json"),"utf8");\n',
    )
    writeFileSync(path.join(dir, "expected.json"), "root")
    writeFileSync(path.join(dir, "tests", "expected.json"), "nested")
    const closure = deriveTestDependencyClosure(dir, ["tests/a.test.cjs"])
    assert.deepEqual(closure.files, ["expected.json", "tests/expected.json"])
    assert.deepEqual(closure.uncertain, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R3-002: scanner marks helper.json+helper.cjs extensionless ambiguity uncertain", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-scan-ambig-"))
  try {
    writeFileSync(path.join(dir, "a.test.cjs"), 'require("./helper")\n')
    writeFileSync(path.join(dir, "helper.json"), "{}")
    writeFileSync(path.join(dir, "helper.cjs"), "module.exports=1")
    const closure = deriveTestDependencyClosure(dir, ["a.test.cjs"])
    assert.deepEqual(closure.files, [])
    assert.match(closure.uncertain.join(" "), /ambiguous extensionless resolution/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  "R3-002: a complete frozen surface still permits the genuine implementation fix",
  { skip: process.platform !== "darwin" },
  async () => {
    const f = fixture()
    try {
      const { report } = await run(f)
      assert.equal(report.verdict, "pass", JSON.stringify(report.findings))
    } finally {
      f.cleanup()
    }
  },
)

test(
  "R3-002: a genuine implementation-only red-to-green still passes",
  { skip: process.platform !== "darwin" },
  async () => {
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
  },
)
