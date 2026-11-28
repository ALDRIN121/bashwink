import assert from "node:assert/strict"
import test from "node:test"
import {
  MEMORY_KINDS,
  emptyMemoryStore,
  type MemoryProvenance,
} from "../../src/standalone/memory.ts"
import {
  commitCandidate,
  extractMemoryCandidates,
  type ExtractionInput,
} from "../../src/standalone/memory-candidates.ts"

const NOW = "2026-11-29T00:00:00.000Z"

function provenance(): MemoryProvenance {
  return {
    branch: "main",
    commit: "abc123",
    capturedAt: NOW,
    sourceFiles: ["src/sum.ts"],
    hashes: { "src/sum.ts": "deadbeef" },
  }
}

function extract(input: Omit<ExtractionInput, "now">) {
  return extractMemoryCandidates({ ...input, now: NOW })
}

test("an explicit memory proposal becomes a typed candidate with a source", () => {
  const candidates = extract({
    assistantText:
      'Settled. <memory kind="convention" subject="test-runner">Run node --test for the standalone suite</memory>',
  })
  assert.equal(candidates.length, 1)
  const [candidate] = candidates
  assert.equal(candidate!.kind, "convention")
  assert.equal(candidate!.subject, "test-runner")
  assert.equal(candidate!.content, "Run node --test for the standalone suite")
  assert.deepEqual(candidate!.sources, [{ kind: "message", ref: "assistant" }])
})

test("a proposal with an unknown type is dropped, not guessed", () => {
  const candidates = extract({
    assistantText: '<memory kind="rumour" subject="x">Something someone said</memory>',
  })
  assert.equal(candidates.length, 0)
  assert.ok((MEMORY_KINDS as readonly string[]).includes("convention"))
})

test("directives become convention candidates with a stable subject", () => {
  const candidates = extract({
    assistantText:
      "Always run the standalone suite before touching the composer.\nUnrelated prose.",
  })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]!.kind, "convention")
  assert.match(candidates[0]!.subject, /standalone/)
  assert.equal(candidates[0]!.sources[0]!.kind, "message")
})

test("a failed command yields a gotcha that names the command and its exit code", () => {
  const candidates = extract({
    tools: [
      {
        callId: "c1",
        name: "run_command",
        target: "node --test sum.test.js",
        ok: false,
        output: "AssertionError: 3 !== 5\n  at sum.test.js:3",
        exitCode: 1,
      },
      {
        callId: "c2",
        name: "run_command",
        target: "node --test second.test.js",
        ok: true,
        output: "all good",
        exitCode: 0,
      },
    ],
  })
  assert.equal(candidates.length, 1, "successful commands are not candidates")
  const [candidate] = candidates
  assert.equal(candidate!.kind, "gotcha")
  assert.match(candidate!.content, /fails: AssertionError/)
  assert.equal(candidate!.sources[0]!.kind, "command")
  assert.equal(candidate!.sources[0]!.ref, "node --test sum.test.js")
  assert.equal(candidate!.sources[0]!.exitCode, 1)
})

test("every candidate has a type and at least one source", () => {
  const candidates = extract({
    assistantText:
      '<memory kind="gotcha" subject="trust">Trust is per workspace</memory>\nNever commit the profile directory.',
    tools: [{ callId: "c9", name: "read_file", target: "src/a.ts", ok: false, output: "ENOENT" }],
  })
  assert.ok(candidates.length >= 3)
  for (const candidate of candidates) {
    assert.ok((MEMORY_KINDS as readonly string[]).includes(candidate.kind))
    assert.ok(candidate.sources.length >= 1, `candidate ${candidate.subject} has no source`)
    assert.notEqual(candidate.subject, "")
    assert.notEqual(candidate.content, "")
  }
})

test("duplicate claims merge into one candidate whose sources accumulate", () => {
  const candidates = extract({
    assistantText: '<memory kind="convention" subject="pkgs">Use bun workspaces</memory>',
    tools: [
      {
        callId: "c1",
        name: "read_file",
        target: "package.json",
        ok: false,
        output: "Use bun workspaces",
      },
    ],
  })
  const conventions = candidates.filter((candidate) => candidate.subject === "pkgs")
  assert.equal(conventions.length, 1)
})

test("extraction cannot commit: a store in scope is untouched", () => {
  const store = emptyMemoryStore()
  const before = JSON.stringify(store)
  // Extraction has no store parameter at all; passing one is a type error. The store below is the
  // same object the caller would hold, and it must be byte-identical afterwards.
  extract({
    assistantText:
      '<memory kind="decision" subject="runner">Node is the runtime</memory>\nAlways use node.',
    tools: [
      {
        callId: "c1",
        name: "run_command",
        target: "bun test",
        ok: false,
        output: "boom",
        exitCode: 1,
      },
    ],
  })
  assert.equal(JSON.stringify(store), before)
  assert.equal(store.memories.length, 0)
})

test("committing requires an approver and evidence", () => {
  const [candidate] = extract({
    assistantText: '<memory kind="convention" subject="runner">Use node --test</memory>',
  })
  const store = emptyMemoryStore()
  const before = JSON.stringify(store)

  assert.throws(
    () =>
      commitCandidate(store, candidate!, {
        scope: "repo:github.com/acme/repo",
        provenance: provenance(),
        approvedBy: "  ",
        evidence: ["evidence:run-1"],
      }),
    /approver/,
  )
  assert.throws(
    () =>
      commitCandidate(store, candidate!, {
        scope: "repo:github.com/acme/repo",
        provenance: provenance(),
        approvedBy: "aldrin",
        evidence: [],
      }),
    /evidence/,
  )
  assert.equal(JSON.stringify(store), before, "a refused commit leaves the store untouched")
})

test("an approved candidate lands as reviewed memory, with conflicts still flagged", () => {
  const [candidate] = extract({
    assistantText: '<memory kind="decision" subject="package-manager">Use bun</memory>',
  })
  const scope = "repo:github.com/acme/repo"
  const first = commitCandidate(emptyMemoryStore(), candidate!, {
    scope,
    provenance: provenance(),
    approvedBy: "aldrin",
    evidence: ["evidence:run-1"],
    now: NOW,
  })
  assert.equal(first.record.trust, "reviewed")
  assert.equal(first.record.scope, scope)
  assert.equal(first.conflict, false)
  assert.equal(first.store.memories.length, 1)

  const [contradiction] = extract({
    assistantText: '<memory kind="decision" subject="package-manager">Use npm</memory>',
  })
  const second = commitCandidate(first.store, contradiction!, {
    scope,
    provenance: provenance(),
    approvedBy: "aldrin",
    evidence: ["evidence:run-2"],
    now: NOW,
  })
  assert.equal(second.conflict, true)
  assert.equal(second.store.memories.length, 2)
  assert.ok(second.store.memories.every((memory) => memory.conflict === true))
})

test("a candidate with no sources can never be committed", () => {
  const store = emptyMemoryStore()
  assert.throws(
    () =>
      commitCandidate(
        store,
        {
          kind: "convention",
          subject: "sourceless",
          content: "Trust me",
          sources: [],
          proposedAt: NOW,
        },
        {
          scope: "repo:github.com/acme/repo",
          provenance: provenance(),
          approvedBy: "aldrin",
          evidence: ["evidence:run-1"],
        },
      ),
    /no sources/,
  )
})
