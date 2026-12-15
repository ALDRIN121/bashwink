import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { buildImpactMap } from "../../src/standalone/impact-map.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-impact-"))
  const write = (rel: string, content: string) => {
    const full = path.join(root, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  write("src/util.ts", "export const u = 1\n")
  write("src/service.ts", 'import { u } from "./util.js"\nexport const s = u\n')
  write("src/service.test.ts", 'import { s } from "./service.js"\n')
  write("src/other.ts", "export const o = 1\n")
  write("src/lazy.ts", 'export const load = () => import("./" + name)\n')
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test("BW-069: changed util reports transitive dependents and impacted tests", () => {
  const f = fixture()
  try {
    const report = buildImpactMap(f.root, ["src/util.ts"])
    const entry = report.entries[0]!
    assert.ok(entry.dependents.includes("src/service.ts"), JSON.stringify(entry))
    assert.ok(entry.dependents.includes("src/service.test.ts"))
    assert.deepEqual(entry.impactedTests, ["src/service.test.ts"])
  } finally {
    f.cleanup()
  }
})

test("BW-069: unrelated file reports no dependents", () => {
  const f = fixture()
  try {
    const report = buildImpactMap(f.root, ["src/other.ts"])
    assert.deepEqual(report.entries[0]!.dependents, [])
    assert.deepEqual(report.entries[0]!.impactedTests, [])
  } finally {
    f.cleanup()
  }
})

test("BW-069: uncertainty is stated when imports cannot resolve statically", () => {
  const f = fixture()
  try {
    const report = buildImpactMap(f.root, ["src/service.ts"])
    assert.match(report.note, /lower bounds|complete/)
    // lazy.ts uses a dynamic template import — must be named uncertain or resolved.
    assert.ok(
      report.uncertainFiles.includes("src/lazy.ts") || /complete/.test(report.note),
      JSON.stringify(report.uncertainFiles),
    )
  } finally {
    f.cleanup()
  }
})
