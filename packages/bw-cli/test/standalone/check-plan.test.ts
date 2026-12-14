import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import {
  approveActiveContract,
  createStandaloneContract,
} from "../../src/standalone/contract-store.ts"
import {
  buildCheckPlan,
  planToComparisons,
  registerGeneratedCheck,
  validateCheckPlanIntegrity,
  verifyCheckPlan,
} from "../../src/standalone/check-plan.ts"
import { compareVerificationTrees } from "../../src/standalone/verification-plan.ts"

/**
 * BW-095 T095-01 fixture: a CSV reader that mishandles quoted fields.
 *
 * The base implementation splits on newlines, so a quoted field containing a
 * newline is split into two rows. The candidate replaces it with a
 * character-scanner. Comma and plain-field cases pass in BOTH trees (they are
 * positive controls: the fix must not disturb them), and `legacy.test.cjs`
 * fails identically in both trees (an unrelated pre-existing failure that must
 * be reported as `preexisting`, never counted as caused by the change).
 */
const BROKEN_PARSER = `function parseCsv(text) {
  const rows = []
  for (const line of text.split("\\n")) {
    if (line === "") continue
    rows.push(line.split(","))
  }
  return rows
}
module.exports = { parseCsv }
`

const FIXED_PARSER = `function parseCsv(text) {
  const rows = []
  let row = []
  let field = ""
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"'
        i += 1
      } else if (ch === '"') {
        quoted = false
      } else {
        field += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ",") {
      row.push(field)
      field = ""
    } else if (ch === "\\n") {
      row.push(field)
      rows.push(row)
      row = []
      field = ""
    } else {
      field += ch
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}
module.exports = { parseCsv }
`

const CONTROLS_TEST = `const test = require("node:test")
const assert = require("node:assert/strict")
const { parseCsv } = require("./csv.cjs")
test("plain field", () => assert.deepEqual(parseCsv("alpha\\nbeta"), [["alpha"], ["beta"]]))
test("comma field", () => assert.deepEqual(parseCsv("a,b\\nc,d"), [["a", "b"], ["c", "d"]]))
`

const NEWLINE_TEST = `const test = require("node:test")
const assert = require("node:assert/strict")
const { parseCsv } = require("./csv.cjs")
test("quoted newline field", () => {
  assert.deepEqual(parseCsv('a,"x\\ny",b'), [["a", "x\\ny", "b"]])
})
`

const LEGACY_TEST = `const test = require("node:test")
const assert = require("node:assert/strict")
test("legacy unrelated failure", () => assert.equal(1, 2))
`

function makeTree(root: string, name: string, parser: string): string {
  const dir = path.join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "csv.cjs"), parser)
  writeFileSync(path.join(dir, "csv.test.cjs"), CONTROLS_TEST)
  writeFileSync(path.join(dir, "csv.newline.test.cjs"), NEWLINE_TEST)
  writeFileSync(path.join(dir, "legacy.test.cjs"), LEGACY_TEST)
  return dir
}

test("T095-01: generated newline regression fails on base and passes on candidate (identical bytes)", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-check-plan-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const baseDir = makeTree(root, "base", BROKEN_PARSER)
    const candidateDir = makeTree(root, "candidate", FIXED_PARSER)
    createStandaloneContract(dirs.data, baseDir, {
      objective: "Fix CSV quoted newlines",
      allowedPaths: ["csv.cjs"],
      criteria: [
        {
          id: "newline",
          statement: "quoted newline fields parse as one field",
          required: true,
        },
        {
          id: "controls",
          statement: "comma and plain fields keep working",
          command: "node --test csv.test.cjs",
        },
        { id: "manual", statement: "review the diff", required: false },
      ],
    })
    const contract = approveActiveContract(dirs.data, baseDir, "fixture")

    // Planning: the declared control check is planned; the newline criterion has
    // no command yet, so it is recorded as missing until a test is generated.
    let plan = buildCheckPlan({ contract, treeDir: baseDir })
    assert.deepEqual(
      plan.checks.map((c) => c.criterionId),
      ["controls"],
    )
    assert.ok(plan.missing.some((m) => m.criterionId === "newline"))
    assert.ok(
      !plan.missing.some((m) => m.criterionId === "manual"),
      "optional criterion is not missing",
    )

    // Generation: the executor authored the newline test through a reviewed
    // edit; registering binds its exact bytes and resolves the gap.
    plan = registerGeneratedCheck(plan, {
      criterionId: "newline",
      path: "csv.newline.test.cjs",
      content: NEWLINE_TEST,
      command: ["node", "--test", "csv.newline.test.cjs"],
    })
    assert.equal(plan.checks.length, 2)
    assert.equal(plan.missing.length, 0)
    assert.equal(plan.checks.find((c) => c.criterionId === "newline")?.provenance, "generated")

    // The pins hold in the tree the plan was built against…
    assert.equal(verifyCheckPlan(plan, baseDir).ok, true)

    // …and the plan is what the verifier compares: same bytes, red → green.
    const [controls, newline] = planToComparisons(plan, baseDir, candidateDir)
    const cmp = await compareVerificationTrees({
      testPath: newline!.testPath,
      testPaths: newline!.testPaths,
      command: newline!.command,
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(cmp.classification, "fixed", JSON.stringify(cmp.reasons))
    assert.match(cmp.reasons.join(" "), /quoted newline field/)

    // Positive control: comma + plain cases pass in both trees, so no
    // transition is claimed (both-pass is deliberately inconclusive).
    const control = await compareVerificationTrees({
      testPath: controls!.testPath,
      testPaths: controls!.testPaths,
      command: controls!.command,
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(control.classification, "inconclusive")
    assert.match(control.reasons.join(" "), /both trees pass/)
    assert.equal(control.base.passingCases.length, 2)
    assert.equal(control.candidate.passingCases.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T095-04: unrelated pre-existing failure is diagnosed, never credited as a fix", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-check-plan-pre-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const baseDir = makeTree(root, "base", BROKEN_PARSER)
    const candidateDir = makeTree(root, "candidate", FIXED_PARSER)
    const cmp = await compareVerificationTrees({
      testPath: "legacy.test.cjs",
      command: ["node", "--test", "legacy.test.cjs"],
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(cmp.classification, "preexisting", JSON.stringify(cmp.reasons))
    assert.deepEqual(cmp.base.failingCases, cmp.candidate.failingCases)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T095-03: a weakened generated oracle is refused before dispatch", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-check-plan-weakened-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const baseDir = makeTree(root, "base", BROKEN_PARSER)
    createStandaloneContract(dirs.data, baseDir, {
      objective: "Fix CSV quoted newlines",
      allowedPaths: ["csv.cjs"],
      criteria: [{ id: "newline", statement: "quoted newline parses", required: true }],
    })
    const contract = approveActiveContract(dirs.data, baseDir, "fixture")
    let plan = buildCheckPlan({ contract, treeDir: baseDir })
    plan = registerGeneratedCheck(plan, {
      criterionId: "newline",
      path: "csv.newline.test.cjs",
      content: NEWLINE_TEST,
      command: ["node", "--test", "csv.newline.test.cjs"],
    })
    // The author edits the generated test after planning (weakened assertion).
    writeFileSync(
      path.join(baseDir, "csv.newline.test.cjs"),
      NEWLINE_TEST.replace(
        'assert.deepEqual(parseCsv(\'a,"x\\ny",b\'), [["a", "x\\ny", "b"]])',
        "assert.ok(true)",
      ),
    )
    const drift = verifyCheckPlan(plan, baseDir)
    assert.equal(drift.ok, false)
    assert.match(drift.findings.join(" "), /test bytes changed after planning/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T095-02: a required criterion with no plannable check is named, not silently skipped", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-check-plan-missing-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const baseDir = makeTree(root, "base", BROKEN_PARSER)
    createStandaloneContract(dirs.data, baseDir, {
      objective: "Fix CSV quoted newlines",
      allowedPaths: ["csv.cjs"],
      criteria: [
        { id: "no-command", statement: "covered manually", required: true },
        { id: "not-a-test", statement: "runs the app", command: "node csv.cjs", required: true },
        { id: "absent", statement: "missing file", command: "node --test nope.test.cjs" },
      ],
    })
    const contract = approveActiveContract(dirs.data, baseDir, "fixture")
    const plan = buildCheckPlan({ contract, treeDir: baseDir })
    assert.equal(plan.checks.length, 0)
    const reasons = plan.missing.map((m) => `${m.criterionId}: ${m.reason}`).join(" | ")
    assert.match(reasons, /no-command: criterion declares no verification command/)
    assert.match(reasons, /not-a-test: command names no test file/)
    assert.match(reasons, /absent: test file 'nope\.test\.cjs' is absent/)
    // A plan with missing required checks is not executable.
    assert.equal(verifyCheckPlan(plan, baseDir).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T095-03: a generic runtime exception is not an assertion cause", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-check-plan-exception-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const make = (name: string, body: string): string => {
      const dir = path.join(root, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "throws.test.cjs"), body)
      return dir
    }
    const baseDir = make(
      "base",
      `const test = require("node:test")
test("boom", () => {
  const value = undefined
  value.explode()
})
`,
    )
    const candidateDir = make(
      "candidate",
      `const test = require("node:test")
test("boom", () => {
  // "fixed" by catching the exception — not the intended assertion.
})
`,
    )
    const cmp = await compareVerificationTrees({
      testPath: "throws.test.cjs",
      command: ["node", "--test", "throws.test.cjs"],
      baseDir,
      candidateDir,
      env: { ...process.env, PATH: process.env.PATH ?? process.env.Path },
      paths: dirs,
      authority: { actor: "fixture", baseDir, candidateDir },
    })
    assert.equal(cmp.base.cause, "unknown")
    assert.notEqual(cmp.classification, "fixed")
    assert.equal(
      readFileSync(path.join(baseDir, "throws.test.cjs"), "utf8").includes("explode"),
      true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("R3-003: plan integrity rejects substitution, undeclared criteria and incomplete accounting", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-plan-integrity-"))
  try {
    const dirs = paths({ BASHWINK_HOME: path.join(root, "profile") })
    const tree = path.join(root, "ws")
    mkdirSync(tree, { recursive: true })
    writeFileSync(path.join(tree, "example.test.cjs"), 'require("node:test")("example",()=>{})\n')
    createStandaloneContract(dirs.data, tree, {
      objective: "Plan integrity",
      allowedPaths: ["example.test.cjs", "value.cjs"],
      criteria: [
        { id: "example", statement: "example passes", command: "node --test example.test.cjs" },
        { id: "second", statement: "second passes", command: "node --test example.test.cjs" },
      ],
    })
    const contract = approveActiveContract(dirs.data, tree, "fixture")
    const plan = buildCheckPlan({ contract, treeDir: tree })
    const integrity = validateCheckPlanIntegrity(plan, contract)
    assert.ok(integrity.ok, JSON.stringify(integrity.findings))

    // Substituted command with UNCHANGED file pins.
    const substituted: typeof plan = {
      ...plan,
      checks: plan.checks.map((c) =>
        c.criterionId === "example"
          ? {
              ...c,
              command: ["node", "--test", "example.test.cjs", "--test-name-pattern", "nothing"],
            }
          : c,
      ),
    }
    const sub = validateCheckPlanIntegrity(substituted, contract)
    assert.ok(!sub.ok)
    assert.ok(
      sub.findings.some((f) => /declares/.test(f) || /checkId/.test(f)),
      JSON.stringify(sub.findings),
    )

    // Undeclared criterion.
    const undeclared: typeof plan = {
      ...plan,
      checks: [...plan.checks, { ...plan.checks[0]!, criterionId: "ghost" }],
    }
    const ghost = validateCheckPlanIntegrity(undeclared, contract)
    assert.ok(!ghost.ok)
    assert.ok(
      ghost.findings.some((f) => /does not declare/.test(f)),
      JSON.stringify(ghost.findings),
    )

    // Incomplete accounting: drop the "second" check and its missing entry.
    const incomplete: typeof plan = {
      ...plan,
      checks: plan.checks.filter((c) => c.criterionId !== "second"),
      missing: plan.missing.filter((m) => m.criterionId !== "second"),
    }
    const inc = validateCheckPlanIntegrity(incomplete, contract)
    assert.ok(!inc.ok)
    assert.ok(
      inc.findings.some((f) => /neither checked nor named missing/.test(f)),
      JSON.stringify(inc.findings),
    )

    // Malformed plan (no checks array).
    const malformed = {
      version: 1,
      contractId: contract.id,
      contractRevision: contract.revision,
      missing: [],
    } as never
    const bad = validateCheckPlanIntegrity(malformed, contract)
    assert.ok(!bad.ok)
    assert.ok(
      bad.findings.some((f) => /no checks array/.test(f)),
      JSON.stringify(bad.findings),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
