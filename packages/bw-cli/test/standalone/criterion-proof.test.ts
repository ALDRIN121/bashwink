import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { createStandaloneRecorder } from "../../src/standalone/security.ts"
import {
  createStandaloneContract,
  approveActiveContract,
} from "../../src/standalone/contract-store.ts"
import {
  buildProofPack,
  proofBindingDigest,
  sealProofPack,
  sanitizeProofMaterial,
  verifyProofPack,
} from "../../src/standalone/proof.ts"

test("criterion evidence is specific and sealed against changing requirements or checks", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-criterion-proof-"))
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
    const runId = "proof-test"
    const recorder = createStandaloneRecorder(dirs.evidence, runId)
    const ref = { id: "check", tool: "run_command", sessionID: runId }
    recorder.recordTool("before", ref, {
      input: { command: "node", args: ["--test", "comma.test.js"], resolvedCwd: workspace },
    })
    const entry = recorder.recordTool("after", ref, { status: "completed", exit: 0 })
    const tree = "a".repeat(64)
    const manifest = buildProofPack({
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
      contract,
      evidenceFile: path.join(dirs.evidence, "evidence.jsonl"),
      lastMutationOrder: 0,
      finalTreeDigest: tree,
    })
    assert.equal(manifest.criteria[0]?.status, "passed")
    assert.equal(manifest.criteria[1]?.status, "not_run")
    assert.equal(manifest.claimStatus, "done_unverified")
    const digest = proofBindingDigest(manifest, contract, tree)
    const anchor = recorder.recordTool(
      "after",
      { id: "proof-binding", tool: "proof_binding", sessionID: runId },
      { status: "completed", input: { digest } },
    )
    const sealed = sealProofPack(manifest, contract, tree, anchor)
    assert.equal(verifyProofPack(sealed).ok, true)
    assert.equal(verifyProofPack({ ...sealed, criteria: sealed.criteria.slice(0, 1) }).ok, false)
    assert.equal(
      verifyProofPack({
        ...sealed,
        criteria: sealed.criteria.map((c) => ({ ...c, status: "passed" as const })),
      }).ok,
      false,
    )
    assert.equal(verifyProofPack({ ...sealed, runId: "other" }).ok, false)
    assert.equal(
      verifyProofPack({
        ...sealed,
        version: 1,
        verified: true,
        claimStatus: "verified",
        criteria: sealed.criteria.slice(0, 1),
        unverifiedReasons: [],
      }).ok,
      false,
    )
    const secret = "fixture-secret-abc123456"
    const clean = sanitizeProofMaterial(
      { ...manifest, unverifiedReasons: [`error ${secret}`] },
      { ...contract, objective: `secret ${secret}` },
      secret,
    )
    assert.doesNotMatch(JSON.stringify(clean), /fixture-secret-abc123456/)
    const commandBound = { ...contract, criteria: [contract.criteria[0]!] }
    const params = {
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
      contract: commandBound,
      evidenceFile: path.join(dirs.evidence, "evidence.jsonl"),
      lastMutationOrder: 0,
      finalTreeDigest: tree,
    }
    const passing = buildProofPack(params)
    assert.equal(passing.claimStatus, "verified")
    const passDigest = proofBindingDigest(passing, commandBound, tree)
    const passAnchor = recorder.recordTool(
      "after",
      { id: "second-proof-binding", tool: "proof_binding", sessionID: runId },
      { status: "completed", input: { digest: passDigest } },
    )
    const sealedPassing = sealProofPack(passing, commandBound, tree, passAnchor)
    assert.equal(verifyProofPack(sealedPassing).ok, true)
    assert.equal(
      verifyProofPack({
        ...sealedPassing,
        binding: { ...sealedPassing.binding!, finalTreeDigest: "b".repeat(64) },
      }).ok,
      false,
    )
    assert.equal(
      buildProofPack({ ...params, finalTreeDigest: "b".repeat(64) }).claimStatus,
      "done_unverified",
    )
    assert.equal(buildProofPack({ ...params, lastMutationOrder: 2 }).claimStatus, "done_unverified")
    const uncertain = buildProofPack({
      ...params,
      commands: [{ ...params.commands[0]!, executionUncertain: true }],
    })
    assert.equal(uncertain.checks[0]?.status, "failed")
    assert.equal(uncertain.checks[0]?.exitCode, 0)
    assert.notEqual(uncertain.claimStatus, "verified")
    assert.equal(
      buildProofPack({
        ...params,
        commands: [
          {
            ...params.commands[0]!,
            args: ["--test", "comma.test.js", "--test-name-pattern=comma"],
          },
        ],
      }).claimStatus,
      "done_unverified",
    )
    const secondRef = { id: "check-newline", tool: "run_command", sessionID: runId }
    recorder.recordTool("before", secondRef, {
      input: { command: "node", args: ["--test", "newline.test.js"], resolvedCwd: workspace },
    })
    const second = recorder.recordTool("after", secondRef, { status: "completed", exit: 0 })
    const bothContract = {
      ...contract,
      criteria: [
        contract.criteria[0]!,
        { ...contract.criteria[1]!, command: "node --test newline.test.js" },
      ],
    }
    const both = buildProofPack({
      ...params,
      contract: bothContract,
      commands: [
        params.commands[0]!,
        {
          ...params.commands[0]!,
          args: ["--test", "newline.test.js"],
          actionOrder: 2,
          evidenceSeq: second.seq,
          evidenceHash: second.hash,
        },
      ],
    })
    assert.equal(both.claimStatus, "verified")
    assert.deepEqual(
      both.criteria.map((c) => c.status),
      ["passed", "passed"],
    )
    const bothAnchor = recorder.recordTool(
      "after",
      { id: "both-proof-binding", tool: "proof_binding", sessionID: runId },
      { status: "completed", input: { digest: proofBindingDigest(both, bothContract, tree) } },
    )
    const sealedBoth = sealProofPack(both, bothContract, tree, bothAnchor)
    assert.equal(verifyProofPack(sealedBoth).ok, true)
    assert.equal(
      verifyProofPack({
        ...sealedBoth,
        criteria: sealedBoth.criteria.map((c, i) => (i === 1 ? { ...c, status: "not_run" } : c)),
      }).ok,
      false,
    )
    assert.equal(
      verifyProofPack({
        ...sealedBoth,
        binding: {
          ...sealedBoth.binding!,
          contract: { ...bothContract, revision: bothContract.revision + 1 },
        },
      }).ok,
      false,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
