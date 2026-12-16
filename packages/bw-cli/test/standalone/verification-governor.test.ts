import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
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
  verifyProofPack,
} from "../../src/standalone/proof.ts"
import {
  governVerification,
  requiredEvidenceTier,
} from "../../src/standalone/verification-governor.ts"

test("BW-064: documentation changes self-verify with bound checks", () => {
  assert.equal(requiredEvidenceTier(["docs/guide.md"]), "self")
  const d = governVerification({
    changedFiles: ["docs/guide.md"],
    hasBoundCheckEvidence: true,
    hasIndependentEvidence: false,
    hasUserConfirmation: false,
  })
  assert.equal(d.allowsVerified, true)
})

test("BW-064: auth change forces independent evidence plus user confirmation", () => {
  assert.equal(requiredEvidenceTier(["src/auth/session.ts"]), "independent-plus-confirmation")
  const noIndependent = governVerification({
    changedFiles: ["src/auth/session.ts"],
    hasBoundCheckEvidence: true,
    hasIndependentEvidence: false,
    hasUserConfirmation: true,
  })
  assert.equal(noIndependent.allowsVerified, false)
  assert.match(noIndependent.reasons.join(" "), /independent verification/)

  const noConfirmation = governVerification({
    changedFiles: ["src/auth/session.ts"],
    hasBoundCheckEvidence: true,
    hasIndependentEvidence: true,
    hasUserConfirmation: false,
  })
  assert.equal(noConfirmation.allowsVerified, false)
  assert.match(noConfirmation.reasons.join(" "), /user confirmation/)

  const complete = governVerification({
    changedFiles: ["src/auth/session.ts"],
    hasBoundCheckEvidence: true,
    hasIndependentEvidence: true,
    hasUserConfirmation: true,
  })
  assert.equal(complete.allowsVerified, true)
})

test("BW-064: destructive fixture (purge) escalates to the top tier", () => {
  assert.equal(requiredEvidenceTier(["src/evidence/purge.ts"]), "independent-plus-confirmation")
  assert.equal(requiredEvidenceTier(["src/server/api.ts"]), "independent")
})

test("BW-064: missing bound evidence never verifies at any tier", () => {
  const d = governVerification({
    changedFiles: ["src/auth/session.ts"],
    hasBoundCheckEvidence: false,
    hasIndependentEvidence: true,
    hasUserConfirmation: true,
  })
  assert.equal(d.allowsVerified, false)
})

/**
 * BW-064 acceptance at the production seam (buildProofPack), not just the pure
 * decision function: an auth-change run with a fresh bound passing check is
 * still NOT verified without independent evidence + explicit confirmation, and
 * it verifies only when the governor's tier is satisfied. The sealed pack
 * carries the governor evidence that the re-check re-applies.
 */
test("BW-064 acceptance: auth-change proof is unverified without independent evidence and confirmation", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-bw064-proof-"))
  try {
    const workspace = path.join(root, "work")
    mkdirSync(workspace)
    const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
    createStandaloneContract(dirs.data, workspace, {
      objective: "auth change with bound check",
      allowedPaths: ["src/auth/session.ts"],
      criteria: [
        { id: "unit", statement: "auth unit passes", command: "node --test auth.test.js" },
      ],
    })
    const contract = approveActiveContract(dirs.data, workspace, "tester")
    const runId = "bw064-proof"
    const recorder = createStandaloneRecorder(dirs.evidence, runId)
    const ref = { id: "check", tool: "run_command", sessionID: runId }
    recorder.recordTool("before", ref, {
      input: { command: "node", args: ["--test", "auth.test.js"], resolvedCwd: workspace },
    })
    const entry = recorder.recordTool("after", ref, { status: "completed", exit: 0 })
    const tree = "b".repeat(64)
    const base = {
      runId,
      workspace,
      outcome: "completed" as const,
      finalText: "done",
      commands: [
        {
          command: "node",
          args: ["--test", "auth.test.js"],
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
      changedFiles: ["src/auth/session.ts"],
      changedTests: [],
      testIntegrity: [],
      contract,
      evidenceFile: path.join(dirs.evidence, "evidence.jsonl"),
      lastMutationOrder: 0,
      finalTreeDigest: tree,
    }

    const selfOnly = buildProofPack({ ...base, independentEvidence: false, userConfirmed: true })
    assert.notEqual(
      selfOnly.claimStatus,
      "verified",
      "self evidence must not verify an auth change",
    )
    assert.ok(
      selfOnly.unverifiedReasons.some(
        (r) => /governor/i.test(r) && /independent verification/i.test(r),
      ),
      selfOnly.unverifiedReasons.join("; "),
    )

    const noConfirm = buildProofPack({ ...base, independentEvidence: true, userConfirmed: false })
    assert.notEqual(noConfirm.claimStatus, "verified")
    assert.ok(
      noConfirm.unverifiedReasons.some((r) => /governor/i.test(r) && /user confirmation/i.test(r)),
      noConfirm.unverifiedReasons.join("; "),
    )

    const allowed = buildProofPack({ ...base, independentEvidence: true, userConfirmed: true })
    assert.equal(allowed.claimStatus, "verified")
    assert.equal(allowed.governorEvidence?.independent, true)
    assert.equal(allowed.governorEvidence?.confirmed, true)
    assert.equal(allowed.criteria[0]?.status, "passed")

    // The sealed pack verifies with the governor evidence bound to it; a
    // forged "verified" pack carrying the weaker governor manifest fails.
    const digest = proofBindingDigest(allowed, contract, tree)
    const anchor = recorder.recordTool(
      "after",
      { id: "proof-binding", tool: "proof_binding", sessionID: runId },
      { status: "completed", input: { digest } },
    )
    const sealed = sealProofPack(allowed, contract, tree, anchor)
    assert.equal(verifyProofPack(sealed).ok, true)
    const forged = { ...sealed, governorEvidence: { independent: true, confirmed: false } }
    assert.equal(verifyProofPack(forged).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
