import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { MemoryStore, resolveMemoryScope } from "../../src/standalone/memory-store.ts"

// MemoryStore enforces POSIX directory/file modes (0o700/0o600, symlink and hardlink
// refusal) that Windows cannot represent; upstream memory tests use the in-memory store
// there. Skip rather than weaken the product check.
const posixOnly: { skip: boolean } = { skip: process.platform === "win32" }

test("refuses a database symlink without modifying its target", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-link-"))
  try {
    const dir = path.join(root, "private")
    mkdirSync(dir, { mode: 0o700 })
    const target = path.join(root, "unrelated")
    writeFileSync(target, "keep this file", { mode: 0o644 })
    const originalMode = statSync(target).mode
    const file = path.join(dir, "memory.sqlite")
    symlinkSync(target, file)
    assert.throws(() => {
      const store = new MemoryStore(file)
      store.close()
    }, /regular file|symlink/i)
    assert.equal(readFileSync(target, "utf8"), "keep this file")
    assert.equal(statSync(target).mode, originalMode)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("refuses a symlink as the memory directory", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-dir-link-"))
  try {
    const target = path.join(root, "target")
    mkdirSync(target, { mode: 0o700 })
    const link = path.join(root, "private")
    symlinkSync(target, link, "dir")
    assert.throws(() => {
      const store = new MemoryStore(path.join(link, "memory.sqlite"))
      store.close()
    }, /directory|symlink/i)
    assert.throws(() => statSync(path.join(target, "memory.sqlite")), /ENOENT/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("refuses a hard-linked database without modifying the other name", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-hardlink-"))
  try {
    const dir = path.join(root, "private")
    mkdirSync(dir, { mode: 0o700 })
    const target = path.join(root, "unrelated")
    writeFileSync(target, "keep this file", { mode: 0o644 })
    const originalMode = statSync(target).mode
    const file = path.join(dir, "memory.sqlite")
    linkSync(target, file)
    assert.throws(() => {
      const store = new MemoryStore(file)
      store.close()
    }, /link/i)
    assert.equal(readFileSync(target, "utf8"), "keep this file")
    assert.equal(statSync(target).mode, originalMode)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}

test(
  "repository identity follows renames and linked worktrees but isolates clones",
  posixOnly,
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-memory-"))
    try {
      const repo = path.join(root, "repo")
      mkdirSync(repo)
      git(repo, "init", "-q")
      git(
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "initial",
      )
      const clone = path.join(root, "clone")
      git(root, "clone", "-q", repo, clone)
      const worktree = path.join(root, "worktree")
      git(repo, "worktree", "add", "-q", "--detach", worktree)
      const original = resolveMemoryScope(repo)
      assert.equal(resolveMemoryScope(worktree), original)
      assert.notEqual(resolveMemoryScope(clone), original)
      const renamed = path.join(root, "renamed")
      renameSync(repo, renamed)
      assert.equal(resolveMemoryScope(renamed), original)
      assert.throws(() => resolveMemoryScope(root), /Git repository/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test(
  "candidates retain provenance and conflicting facts without crossing repository scopes",
  posixOnly,
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-memory-"))
    try {
      const store = new MemoryStore(path.join(root, "private", "memory.sqlite"))
      store.addCandidate({
        scope: "repo-a",
        kind: "fact",
        key: "test-command",
        value: "npm test",
        source: "run-1",
      })
      store.addCandidate({
        scope: "repo-a",
        kind: "fact",
        key: "test-command",
        value: "bun test",
        source: "run-2",
      })
      assert.deepEqual(
        store.listCandidates("repo-a").map((x) => [x.value, x.source, x.status]),
        [
          ["npm test", "run-1", "candidate"],
          ["bun test", "run-2", "candidate"],
        ],
      )
      assert.deepEqual(store.listCandidates("repo-b"), [])
      assert.throws(
        () =>
          store.addCandidate({ scope: "repo-a", kind: "fact", key: "x", value: "x", source: "" }),
        /source/,
      )
      store.close()
      assert.equal(statSync(path.join(root, "private")).mode & 0o077, 0)
      assert.equal(statSync(path.join(root, "private", "memory.sqlite")).mode & 0o077, 0)
      const reopened = new MemoryStore(path.join(root, "private", "memory.sqlite"))
      assert.equal(reopened.listCandidates("repo-a").length, 2)
      reopened.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test("newer schema is refused without changing its version", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-"))
  try {
    const file = path.join(root, "memory.sqlite")
    const db = new DatabaseSync(file)
    db.exec("PRAGMA user_version = 99")
    db.close()
    assert.throws(() => new MemoryStore(file), /newer/)
    const check = new DatabaseSync(file)
    assert.equal(
      (check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      99,
    )
    check.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("repository identity does not transfer when a Git directory is copied", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-copy-"))
  try {
    const repo = path.join(root, "repo")
    mkdirSync(repo)
    git(repo, "init", "-q")
    const before = resolveMemoryScope(repo)
    const copy = path.join(root, "copy")
    cpSync(repo, copy, { recursive: true })
    assert.notEqual(resolveMemoryScope(copy), before)
    assert.equal(resolveMemoryScope(repo), before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("approval requires attribution and refuses conflicting approved candidates", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-review-"))
  try {
    const store = new MemoryStore(path.join(root, "private", "memory.sqlite"))
    const one = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "npm test",
      source: "run-1",
    })
    const two = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "bun test",
      source: "run-2",
    })
    assert.throws(() => store.approveCandidate("a", one, ""), /reviewer/)
    store.approveCandidate("a", one, "alice")
    assert.throws(() => store.approveCandidate("a", two, "alice"), /conflict/)
    assert.throws(() => store.approveCandidate("b", two, "alice"), /not found/)
    assert.deepEqual(
      store.listCandidates("a").map((x) => x.status),
      ["approved", "candidate"],
    )
    store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("version 1 databases migrate without losing candidates", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-migrate-"))
  try {
    const file = path.join(root, "memory.sqlite")
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE candidates (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'candidate', created_at TEXT NOT NULL);
      CREATE INDEX candidates_scope ON candidates(scope);
      INSERT INTO candidates VALUES (1, 'a', 'fact', 'test', 'npm test', 'run-1', 'candidate', '2026-01-01');
      PRAGMA user_version = 1;`)
    db.close()
    const store = new MemoryStore(file)
    store.approveCandidate("a", 1, "alice")
    assert.equal(store.listCandidates("a")[0]?.status, "approved")
    store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("reject and supersede preserve review history and enforce scope", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-lifecycle-"))
  try {
    const store = new MemoryStore(path.join(root, "private", "memory.sqlite"))
    const old = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "npm test",
      source: "run-1",
    })
    const next = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "bun test",
      source: "run-2",
    })
    const denied = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "guess",
      source: "run-3",
    })
    store.approveCandidate("a", old, "alice")
    assert.throws(() => store.supersedeCandidate("b", old, next, "alice", "changed"), /not found/)
    assert.throws(() => store.supersedeCandidate("a", old, next, "alice", ""), /reason/)
    store.supersedeCandidate("a", old, next, "alice", "verified change")
    store.rejectCandidate("a", denied, "alice", "unsupported")
    assert.deepEqual(
      store.listCandidates("a").map((x) => x.status),
      ["superseded", "approved", "rejected"],
    )
    assert.throws(() => store.approveCandidate("a", denied, "alice"), /not a candidate/)
    store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("expired candidates cannot be approved and expiry remains scoped", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-expiry-"))
  try {
    const store = new MemoryStore(path.join(root, "private", "memory.sqlite"))
    const expired = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "a",
      value: "old",
      source: "run",
      expiresAt: "2000-01-01T00:00:00.000Z",
    })
    const other = store.addCandidate({
      scope: "b",
      kind: "fact",
      key: "b",
      value: "old",
      source: "run",
      expiresAt: "2000-01-01T00:00:00.000Z",
    })
    assert.throws(() => store.approveCandidate("a", expired, "alice"), /expired/)
    assert.equal(store.expireDue("a"), 1)
    assert.equal(store.listCandidates("a")[0]?.status, "expired")
    assert.equal(store.listCandidates("b")[0]?.status, "candidate")
    assert.throws(
      () =>
        store.addCandidate({
          scope: "a",
          kind: "fact",
          key: "x",
          value: "x",
          source: "run",
          expiresAt: "tomorrow",
        }),
      /expiry/,
    )
    assert.equal(other > 0, true)
    store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("review events persist across reopening and reject mutation", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-history-"))
  try {
    const file = path.join(root, "private", "memory.sqlite")
    const store = new MemoryStore(file)
    const one = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "old",
      source: "run-1",
    })
    const two = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "new",
      source: "run-2",
    })
    store.approveCandidate("a", one, "alice")
    store.supersedeCandidate("a", one, two, "bob", "change")
    assert.deepEqual(
      store.reviewHistory("a").map((x) => [x.action, x.reviewer]),
      [
        ["approved", "alice"],
        ["superseded", "bob"],
        ["approved", "bob"],
      ],
    )
    assert.deepEqual(store.reviewHistory("b"), [])
    store.close()
    const db = new DatabaseSync(file)
    assert.throws(() => db.exec("UPDATE review_events SET reviewer = 'mallory'"), /immutable/)
    assert.throws(() => db.exec("DELETE FROM review_events"), /immutable/)
    db.close()
    const reopened = new MemoryStore(file)
    assert.equal(reopened.reviewHistory("a").length, 3)
    reopened.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("review state rolls back if event persistence fails", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-atomic-"))
  try {
    const file = path.join(root, "private", "memory.sqlite")
    const store = new MemoryStore(file)
    const id = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "x",
      source: "run",
    })
    const db = new DatabaseSync(file)
    db.exec(
      "CREATE TRIGGER reject_audit_insert BEFORE INSERT ON review_events BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    )
    db.close()
    assert.throws(() => store.approveCandidate("a", id, "alice"), /test failure/)
    assert.equal(store.listCandidates("a")[0]?.status, "candidate")
    assert.deepEqual(store.reviewHistory("a"), [])
    store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("version 3 migration keeps records without fabricating past review events", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-v3-"))
  try {
    const file = path.join(root, "private", "memory.sqlite")
    const store = new MemoryStore(file)
    const id = store.addCandidate({
      scope: "a",
      kind: "fact",
      key: "test",
      value: "x",
      source: "run",
    })
    store.approveCandidate("a", id, "alice")
    store.close()
    const db = new DatabaseSync(file)
    db.exec(`DROP TRIGGER record_memory_review; DROP TRIGGER protect_review_update; DROP TRIGGER protect_review_delete;
      DROP TABLE review_events; ALTER TABLE candidates DROP COLUMN expires_at; PRAGMA user_version = 3;`)
    db.close()
    const migrated = new MemoryStore(file)
    assert.equal(migrated.listCandidates("a")[0]?.status, "approved")
    assert.deepEqual(migrated.reviewHistory("a"), [])
    migrated.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("inherited Git environment cannot redirect repository scope", posixOnly, () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-memory-env-"))
  const saved = { ...process.env }
  try {
    const first = path.join(root, "first"),
      second = path.join(root, "second")
    mkdirSync(first)
    mkdirSync(second)
    git(first, "init", "-q")
    git(second, "init", "-q")
    const expected = resolveMemoryScope(first)
    process.env.GIT_DIR = path.join(second, ".git")
    process.env.GIT_WORK_TREE = second
    process.env.GIT_COMMON_DIR = path.join(second, ".git")
    assert.equal(resolveMemoryScope(first), expected)
  } finally {
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(root, { recursive: true, force: true })
  }
})
