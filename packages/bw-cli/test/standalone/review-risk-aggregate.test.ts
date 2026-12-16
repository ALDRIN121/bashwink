import assert from "node:assert/strict"
import test from "node:test"
import {
  aggregateReviewRows,
  governVerification,
  requiredEvidenceTier,
} from "../../src/standalone/verification-governor.ts"

test("R08: a weaker reviewer row can never upgrade a high-risk finding", () => {
  const current = aggregateReviewRows(
    [
      { reviewer: "senior", risk: "high", treeDigest: "tree-A" },
      { reviewer: "junior", risk: "low", treeDigest: "tree-A" },
    ],
    "tree-A",
  )
  assert.equal(current.risk, "high")
  assert.equal(current.consideredRows, 2)
  assert.equal(current.dissent.length, 1)
  assert.match(current.dissent[0] ?? "", /junior assessed low below the effective high risk/)
})

test("R08: rows recorded against a different tree are stale and rejected", () => {
  const agg = aggregateReviewRows(
    [
      { reviewer: "a", risk: "high", treeDigest: "tree-A" },
      { reviewer: "b", risk: "low", treeDigest: "tree-B" },
      { reviewer: "c", risk: "low", treeDigest: "tree-C" },
    ],
    "tree-B",
  )
  assert.equal(agg.risk, "low")
  assert.equal(agg.consideredRows, 1)
  assert.deepEqual([...agg.staleRows].sort(), ["a", "c"])
})

test("R08: governor refuses verification without independent evidence for medium/high risk", () => {
  assert.equal(requiredEvidenceTier(["src/auth/session.ts"]), "independent-plus-confirmation")
  const denied = governVerification({
    changedFiles: ["src/auth/session.ts"],
    hasBoundCheckEvidence: true,
    hasIndependentEvidence: false,
    hasUserConfirmation: false,
  })
  assert.equal(denied.allowsVerified, false)
  assert.match(denied.reasons.join(" "), /requires independent verification/)
  assert.match(denied.reasons.join(" "), /explicit user confirmation/)
})

test("R08: low-risk self verification still allowed with bound evidence only", () => {
  const ok = governVerification({
    changedFiles: ["docs/readme.md"],
    hasBoundCheckEvidence: true,
    hasIndependentEvidence: false,
    hasUserConfirmation: false,
  })
  assert.equal(ok.tier, "self")
  assert.equal(ok.allowsVerified, true)
})
