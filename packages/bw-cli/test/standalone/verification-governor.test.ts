import assert from "node:assert/strict"
import test from "node:test"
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
