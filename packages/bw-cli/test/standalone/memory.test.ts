import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  MEMORY_SCHEMA_VERSION,
  addMemory,
  emptyMemoryStore,
  findConflicts,
  memoriesForScope,
  memoryStorePath,
  normalizeRemoteUrl,
  parseMemoryStore,
  readMemoryStore,
  resolveRepoScope,
  scopeMatches,
  setMemoryTrust,
  writeMemoryStore,
  type MemoryProvenance,
} from "../../src/standalone/memory.ts"

const NOW = "2026-11-29T00:00:00.000Z"

function provenance(overrides: Partial<MemoryProvenance> = {}): MemoryProvenance {
  return {
    branch: "main",
    commit: "abc123",
    capturedAt: NOW,
    sourceFiles: ["src/sum.ts"],
    hashes: { "src/sum.ts": "deadbeef" },
    ...overrides,
  }
}

function seed(scope: string, subject: string, content: string) {
  const added = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope,
    subject,
    content,
    provenance: provenance(),
    now: NOW,
  })
  return added.store
}

test("duplicate clones of one remote resolve to a single scope", () => {
  const a = resolveRepoScope({
    root: "/work/bashwink",
    remote: "git@github.com:ALDRIN121/bashwink.git",
  })
  const b = resolveRepoScope({
    root: "/tmp/other-clone",
    remote: "https://github.com/aldrin121/bashwink.git",
  })

  assert.equal(a.key, b.key)
  assert.equal(a.key, "repo:github.com/aldrin121/bashwink")
  assert.equal(a.remote, "github.com/aldrin121/bashwink")

  const store = seed(a.key, "test-runner", "Use node --test")
  assert.equal(memoriesForScope(store, b).length, 1)
})

test("a repository keeps its scope after moving on disk or being renamed", () => {
  const before = resolveRepoScope({
    root: "/work/old-name",
    remote: "git@github.com:acme/old-name.git",
  })
  const moved = resolveRepoScope({
    root: "/work/new-name",
    remote: "https://github.com/acme/old-name",
  })
  assert.equal(before.key, moved.key, "path changes must not split a remote-scoped repository")

  // Rename: the remote changed, but the previous remote is known as an alias.
  const renamed = resolveRepoScope({
    root: "/work/new-name",
    remote: "git@github.com:acme/new-name.git",
    aliases: ["https://github.com/acme/old-name.git"],
  })
  assert.equal(renamed.key, "repo:github.com/acme/new-name")
  assert.deepEqual(renamed.aliases, ["github.com/acme/old-name"])

  const store = seed(before.key, "release", "Tag from main")
  assert.equal(scopeMatches(before.key, renamed), true)
  assert.equal(memoriesForScope(store, renamed).length, 1, "memory must survive the rename")
})

test("a local-only repository falls back to a path-derived scope", () => {
  const scope = resolveRepoScope({ root: "/work/no-remote" })
  assert.match(scope.key, /^path:[0-9a-f]{16}$/)
  assert.equal(scope.remote, undefined)
  const other = resolveRepoScope({ root: "/work/no-remote-2" })
  assert.notEqual(scope.key, other.key)
})

test("conflicting facts are both kept and flagged instead of overwritten", () => {
  const scope = resolveRepoScope({ root: "/work/repo", remote: "github.com/acme/repo.git" })

  const first = addMemory(emptyMemoryStore(), {
    kind: "decision",
    scope: scope.key,
    subject: "package-manager",
    content: "Use bun",
    provenance: provenance(),
    now: NOW,
  })
  assert.equal(first.conflict, false)
  assert.equal(first.record.trust, "unverified", "a new memory is never born trusted")

  const second = addMemory(first.store, {
    kind: "decision",
    scope: scope.key,
    subject: "package-manager",
    content: "Use npm",
    provenance: provenance({ commit: "def456" }),
    now: "2026-11-29T01:00:00.000Z",
  })
  assert.equal(second.conflict, true)
  assert.equal(second.store.memories.length, 2, "neither side of a conflict is deleted")

  const conflicts = findConflicts(second.store, scope)
  assert.equal(conflicts.length, 2)
  assert.deepEqual(conflicts.map((memory) => memory.content).sort(), ["Use bun", "Use npm"])
  assert.ok(conflicts.every((memory) => memory.conflict === true))
})

test("repeating a fact supersedes the older copy without a conflict", () => {
  const scope = resolveRepoScope({ root: "/work/repo", remote: "github.com/acme/repo.git" })
  const first = addMemory(emptyMemoryStore(), {
    kind: "convention",
    scope: scope.key,
    subject: "test-runner",
    content: "Use node --test",
    provenance: provenance(),
    now: NOW,
  })
  const again = addMemory(first.store, {
    kind: "convention",
    scope: scope.key,
    subject: "test-runner",
    content: "Use node --test",
    provenance: provenance({ commit: "def456" }),
    now: "2026-11-29T01:00:00.000Z",
  })

  assert.equal(again.conflict, false)
  const live = again.store.memories.filter((memory) => memory.superseded !== true)
  assert.equal(live.length, 1)
  assert.equal(live[0]!.provenance.commit, "def456")
  assert.equal(findConflicts(again.store, scope).length, 0)
})

test("migration adopts a versioned v0 fixture and preserves its content", () => {
  const scope = "repo:github.com/acme/repo"
  const legacy = [
    {
      kind: "gotcha",
      key: "workspace-trust",
      text: "Trust is per workspace",
      createdAt: "2026-11-01T00:00:00.000Z",
    },
    {
      kind: "command",
      subject: "typecheck",
      content: "bun run typecheck",
      createdAt: "2026-11-02T00:00:00.000Z",
    },
  ]

  const parsed = parseMemoryStore(legacy, { scope, now: NOW })
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.migratedFrom, 0)
  assert.equal(parsed.store.version, MEMORY_SCHEMA_VERSION)
  assert.equal(parsed.store.memories.length, 2)
  assert.deepEqual(
    parsed.store.memories.map((memory) => [memory.kind, memory.subject, memory.content]),
    [
      ["gotcha", "workspace-trust", "Trust is per workspace"],
      ["command", "typecheck", "bun run typecheck"],
    ],
  )
  assert.ok(parsed.store.memories.every((memory) => memory.trust === "unverified"))
  assert.ok(parsed.store.memories.every((memory) => memory.scope === scope))
  // Deterministic ids make a re-migration idempotent.
  const again = parseMemoryStore(legacy, { scope, now: NOW })
  assert.equal(again.ok, true)
  if (again.ok) {
    assert.deepEqual(
      again.store.memories.map((memory) => memory.id),
      parsed.store.memories.map((memory) => memory.id),
    )
  }
})

test("migration refuses what it cannot understand instead of guessing", () => {
  assert.equal(parseMemoryStore({ version: MEMORY_SCHEMA_VERSION + 1, memories: [] }).ok, false)
  assert.equal(parseMemoryStore({ memories: [] }).ok, false)
  assert.equal(parseMemoryStore("nope").ok, false)
  assert.equal(parseMemoryStore([{ kind: "not-a-kind", subject: "s", content: "c" }]).ok, false)

  const unknownKind = parseMemoryStore({
    version: 1,
    memories: [
      { kind: "rumour", scope: "repo:x/y", subject: "s", content: "c", trust: "unverified" },
    ],
  })
  assert.equal(unknownKind.ok, false)
  if (!unknownKind.ok) assert.match(unknownKind.reason, /unknown kind/)

  const badTrust = parseMemoryStore({
    version: 1,
    memories: [
      { kind: "gotcha", scope: "repo:x/y", subject: "s", content: "c", trust: "trusted-ish" },
    ],
  })
  assert.equal(badTrust.ok, false)
})

test("credentials embedded in a remote never reach the scope key or the store", () => {
  const token = "ghp_supersecrettoken"
  const raw = `https://aldrin:${token}@github.com/acme/repo.git`
  assert.equal(normalizeRemoteUrl(raw), "github.com/acme/repo")

  const scope = resolveRepoScope({ root: "/work/repo", remote: raw })
  assert.equal(scope.key, "repo:github.com/acme/repo")
  assert.ok(!scope.key.includes(token))

  const store = seed(scope.key, "release", "Tag from main")
  assert.ok(!JSON.stringify(store).includes(token))
})

test("memory cannot become trusted without evidence", () => {
  const store = seed("repo:github.com/acme/repo", "test-runner", "Use node --test")
  const id = store.memories[0]!.id

  assert.throws(() => setMemoryTrust(store, id, "trusted"), /requires evidence/)
  assert.throws(() => setMemoryTrust(store, id, "trusted", []), /requires evidence/)

  const reviewed = setMemoryTrust(store, id, "reviewed")
  assert.equal(reviewed.memories[0]!.trust, "reviewed")

  const trusted = setMemoryTrust(reviewed, id, "trusted", ["evidence:run-42"])
  assert.equal(trusted.memories[0]!.trust, "trusted")

  // A round-trip through the parser must not launder trust either way.
  const reparsed = parseMemoryStore(trusted)
  assert.equal(reparsed.ok, true)
  if (reparsed.ok) assert.equal(reparsed.store.memories[0]!.trust, "trusted")
  const downgraded = parseMemoryStore({
    version: 1,
    memories: [{ ...store.memories[0], trust: undefined }],
  })
  assert.equal(downgraded.ok, true)
  if (downgraded.ok) assert.equal(downgraded.store.memories[0]!.trust, "unverified")
})

test("the store round-trips on disk with owner-only permissions", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-"))
  try {
    const file = memoryStorePath(root)
    const store = seed("repo:github.com/acme/repo", "test-runner", "Use node --test")
    writeMemoryStore(file, store)

    const loaded = readMemoryStore(file)
    assert.equal(loaded.ok, true)
    if (loaded.ok) assert.deepEqual(loaded.store, store)
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.match(readFileSync(file, "utf8"), /"version": 1/)

    // A missing store is empty, not an error.
    const missing = readMemoryStore(path.join(root, "absent.json"))
    assert.equal(missing.ok, true)
    if (missing.ok) assert.equal(missing.store.memories.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an unreadable store is refused rather than replaced", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-bad-"))
  try {
    const file = path.join(root, "memory.json")
    writeMemoryStore(file, emptyMemoryStore())
    const corrupt = path.join(root, "corrupt.json")
    // Deliberately bypass writeMemoryStore: this fixture is corrupt on purpose.
    writeFileSync(corrupt, "{ not json", "utf8")
    const parsed = readMemoryStore(corrupt)
    assert.equal(parsed.ok, false)
    if (!parsed.ok) assert.match(parsed.reason, /not valid JSON/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
