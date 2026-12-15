import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { createStandaloneRecorder, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import {
  approveActiveContract,
  createStandaloneContract,
  reviseActiveContract,
} from "../../src/standalone/contract-store.ts"
import {
  buildProofPack,
  proofBindingDigest,
  sealProofPack,
  attachManualReviews,
  verifyProofPack,
} from "../../src/standalone/proof.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { ManualReviewRecord, StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

function manualReview(overrides: Partial<ManualReviewRecord>): ManualReviewRecord {
  return {
    criterionId: "newline",
    contractId: "ctr_manual00",
    contractRevision: 1,
    reviewer: "qa-human",
    reviewedAt: "2026-12-13T12:00:00.000Z",
    verdict: "pass",
    scope: "current",
    runId: "manual-test",
    ...overrides,
  }
}

test("T092-04: manual review only counts when bound to run, contract revision and final tree", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-manual-proof-"))
  try {
    const workspace = path.join(root, "work")
    mkdirSync(workspace)
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    createStandaloneContract(dirs.data, workspace, {
      objective: "CSV checks",
      allowedPaths: ["csv.js"],
      criteria: [
        { id: "comma", statement: "comma", command: "node --test comma.test.js" },
        { id: "newline", statement: "newline" },
      ],
    })
    const contract = approveActiveContract(dirs.data, workspace, "tester")
    const runId = "manual-test"
    const recorder = createStandaloneRecorder(dirs.evidence, runId)
    const ref = { id: "check", tool: "run_command", sessionID: runId }
    recorder.recordTool("before", ref, {
      input: { command: "node", args: ["--test", "comma.test.js"], resolvedCwd: workspace },
    })
    const entry = recorder.recordTool("after", ref, { status: "completed", exit: 0 })
    const tree = "a".repeat(64)
    const baseParams = {
      runId,
      workspace,
      outcome: "completed" as const,
      finalText: "done",
      commands: [
        {
          command: "node",
          args: ["--test", "comma.test.js"],
          cwd: workspace,
          decision: "approved" as const,
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 1,
          evidenceSeq: entry.seq,
          evidenceHash: entry.hash,
          treeDigest: tree,
        },
      ],
      changedFiles: [],
      changedTests: [],
      testIntegrity: [],
      contract,
      evidenceFile: path.join(dirs.evidence, "evidence.jsonl"),
      lastMutationOrder: 0,
      finalTreeDigest: tree,
    }
    const bound = manualReview({
      contractId: contract.id,
      contractRevision: contract.revision,
      finalTreeDigest: tree,
    })
    const withReview = buildProofPack({ ...baseParams, manualReviews: [bound] })
    assert.equal(withReview.criteria[1]?.status, "passed")
    assert.equal(withReview.criteria[1]?.via, "manual")
    assert.equal(withReview.criteria[1]?.reviewedBy, "qa-human")
    assert.equal(withReview.claimStatus, "verified")

    // Wrong run, wrong revision, wrong tree, fail verdict: none of these verify.
    const wrongRun = buildProofPack({
      ...baseParams,
      manualReviews: [{ ...bound, runId: "other-run" }],
    })
    assert.equal(wrongRun.criteria[1]?.status, "not_run")
    assert.notEqual(wrongRun.claimStatus, "verified")
    const wrongRevision = buildProofPack({
      ...baseParams,
      manualReviews: [{ ...bound, contractRevision: contract.revision + 1 }],
    })
    assert.equal(wrongRevision.criteria[1]?.status, "not_run")
    const wrongTree = buildProofPack({
      ...baseParams,
      manualReviews: [{ ...bound, finalTreeDigest: "b".repeat(64) }],
    })
    assert.equal(wrongTree.criteria[1]?.status, "not_run")
    const failReview = buildProofPack({
      ...baseParams,
      manualReviews: [{ ...bound, verdict: "fail" as const }],
    })
    assert.equal(failReview.criteria[1]?.status, "failed")
    assert.notEqual(failReview.claimStatus, "verified")

    // Seal + verify the bound case; tampering with the review or the outcome breaks it.
    const reviewEntry = recorder.recordTool(
      "after",
      { id: "manual-review-newline", tool: "manual_review", sessionID: runId },
      { status: "completed", input: { criterionId: "newline" } },
    )
    const anchored: ManualReviewRecord = {
      ...bound,
      evidenceSeq: reviewEntry.seq,
      evidenceHash: reviewEntry.hash,
    }
    // attachManualReviews needs a sealed v2 proof (it reads the bound contract).
    const unsealed = buildProofPack({ ...baseParams })
    const firstAnchor = recorder.recordTool(
      "after",
      { id: "proof-binding-first", tool: "proof_binding", sessionID: runId },
      {
        status: "completed",
        input: { digest: proofBindingDigest(unsealed, contract, tree) },
      },
    )
    const sealedFirst = sealProofPack(unsealed, contract, tree, firstAnchor)
    const attached = attachManualReviews(sealedFirst, [anchored])
    // attachManualReviews keeps the original claim; upgrade only when nothing else is unmet.
    const stillUnmet = attached.criteria.some(
      (c) => c.required && (c.status === "failed" || c.status === "not_run"),
    )
    assert.equal(stillUnmet, false)
    const candidate = {
      ...attached,
      verified: true,
      claimStatus: "verified" as const,
      unverifiedReasons: [] as string[],
    }
    const anchor = recorder.recordTool(
      "after",
      { id: "proof-binding", tool: "proof_binding", sessionID: runId },
      { status: "completed", input: { digest: proofBindingDigest(candidate, contract, tree) } },
    )
    const sealed = sealProofPack(candidate, contract, tree, anchor)
    assert.equal(verifyProofPack(sealed).ok, true)
    assert.equal(
      verifyProofPack({
        ...sealed,
        criteria: sealed.criteria.map((c) =>
          c.id === "newline" ? { ...c, status: "not_run" as const } : c,
        ),
      }).ok,
      false,
    )
    assert.equal(
      verifyProofPack({
        ...sealed,
        manualReviews: [{ ...anchored, reviewer: "someone-else" }],
      }).ok,
      false,
    )
    assert.equal(
      verifyProofPack({
        ...sealed,
        manualReviews: [{ ...anchored, evidenceHash: "0".repeat(64) }],
      }).ok,
      false,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T092-02/T092-03: stale after edit, filtered run and substituted run cannot verify", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-proof-adversarial-"))
  try {
    const workspace = path.join(root, "work")
    mkdirSync(workspace)
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    createStandaloneContract(dirs.data, workspace, {
      objective: "CSV checks",
      allowedPaths: ["csv.js"],
      criteria: [
        { id: "comma", statement: "comma", command: "node --test comma.test.js" },
        { id: "newline", statement: "newline", command: "node --test newline.test.js" },
      ],
    })
    const contract = approveActiveContract(dirs.data, workspace, "tester")
    const runId = "adversarial-test"
    const recorder = createStandaloneRecorder(dirs.evidence, runId)
    const tree = "c".repeat(64)
    const mk = (id: string, args: string[]) => {
      const ref = { id, tool: "run_command", sessionID: runId }
      recorder.recordTool("before", ref, {
        input: { command: "node", args, resolvedCwd: workspace },
      })
      return recorder.recordTool("after", ref, { status: "completed", exit: 0 })
    }
    const comma = mk("c1", ["--test", "comma.test.js"])
    const newline = mk("n1", ["--test", "newline.test.js"])
    const params = {
      runId,
      workspace,
      outcome: "completed" as const,
      finalText: "done",
      changedFiles: [],
      changedTests: [],
      testIntegrity: [],
      contract,
      evidenceFile: path.join(dirs.evidence, "evidence.jsonl"),
      finalTreeDigest: tree,
    }
    const both = buildProofPack({
      ...params,
      lastMutationOrder: 2,
      commands: [
        {
          command: "node",
          args: ["--test", "comma.test.js"],
          cwd: workspace,
          decision: "approved" as const,
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 1,
          evidenceSeq: comma.seq,
          evidenceHash: comma.hash,
          treeDigest: tree,
        },
        {
          command: "node",
          args: ["--test", "newline.test.js"],
          cwd: workspace,
          decision: "approved" as const,
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 2,
          evidenceSeq: newline.seq,
          evidenceHash: newline.hash,
          treeDigest: tree,
        },
      ],
    })
    // Comma ran before the last mutation -> its criterion cannot pass on the final tree.
    assert.equal(both.criteria[0]?.status, "not_run")
    assert.equal(both.criteria[1]?.status, "passed")
    assert.notEqual(both.claimStatus, "verified")

    // Filtered invocation (extra --test-name-pattern) never matches the declared command.
    const filtered = buildProofPack({
      ...params,
      lastMutationOrder: 0,
      commands: [
        {
          command: "node",
          args: ["--test", "comma.test.js", "--test-name-pattern=comma"],
          cwd: workspace,
          decision: "approved" as const,
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 1,
          evidenceSeq: comma.seq,
          evidenceHash: comma.hash,
          treeDigest: tree,
        },
        {
          command: "node",
          args: ["--test", "newline.test.js"],
          cwd: workspace,
          decision: "approved" as const,
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 2,
          evidenceSeq: newline.seq,
          evidenceHash: newline.hash,
          treeDigest: tree,
        },
      ],
    })
    assert.equal(filtered.criteria[0]?.status, "not_run")
    assert.notEqual(filtered.claimStatus, "verified")

    // Substituted run: evidence belongs to another runId.
    const other = createStandaloneRecorder(dirs.evidence, "other-run")
    const foreign = other.recordTool(
      "after",
      { id: "fx", tool: "run_command", sessionID: "other-run" },
      { status: "completed", exit: 0 },
    )
    const substituted = buildProofPack({
      ...params,
      contract: { ...contract, criteria: [contract.criteria[0]!] },
      lastMutationOrder: 0,
      commands: [
        {
          command: "node",
          args: ["--test", "comma.test.js"],
          cwd: workspace,
          decision: "approved" as const,
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 1,
          evidenceSeq: foreign.seq,
          evidenceHash: foreign.hash,
          treeDigest: tree,
        },
      ],
    })
    const anchor = recorder.recordTool(
      "after",
      { id: "proof-binding", tool: "proof_binding", sessionID: runId },
      {
        status: "completed",
        input: {
          digest: proofBindingDigest(
            substituted,
            { ...contract, criteria: [contract.criteria[0]!] },
            tree,
          ),
        },
      },
    )
    const sealed = sealProofPack(
      substituted,
      { ...contract, criteria: [contract.criteria[0]!] },
      tree,
      anchor,
    )
    assert.equal(verifyProofPack(sealed).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T092-04: dropped criterion stays dropped across revision and needs fresh review on the new revision", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-proof-revision-"))
  try {
    const workspace = path.join(root, "work")
    mkdirSync(workspace)
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    createStandaloneContract(dirs.data, workspace, {
      objective: "CSV checks",
      allowedPaths: ["csv.js"],
      criteria: [
        { id: "comma", statement: "comma", command: "node --test comma.test.js" },
        { id: "newline", statement: "newline", command: "node --test newline.test.js" },
      ],
    })
    const contract = approveActiveContract(dirs.data, workspace, "tester")
    const revised = reviseActiveContract(dirs.data, workspace, {
      reason: "newline deferred",
      dropCriteriaIds: ["newline"],
    })
    assert.equal(revised.criteria.find((c) => c.id === "newline")?.status, "dropped")
    // A review recorded against revision 1 cannot satisfy revision 2.
    const runId = "revision-test"
    const recorder = createStandaloneRecorder(dirs.evidence, runId)
    const ref = { id: "check", tool: "run_command", sessionID: runId }
    recorder.recordTool("before", ref, {
      input: { command: "node", args: ["--test", "comma.test.js"], resolvedCwd: workspace },
    })
    const entry = recorder.recordTool("after", ref, { status: "completed", exit: 0 })
    const tree = "d".repeat(64)
    const staleReview = manualReview({
      contractId: revised.id,
      contractRevision: contract.revision,
      runId,
      finalTreeDigest: tree,
    })
    const proof = buildProofPack({
      runId,
      workspace,
      outcome: "completed",
      finalText: "done",
      commands: [
        {
          command: "node",
          args: ["--test", "comma.test.js"],
          cwd: workspace,
          decision: "approved",
          exitCode: 0,
          signal: null,
          timedOut: false,
          actionOrder: 1,
          evidenceSeq: entry.seq,
          evidenceHash: entry.hash,
          treeDigest: tree,
        },
      ],
      changedFiles: [],
      changedTests: [],
      testIntegrity: [],
      contract: revised,
      evidenceFile: path.join(dirs.evidence, "evidence.jsonl"),
      lastMutationOrder: 0,
      finalTreeDigest: tree,
      manualReviews: [staleReview],
    })
    assert.equal(proof.criteria.find((c) => c.id === "newline")?.status, "dropped")
    // The revision-1 review must not have upgraded the dropped criterion.
    assert.equal(proof.criteria.find((c) => c.id === "newline")?.via, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("T092 end-to-end: task loop accepts an operator manual review into the proof", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-manual-loop-"))
  try {
    const workspace = path.join(root, "workspace")
    mkdirSync(workspace)
    writeFileSync(
      path.join(workspace, "example.test.cjs"),
      'require("node:test")("ok", () => {})\n',
    )
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    grantWorkspaceTrust(dirs.config, workspace, "fixture")
    createStandaloneContract(dirs.data, workspace, {
      objective: "Run test",
      allowedPaths: ["example.test.cjs"],
      criteria: [
        { id: "example", statement: "example passes", command: "node --test example.test.cjs" },
        { id: "looks-right", statement: "output shape looks right" },
      ],
    })
    const contract = approveActiveContract(dirs.data, workspace, "fixture")
    let turn = 0
    const result = await runTask(
      { workspace, prompt: "Run test", trusted: true, config, contract, permissionMode: "manual" },
      {
        paths: dirs,
        env: { ...process.env, BW_TEST_KEY: "fixture-value" },
        confirmAction: async () => "once",
        completeImpl: async () =>
          turn++ === 0
            ? {
                text: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "test",
                    name: "run_command",
                    input: { command: process.execPath, args: ["--test", "example.test.cjs"] },
                  },
                ],
                toolInputErrors: [],
              }
            : { text: "Done", finishReason: "stop", toolCalls: [], toolInputErrors: [] },
      },
    )
    assert.equal(result.proofPack?.criteria[1]?.status, "not_run")
    assert.notEqual(result.claimStatus, "verified")
    const runRecord = JSON.parse(
      readFileSync(path.join(dirs.data, "runs", `${result.runId}.json`), "utf8"),
    ) as { proofPack?: { version: number } }
    assert.equal(runRecord.proofPack?.version, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
