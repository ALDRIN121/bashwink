import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { buildImpactMap } from "../../src/standalone/impact-map.ts"

function makeFiles(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "bw-impact-"))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test("T11: diamond dependents are reported once, sorted, with impacted tests", () => {
  const f = makeFiles({
    "src/d.ts": "export const d = 1\n",
    "src/b.ts": 'import { d } from "./d"\nexport const b = d\n',
    "src/c.ts": 'import { d } from "./d"\nexport const c = d\n',
    "src/a.ts": 'import "./b"\nimport "./c"\n',
    "src/a.test.ts": 'import "./a"\n',
  })
  try {
    const report = buildImpactMap(f.root, ["src/d.ts"])
    const entry = report.entries[0]!
    assert.deepEqual(entry.dependents, ["src/a.test.ts", "src/a.ts", "src/b.ts", "src/c.ts"])
    assert.deepEqual(entry.impactedTests, ["src/a.test.ts"])
  } finally {
    f.cleanup()
  }
})

test("T11: a dependency cycle terminates and reports each dependent once", () => {
  const f = makeFiles({
    "src/x.ts": 'import "./y"\n',
    "src/y.ts": 'import "./x"\n',
  })
  try {
    const report = buildImpactMap(f.root, ["src/x.ts"])
    assert.deepEqual(report.entries[0]!.dependents, ["src/y.ts"])
  } finally {
    f.cleanup()
  }
})

test("T11: the clean-scan note never claims complete coverage", () => {
  const f = makeFiles({
    "src/a.ts": "export const a = 1\n",
    "src/b.ts": 'import { a } from "./a"\n',
  })
  try {
    const report = buildImpactMap(f.root, ["src/a.ts"])
    assert.deepEqual(report.uncertainFiles, [])
    assert.doesNotMatch(report.note, /complete/i)
    assert.match(report.note, /lower bounds/i)
  } finally {
    f.cleanup()
  }
})

test("T11: a long chain resolves transitively", () => {
  const files: Record<string, string> = {}
  const length = 300
  files["src/f0.ts"] = "export const v0 = 1\n"
  for (let i = 1; i < length; i += 1) {
    files[`src/f${i}.ts`] = `import "./f${i - 1}"\nexport const v${i} = ${i}\n`
  }
  files["src/top.test.ts"] = `import "./f${length - 1}"\n`
  const f = makeFiles(files)
  try {
    const report = buildImpactMap(f.root, ["src/f0.ts"])
    const entry = report.entries[0]!
    assert.equal(entry.dependents.length, length)
    assert.deepEqual(entry.impactedTests, ["src/top.test.ts"])
  } finally {
    f.cleanup()
  }
})
