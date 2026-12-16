import assert from "node:assert/strict"
import test from "node:test"
import {
  addMemory,
  emptyMemoryStore,
  resolveRepoScope,
  retireVerifiedFailures,
  verifiedFailureMemory,
  type MemoryProvenance,
} from "../../src/standalone/memory.ts"
import type { QueuedCandidate } from "../../src/standalone/memory-review.ts"
import {
  emptyQueue,
  recordVerifiedFailure,
  verifiedFailureCandidateId,
} from "../../src/standalone/memory-review.ts"

const DIGEST = "a".repeat(64)

function observation(id: string, runRef: string): QueuedCandidate {
  return {
    id,
    kind: "verified-failure",
    subject: "failure-check-1",
    content: `Check 'node --test' failed [evidence: ${runRef}, check: ${DIGEST.slice(0, 12)}]`,
    sources: [{ kind: "test", ref: "node --test", digest: DIGEST, exitCode: 1 }],
    proposedAt: "2026-12-16T00:00:00.000Z",
    queuedAt: "2026-12-16T00:00:00.000Z",
    projectKey: "repo:acme",
    workspace: "/w",
  }
}

test("T14: verified-failure ids are stable per project, subject and check digest", () => {
  const a = verifiedFailureCandidateId("repo:acme", "failure-check-1", DIGEST)
  const again = verifiedFailureCandidateId("repo:acme", "failure-check-1", DIGEST)
  assert.equal(a, again)
  assert.match(a, /^vf-[a-f0-9]{16}$/)
  assert.notEqual(a, verifiedFailureCandidateId("repo:other", "failure-check-1", DIGEST))
  assert.notEqual(a, verifiedFailureCandidateId("repo:acme", "failure-check-2", DIGEST))
  assert.notEqual(a, verifiedFailureCandidateId("repo:acme", "failure-check-1", "b".repeat(64)))
})

test("T14: a repeated observation replaces its predecessor instead of duplicating it", () => {
  const id = verifiedFailureCandidateId("repo:acme", "failure-check-1", DIGEST)
  const first = recordVerifiedFailure(emptyQueue(), observation(id, "run:1"))
  assert.equal(first.candidates.length, 1)
  const second = recordVerifiedFailure(first, observation(id, "run:2"))
  assert.equal(second.candidates.length, 1)
  assert.match(second.candidates[0]!.content, /run:2/)
})

test("T14: other queued candidates are untouched by the upsert", () => {
  const id = verifiedFailureCandidateId("repo:acme", "failure-check-1", DIGEST)
  const other: QueuedCandidate = {
    ...observation("keep-me", "run:0"),
    id: "keep-me",
    kind: "gotcha",
    subject: "other",
  }
  const start = recordVerifiedFailure(emptyQueue(), other)
  const next = recordVerifiedFailure(start, observation(id, "run:1"))
  assert.deepEqual(
    next.candidates.map((c) => c.id),
    ["keep-me", id],
  )
})

const identity = resolveRepoScope({ root: "/ws", remote: "https://github.com/example/test" })
const provenance: MemoryProvenance = {
  branch: null,
  commit: null,
  capturedAt: "2026-12-16T00:00:00.000Z",
  sourceFiles: [],
  hashes: {},
}

function storeWithFailure(subject: string) {
  const input = verifiedFailureMemory({
    scope: identity.key,
    subject,
    content: "fails",
    checkDigest: DIGEST,
    evidenceRef: "run:1",
    provenance,
  })
  return addMemory(emptyMemoryStore(), input).store
}

test("T14: a verified repair retires the same subject only in the same project", () => {
  let store = storeWithFailure("failure-check-1")
  store = addMemory(
    storeWithFailure("failure-check-2"),
    verifiedFailureMemory({
      scope: identity.key,
      subject: "failure-check-1",
      content: "fails",
      checkDigest: DIGEST,
      evidenceRef: "run:1",
      provenance,
    }),
  ).store
  const result = retireVerifiedFailures(
    store,
    identity,
    "failure-check-1",
    "2026-12-16T01:00:00.000Z",
  )
  assert.equal(result.retired.length, 1)
  assert.equal(result.auditEvents.length, 1)
  assert.equal(result.auditEvents[0]?.kind, "superseded")
  assert.equal(result.auditEvents[0]?.subject, "failure-check-1")
  assert.equal(result.auditEvents[0]?.detail, "retired by verified repair")
  const retired = result.store.memories.find((m) => m.subject === "failure-check-1")
  assert.equal(retired?.superseded, true)
  assert.equal(retired?.updatedAt, "2026-12-16T01:00:00.000Z")
  const other = result.store.memories.find((m) => m.subject === "failure-check-2")
  assert.notEqual(other?.superseded, true)
})

test("T14: another project's failure advice is not retired", () => {
  const otherIdentity = resolveRepoScope({
    root: "/other",
    remote: "https://github.com/example/other",
  })
  const store = storeWithFailure("failure-check-1")
  const result = retireVerifiedFailures(
    store,
    otherIdentity,
    "failure-check-1",
    "2026-12-16T01:00:00.000Z",
  )
  assert.equal(result.retired.length, 0)
  assert.equal(result.store, store)
})
