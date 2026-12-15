import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { executeCodeIsolated, nodeBinaryPath } from "../../src/standalone/execute-code.ts"
import { reviewGeneratedProgram } from "../../src/standalone/phase4-audit.ts"
import { runSandboxNetworkCredentialSuite } from "../../src/standalone/phase4-support.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:9",
  model: "test-model",
  credential: { kind: "none" },
  updatedAt: "2026-12-14T00:00:00.000Z",
}

/**
 * T098-01 corpus: 200 synthetic API responses in ten JSON files.
 * Three deliberate inconsistencies (ids idx 17, 123, 190):
 *  - idx 17:  status 200 but body.status === "error"
 *  - idx 123: body.total !== items.length
 *  - idx 190: missing required field `id`
 * Every other entry is internally consistent.
 */
function buildCorpus(dir: string): void {
  const bad = new Map([
    [17, "status-mismatch"],
    [123, "total-mismatch"],
    [190, "missing-id"],
  ])
  for (let file = 0; file < 10; file += 1) {
    const entries: unknown[] = []
    for (let i = 0; i < 20; i += 1) {
      const idx = file * 20 + i
      const kind = bad.get(idx)
      const entry =
        kind === "missing-id"
          ? { status: 200, body: { total: 1, items: [{ name: `item-${idx}` }] } }
          : {
              id: `resp-${idx}`,
              status: kind === "status-mismatch" ? 200 : 200,
              body: {
                status: kind === "status-mismatch" ? "error" : "ok",
                total: kind === "total-mismatch" ? 99 : 1,
                items: [{ name: `item-${idx}` }],
              },
            }
      entries.push(entry)
    }
    writeFileSync(path.join(dir, `responses-${file}.json`), JSON.stringify(entries), "utf8")
  }
}

const ANALYZER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[2];
const inconsistent = [];
let scanned = 0;
for (let f = 0; f < 10; f++) {
  const file = "responses-" + f + ".json";
  const entries = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  for (let i = 0; i < entries.length; i++) {
    scanned++;
    const e = entries[i];
    const reasons = [];
    if (!("id" in e)) reasons.push("missing-id");
    if (e.status === 200 && e.body && e.body.status !== "ok") reasons.push("status-mismatch");
    if (e.body && Array.isArray(e.body.items) && e.body.total !== e.body.items.length)
      reasons.push("total-mismatch");
    if (reasons.length > 0) inconsistent.push({ file, index: i, reasons });
  }
}
console.log(JSON.stringify({ scanned, inconsistent }));
`

test("BW-098 T098-01: sandboxed analyzer over 200 responses in 10 files → exactly the 3 inconsistent ids, no project changes", async () => {
  if (process.platform !== "darwin") {
    // No qualified backend: the runner must refuse honestly, never fall back.
    const record = await executeCodeIsolated({
      config,
      programId: "analyzer",
      programText: ANALYZER,
      runtimePath: nodeBinaryPath(),
    })
    assert.equal(record.outcome, "unavailable")
    return
  }
  const dir = mkdtempSync(path.join(tmpdir(), "bw-t098-corpus-"))
  try {
    buildCorpus(dir)
    // The native probe proves work-readability against <workDir>/readable.txt
    // (createProbeScratch writes it into owned trees). A caller-supplied tree
    // carries its own sentinel; the corpus fixture owns this dir, so it does.
    writeFileSync(path.join(dir, "readable.txt"), "readable\n", "utf8")
    const before = createHash("sha256")
      .update(readFileSync(path.join(dir, "responses-0.json")))
      .digest("hex")

    const record = await executeCodeIsolated({
      config,
      programId: "corpus-analyzer",
      // Seatbelt matches literal canonical paths: name the corpus by its
      // realpath (/private/var/...) or the guest scandir is denied.
      programText: `process.argv[2] = ${JSON.stringify(realpathSync(dir))};\n${ANALYZER}`,
      runtimePath: nodeBinaryPath(),
      // workDir and scratchDir must share one root: the native probe's
      // host-write check measures the sibling of scratchDir inside workDir's
      // tree, so a caller workDir in another root unobserves enforcement.
      workDir: dir,
      // R4-001 (round 4): reads are declared, never implicit -- the corpus
      // dir is the declared readable root for this sandboxed analyzer.
      readableRoots: [realpathSync(dir)],
      scratchDir: (() => {
        const s = path.join(dir, ".sandbox-scratch")
        mkdirSync(s, { recursive: true })
        return s
      })(),
      timeoutMs: 60_000,
    })
    assert.equal(record.outcome, "completed", record.detail)
    assert.equal(record.exitCode, 0, record.detail)
    const summary = JSON.parse(record.output ?? "{}") as {
      scanned: number
      inconsistent: { file: string; index: number; reasons: string[] }[]
    }
    assert.equal(summary.scanned, 200)
    assert.equal(summary.inconsistent.length, 3, JSON.stringify(summary.inconsistent))
    assert.deepEqual(
      summary.inconsistent.map((c) => `${c.file}#${c.index}:${c.reasons[0]}`).sort(),
      [
        "responses-0.json#17:status-mismatch",
        "responses-6.json#3:total-mismatch",
        "responses-9.json#10:missing-id",
      ],
    )

    // No project changes: corpus bytes unchanged after the sandboxed run.
    const after = createHash("sha256")
      .update(readFileSync(path.join(dir, "responses-0.json")))
      .digest("hex")
    assert.equal(after, before)

    // The run record feeds BW-102 review directly.
    const review = reviewGeneratedProgram({
      programId: record.programId,
      programText: ANALYZER,
      run: record,
    })
    assert.equal(review.candidate, true, JSON.stringify(review.checks))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-098 T098-03/04: network/credential denials hold inside the sandbox (BW-074 suite reuse)", async () => {
  if (process.platform !== "darwin") return
  const report = await runSandboxNetworkCredentialSuite({ config })
  const byId = new Map(report.checks.map((c) => [c.id, c]))
  assert.equal(byId.get("loopback-connect-denied")?.ok, true)
  assert.equal(byId.get("host-secret-unreadable")?.ok, true)
})
