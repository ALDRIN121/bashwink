/**
 * R4-002 acceptance: cross-process ledger atomicity with a real barrier.
 *
 * Two worker processes each open the ledger BEFORE either reserves, wait for
 * a shared go-file, then race for the last unit. Exactly one admission must
 * succeed (exit 0 + ADMITTED on stdout), the other must exit 1 with a budget
 * refusal carrying the call id. The persisted winner and totals are then
 * verified from a third handle. Non-conflicting concurrent reservations and
 * settlements must also all survive (no lost updates).
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import test from "node:test"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
// file URL: a raw Windows path is not a valid import specifier.
const ledgerModule = pathToFileURL(path.resolve(here, "../../src/standalone/run-ledger.ts")).href

function workerScript(): string {
  return `
import { RunLedger } from ${JSON.stringify(ledgerModule)};
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const [dir, actor, callId, requests, goFile, mode, readyDir] = process.argv.slice(1);
const ledger = RunLedger.open({ dir });
if (mode === "barrier") {
  // R4-002: explicit readiness acknowledgement -- written only AFTER this
  // handle is open. The parent waits for BOTH files (no fixed sleep).
  writeFileSync(readyDir + "/" + actor + ".ready", "ready");
  // Both handles are open before either reserves; rendezvous on the go-file.
  const deadline = Date.now() + 15000;
  while (!existsSync(goFile)) {
    if (Date.now() > deadline) { console.log("TIMEOUT"); process.exit(2); }
    const end = Date.now() + 10; while (Date.now() < end) {}
  }
} else {
  // mode "free": reserve several units, settle them, exit.
  for (let i = 0; i < requests; i += 1) {
    const id = callId + "-" + i;
    const r = ledger.reserve({ actorId: actor, callId: id, amount: { requests: 1, tokens: 10, costUsd: 0 } });
    if (!r.ok) { console.log("REFUSED " + id + " " + (r.reason ?? "")); process.exit(1); }
    const s = ledger.settle(id, { requests: 1, tokens: 10, costUsd: 0 });
    if (!s.ok) { console.log("SETTLE-REFUSED " + id + " " + (s.reason ?? "")); process.exit(3); }
  }
  console.log("DONE");
  process.exit(0);
}
const r = ledger.reserve({ actorId: actor, callId, amount: { requests: Number(requests), tokens: 0, costUsd: 0 } });
console.log((r.ok ? "ADMITTED " : "REFUSED ") + callId + " " + (r.reason ?? ""));
process.exit(r.ok ? 0 : 1);
`
}

function runWorker(args: readonly string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "-e",
        workerScript(),
        ...args,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let out = ""
    child.stdout?.on("data", (d) => (out += String(d)))
    child.stderr?.on("data", (d) => (out += String(d)))
    child.on("close", (code) => resolve({ code: code ?? -1, out }))
  })
}

test("R4-002: barrier-synchronized processes — exactly one wins the last unit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-barrier-"))
  const goFile = path.join(dir, "go")
  try {
    RunLedger.create({
      dir,
      runId: "barrier-run",
      limits: { maxRequests: 1, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    const readyDir = path.join(dir, "ready")
    const { mkdirSync } = await import("node:fs")
    mkdirSync(readyDir, { recursive: true })
    const a = runWorker([dir, "worker-a", "call-a", "1", goFile, "barrier", readyDir])
    const b = runWorker([dir, "worker-b", "call-b", "1", goFile, "barrier", readyDir])
    // R4-002: wait for BOTH explicit readiness acknowledgements (handles
    // open), then release together -- no timing assumption.
    const readyDeadline = Date.now() + 15_000
    while (!(
      existsSync(path.join(readyDir, "worker-a.ready")) &&
      existsSync(path.join(readyDir, "worker-b.ready"))
    )) {
      if (Date.now() > readyDeadline) throw new Error("barrier workers never became ready")
      await new Promise((r) => setTimeout(r, 20))
    }
    writeFileSync(goFile, "go\n")
    const [ra, rb] = await Promise.all([a, b])
    assert.equal(
      [ra, rb].filter((r) => r.code === 0).length,
      1,
      `expected exactly one winner: ${ra.out} | ${rb.out}`,
    )
    assert.equal([ra, rb].filter((r) => r.code === 1).length, 1)
    const admitted = (ra.code === 0 ? ra : rb).out
    const refused = (ra.code === 1 ? ra : rb).out
    assert.match(admitted, /ADMITTED call-/)
    assert.match(refused, /REFUSED call-.*over-committed/)
    // Persisted reality: exactly one reservation, usage = the single unit.
    const reopened = RunLedger.open({ dir })
    assert.equal(reopened.usage().requests, 1)
    assert.equal(reopened.usage().pending, 1)
    const winner = admitted.includes("call-a") ? "call-a" : "call-b"
    assert.equal(reopened.snapshot().reservations[winner]?.state, "pending")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-002: concurrent non-conflicting reservations and settlements all survive", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-free-race-"))
  try {
    RunLedger.create({
      dir,
      runId: "free-race-run",
      limits: { maxRequests: 100, maxTokens: 1_000_000, maxCostUsd: 100 },
    })
    const workers = ["w1", "w2", "w3"].map((actor) =>
      runWorker([dir, actor, `call-${actor}`, "4", path.join(dir, "unused"), "free"]),
    )
    const results = await Promise.all(workers)
    assert.deepEqual(
      results.map((r) => r.code),
      [0, 0, 0],
      results.map((r) => r.out).join(" | "),
    )
    const reopened = RunLedger.open({ dir })
    assert.equal(reopened.usage().requests, 12, "no lost updates across processes")
    assert.equal(Object.keys(reopened.snapshot().reservations).length, 12)
    assert.equal(reopened.usage().pending, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R4-003: replayed reserve on a settled call is refused as already-dispatched, never re-admitted", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-replay-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "replay-run",
      limits: { maxRequests: 10, maxTokens: 10_000, maxCostUsd: 10 },
    })
    const first = ledger.reserve({
      actorId: "kid-1",
      callId: "c1",
      amount: { requests: 2, tokens: 100, costUsd: 0 },
    })
    assert.equal(first.ok, true)
    assert.equal(ledger.settle("c1", { requests: 2, tokens: 100, costUsd: 0 }).ok, true)
    const replay = ledger.reserve({
      actorId: "kid-1",
      callId: "c1",
      amount: { requests: 2, tokens: 100, costUsd: 0 },
    })
    assert.equal(replay.ok, false)
    assert.equal(replay.alreadyDispatched, true)
    assert.match(replay.reason ?? "", /already dispatched/)
    assert.equal(ledger.usage().requests, 2, "replay must not double-book")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
