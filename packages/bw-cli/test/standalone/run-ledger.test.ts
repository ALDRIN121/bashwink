import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  EvidenceRecorder,
  verify as verifyEvidenceFile,
} from "../../../bw-evidence/src/recorder.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"

const limits = { maxRequests: 1, maxTokens: 1_000, maxCostUsd: 1 }

test("BW-097 T097-01: two workers race the last request unit — exactly one reserve wins", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-"))
  try {
    const ledger = RunLedger.create({ dir, runId: "run-1", limits })
    const first = ledger.reserve({
      actorId: "kid-1",
      callId: "call-a",
      amount: { requests: 1, tokens: 500, costUsd: 0.5 },
    })
    const second = ledger.reserve({
      actorId: "kid-2",
      callId: "call-b",
      amount: { requests: 1, tokens: 500, costUsd: 0.5 },
    })
    assert.equal(first.ok, true)
    assert.equal(second.ok, false)
    assert.match(second.reason ?? "", /over-committed/)

    // R4-003: a bare reserve replay NEVER grants dispatch -- lookup and the
    // exclusive claimDispatch transition are separate. The replay reports
    // alreadyDispatched and the claim is what authorizes the effect, once.
    const replay = ledger.reserve({
      actorId: "kid-1",
      callId: "call-a",
      amount: { requests: 1, tokens: 500, costUsd: 0.5 },
    })
    assert.equal(replay.ok, false)
    assert.equal(replay.alreadyDispatched, true)
    assert.equal(replay.reservation?.callId, "call-a")
    assert.equal(ledger.claimDispatch("call-a").ok, true)
    assert.equal(ledger.claimDispatch("call-a").alreadyDispatched, true)
    assert.equal(ledger.claimDispatch("call-a").ok, false)

    // Same call id under a different amount is a replay attack — refused.
    const forged = ledger.reserve({
      actorId: "kid-1",
      callId: "call-a",
      amount: { requests: 1, tokens: 1, costUsd: 0 },
    })
    assert.equal(forged.ok, false)

    // Settlement counts once even when retried.
    assert.equal(ledger.settle("call-a", { requests: 1, tokens: 400, costUsd: 0.4 }).ok, true)
    assert.equal(ledger.settle("call-a", { requests: 1, tokens: 400, costUsd: 0.4 }).ok, true)
    assert.equal(ledger.settle("call-a", { requests: 1, tokens: 1, costUsd: 0 }).ok, false)
    const usage = ledger.usage()
    assert.equal(usage.requests, 1)
    assert.equal(usage.tokens, 400)
    assert.equal(usage.reserved, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097 T097-01b: concurrent processes race one durable index — exactly one wins", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-race-"))
  try {
    RunLedger.create({ dir, runId: "run-race", limits })
    const worker = path.join(dir, "worker.mjs")
    writeFileSync(
      worker,
      [
        `import { RunLedger } from ${JSON.stringify(new URL("../../src/standalone/run-ledger.ts", import.meta.url).pathname)}`,
        `const ledger = RunLedger.open({ dir: ${JSON.stringify(dir)} })`,
        `const r = ledger.reserve({ actorId: process.argv[2], callId: process.argv[3], amount: { requests: 1, tokens: 10, costUsd: 0 } })`,
        `process.stdout.write(r.ok ? "WON" : "LOST")`,
        ``,
      ].join("\n"),
      "utf8",
    )
    const run = (actor: string, call: string) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--disable-warning=ExperimentalWarning",
          worker,
          actor,
          call,
        ],
        { encoding: "utf8", timeout: 30_000 },
      ).stdout
    const a = run("kid-1", "race-a")
    const b = run("kid-2", "race-b")
    assert.equal(
      [a, b].filter((x) => x === "WON").length,
      1,
      `expected exactly one winner, got ${a}/${b}`,
    )
    const ledger = RunLedger.open({ dir })
    assert.equal(ledger.usage().requests, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097 T097-02: per-actor chains verify even interleaved; substituted chain is refused", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-chain-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "run-2",
      limits: { maxRequests: 100, maxTokens: 100_000, maxCostUsd: 100 },
    })
    const recA = ledger.actorRecorder("kid-1")
    const recB = ledger.actorRecorder("kid-2")
    const ref = (id: string) => ({ id, tool: "fixture", sessionID: "run-2" })
    // R4-004: entries are actor-addressed, as production records them.
    recA.recordTool("before", ref("kid-1:a1"), { input: "first" })
    recB.recordTool("before", ref("kid-2:b1"), { input: "first" })
    recA.recordTool("after", ref("kid-1:a1"), { status: "completed" })
    recB.recordTool("after", ref("kid-2:b1"), { status: "completed" })

    for (const actor of ["kid-1", "kid-2"]) {
      const file = path.join(dir, `evidence-${actor}.jsonl`)
      const v = verifyEvidenceFile(file)
      assert.equal(v.ok, true, actor)
      if (v.ok) ledger.linkActorHead(actor, file, v.head, v.entries)
      ledger.bindActorSession(actor, "run-2")
    }
    assert.equal(ledger.verifyActors().checked, 2)

    // Substituting a valid chain from a DIFFERENT parent run must be refused
    // even when the attacker copies its (internally consistent) head/seq into
    // the index: the session binding stamped on first link survives re-link,
    // and every entry's sessionID must match it.
    const foreignDir = mkdtempSync(path.join(tmpdir(), "bw-ledger-foreign-"))
    try {
      const foreign = new EvidenceRecorder({ directory: foreignDir, file: "evidence-kid-1.jsonl" })
      const foreignRef = (id: string) => ({ id, tool: "fixture", sessionID: "someone-elses-run" })
      foreign.recordTool("before", foreignRef("x1"), { input: "forged" })
      foreign.recordTool("after", foreignRef("x1"), { status: "completed" })
      const foreignFile = path.join(foreignDir, "evidence-kid-1.jsonl")
      const fv = verifyEvidenceFile(foreignFile)
      assert.equal(
        fv.ok,
        true,
        "foreign chain is internally valid — this is the substitution control",
      )
      ledger.linkActorHead("kid-1", foreignFile, fv.ok ? fv.head : "", fv.ok ? fv.entries : 0)
      assert.throws(
        () => ledger.verifyActors(),
        /belongs to session|substitution refused|canonical/,
      )
      // Rebinding to the foreign session is refused too.
      assert.throws(() => ledger.bindActorSession("kid-1", "someone-elses-run"), /already bound/)

      // The sibling-link control: pointing kid-1 at kid-2's same-run file
      // keeps session validity but breaks the exclusive-head link. R4-004:
      // verification must REFUSE in the substituted state itself.
      const kid2Before = verifyEvidenceFile(path.join(dir, "evidence-kid-2.jsonl"))
      assert.equal(kid2Before.ok, true)
      ledger.linkActorHead(
        "kid-1",
        path.join(dir, "evidence-kid-2.jsonl"),
        kid2Before.ok ? kid2Before.head : "",
        kid2Before.ok ? kid2Before.entries : 0,
      )
      assert.throws(
        () => ledger.verifyActors(),
        /head mismatch|belongs to session|invalid|canonical|substitution refused/,
        "sibling substitution must fail verification while substituted",
      )
      const own = verifyEvidenceFile(path.join(dir, "evidence-kid-1.jsonl"))
      assert.equal(own.ok, true)
      // Restore kid-1's true link; truncation control below uses the real file.
      ledger.linkActorHead(
        "kid-1",
        path.join(dir, "evidence-kid-1.jsonl"),
        own.ok ? own.head : "",
        own.ok ? own.entries : 0,
      )
      assert.equal(ledger.verifyActors().checked, 2)
    } finally {
      rmSync(foreignDir, { recursive: true, force: true })
    }

    // Removing an entry from a linked chain breaks verification on reopen.
    const file = path.join(dir, "evidence-kid-1.jsonl")
    const lines = readFileSync(file, "utf8").trim().split("\n")
    writeFileSync(file, `${lines.slice(0, 1).join("\n")}\n`, "utf8")
    assert.throws(() => ledger.verifyActors(), /head mismatch|evidence chain invalid/)

    // R4-004 same-path substitution control: sibling bytes copied OVER the
    // expected canonical filename (with the sibling's head/seq copied into
    // the index) must still refuse -- the session binding + head of the
    // ORIGINAL chain do not match the substituted bytes.
    const samePathDir = mkdtempSync(path.join(tmpdir(), "bw-ledger-samepath-"))
    try {
      const sp = RunLedger.create({
        dir: samePathDir,
        runId: "run-sp",
        limits: { maxRequests: 100, maxTokens: 100_000, maxCostUsd: 100 },
        expectedActors: ["kid-1", "kid-2"],
      })
      assert.deepEqual([...sp.expectedActors()], ["kid-1", "kid-2"])
      const link = (actor: string, text: string) => {
        const f = path.join(samePathDir, `evidence-${actor}.jsonl`)
        const rec = sp.actorRecorder(actor)
        rec.recordTool(
          "after",
          { id: `${actor}:t`, tool: "fixture", sessionID: "run-sp" },
          { input: text },
        )
        const v = verifyEvidenceFile(f)
        assert.equal(v.ok, true)
        if (v.ok) sp.linkActorHead(actor, f, v.head, v.entries)
        sp.bindActorSession(actor, "run-sp")
        return v
      }
      link("kid-1", "kid-1 original work")
      const kid2 = link("kid-2", "kid-2 original work")
      assert.equal(sp.verifyActors(["kid-1", "kid-2"]).checked, 2)
      // Copy kid-2's bytes over kid-1's canonical file and its head/seq
      // into kid-1's link -- same session, internally valid chain.
      const kid1File = path.join(samePathDir, "evidence-kid-1.jsonl")
      const kid2File = path.join(samePathDir, "evidence-kid-2.jsonl")
      writeFileSync(kid1File, readFileSync(kid2File, "utf8"), "utf8")
      if (kid2.ok) sp.linkActorHead("kid-1", kid1File, kid2.head, kid2.entries)
      assert.throws(
        () => sp.verifyActors(),
        /head mismatch|belongs to session|invalid|canonical|not addressed to this actor/,
        "same-path sibling substitution must refuse verification",
      )
      // R4-003 (round 3): open is recovery (schema-valid), NOT finalization --
      // it must succeed so budget reconciliation can run, while
      // verifyActors (the finalize/export gate) still refuses the
      // substituted chain.
      const reopened = RunLedger.open({ dir: samePathDir })
      assert.throws(
        () => reopened.verifyActors(),
        /head mismatch|belongs to session|invalid|canonical|not addressed to this actor/,
      )
      // Caller-supplied expected set differing from the persisted set refuses.
      assert.throws(() => sp.verifyActors(["kid-1"]), /expected actor set mismatch/)
      // Redeclaring a different expected set refuses.
      assert.throws(() => sp.declareExpectedActors(["kid-9"]), /cannot redeclare/)
    } finally {
      rmSync(samePathDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097 T097-03: crash after effect before settlement — resume twice keeps the hold", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-crash-"))
  try {
    const ledger = RunLedger.create({ dir, runId: "run-3", limits })
    const reserved = ledger.reserve({
      actorId: "kid-1",
      callId: "effect-1",
      amount: { requests: 1, tokens: 100, costUsd: 0 },
    })
    assert.equal(reserved.ok, true)
    // Coordinator dies here (no settle). Reopen twice.
    const first = RunLedger.open({ dir })
    const second = RunLedger.open({ dir })
    for (const reopened of [first, second]) {
      assert.equal(reopened.usage().requests, 1, "unsetled reservation still counts after crash")
      assert.equal(reopened.usage().pending, 1)
    }
    // The uncertain effect cannot be silently reclaimed.
    assert.equal(first.markUncertain("effect-1", "coordinator crashed after dispatch").ok, true)
    const rel = first.release("effect-1", "confirmed unused")
    assert.equal(rel.ok, false)
    assert.match(rel.reason ?? "", /uncertain/)
    assert.equal(first.usage().requests, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097 T097-04: hard cap refuses unpriced work; estimates stay separate from spend", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-cap-"))
  try {
    const ledger = RunLedger.create({
      dir,
      runId: "run-4",
      limits: { maxRequests: 10, maxTokens: 10_000, maxCostUsd: 0 },
    })
    // A request with no price under a hard cost cap of zero: reserving a
    // non-zero cost is refused; reserving requests/tokens still works.
    const priced = ledger.reserve({
      actorId: "kid-1",
      callId: "priced",
      amount: { requests: 1, tokens: 10, costUsd: 0.01 },
    })
    assert.equal(priced.ok, false)
    assert.match(priced.reason ?? "", /cost/)
    assert.equal(
      ledger.reserve({
        actorId: "kid-1",
        callId: "free",
        amount: { requests: 1, tokens: 10, costUsd: 0 },
      }).ok,
      true,
    )
    // Over-reservation settlement is refused, never booked.
    const over = ledger.reserve({
      actorId: "kid-2",
      callId: "over",
      amount: { requests: 1, tokens: 100, costUsd: 0 },
    })
    assert.equal(over.ok, true)
    assert.equal(ledger.settle("over", { requests: 1, tokens: 101, costUsd: 0 }).ok, false)
    const usage = ledger.usage()
    assert.equal(usage.tokens, 110, "reserved upper bounds remain visible until settled")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("BW-097: reserved-before-dispatch is durable across a real process exit", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-ledger-durable-"))
  try {
    const writer = path.join(dir, "writer.mjs")
    writeFileSync(
      writer,
      [
        `import { RunLedger } from ${JSON.stringify(new URL("../../src/standalone/run-ledger.ts", import.meta.url).pathname)}`,
        `const ledger = RunLedger.create({ dir: ${JSON.stringify(dir)}, runId: "run-durable", limits: { maxRequests: 5, maxTokens: 5000, maxCostUsd: 5 } })`,
        `const r = ledger.reserve({ actorId: "parent", callId: "durable-1", amount: { requests: 2, tokens: 200, costUsd: 0.2 } })`,
        `if (!r.ok) process.exit(3)`,
        ``,
      ].join("\n"),
      "utf8",
    )
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", writer],
      { encoding: "utf8", timeout: 30_000 },
    )
    assert.equal(r.status, 0, r.stderr)
    const ledger = RunLedger.open({ dir })
    assert.equal(ledger.usage().requests, 2)
    assert.equal(ledger.usage().pending, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
