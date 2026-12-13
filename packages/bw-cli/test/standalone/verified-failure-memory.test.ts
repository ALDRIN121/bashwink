import assert from "node:assert/strict"
import test from "node:test"
import {
  addMemory,
  emptyMemoryStore,
  resolveRepoScope,
  verifiedFailureMemory,
  type MemoryProvenance,
} from "../../src/standalone/memory.ts"
import { retrievableMemories } from "../../src/standalone/memory-review.ts"

const provenance: MemoryProvenance = {
  branch: null,
  commit: null,
  capturedAt: "2026-12-14T00:00:00.000Z",
  sourceFiles: [],
  hashes: {},
}
const identity = resolveRepoScope({ root: "/ws", remote: "https://github.com/example/test" })
const scope = identity.key

test("BW-071: verified failure promotes only with check digest + evidence ref", () => {
  const input = verifiedFailureMemory({
    scope,
    subject: "csv-newline",
    content: "newline cases fail on the base tree",
    checkDigest: "a".repeat(64),
    evidenceRef: "evidence#42",
    provenance,
  })
  assert.equal(input.kind, "verified-failure")
  const added = addMemory(emptyMemoryStore(), input)
  const reviewed = {
    version: added.store.version,
    memories: added.store.memories.map((m) => ({ ...m, trust: "reviewed" as const })),
  }
  const eligible = retrievableMemories(reviewed, identity)
  assert.equal(eligible.length, 1, "rerun recalls the known verified failure")
  assert.match(eligible[0]!.content, /evidence#42/)
})

test("BW-071: assistant guess without evidence can never promote", () => {
  assert.throws(
    () =>
      verifiedFailureMemory({
        scope,
        subject: "csv-newline",
        content: "probably fails",
        checkDigest: "not-a-digest",
        evidenceRef: "evidence#42",
        provenance,
      }),
    /digest/,
  )
  assert.throws(
    () =>
      verifiedFailureMemory({
        scope,
        subject: "csv-newline",
        content: "probably fails",
        checkDigest: "b".repeat(64),
        evidenceRef: "  ",
        provenance,
      }),
    /evidence/,
  )
})

test("BW-071: unreviewed failure notes stay out of recall (no guess promotion)", () => {
  const input = verifiedFailureMemory({
    scope,
    subject: "csv-newline",
    content: "newline cases fail",
    checkDigest: "c".repeat(64),
    evidenceRef: "evidence#7",
    provenance,
  })
  const added = addMemory(emptyMemoryStore(), input)
  // addMemory always lands at unverified trust; review is what promotes.
  assert.equal(retrievableMemories(added.store, identity).length, 0)
})
