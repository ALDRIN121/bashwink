/** Local memory storage for BW-021. Internal review API only; no prompt retrieval. */
import { spawnSync } from "node:child_process"
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export interface MemoryCandidate {
  scope: string
  kind: "fact" | "procedure" | "preference" | "failure"
  key: string
  value: string
  source: string
  expiresAt?: string
}

/** Local identity, shared by linked worktrees. A filesystem copy is a separate repository. */
export function resolveMemoryScope(workspace: string): string {
  // Inherited Git overrides must not redirect the scope away from the requested workspace.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  )
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: workspace,
    env,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 16_384,
  })
  if (result.status !== 0 || !result.stdout.trim())
    throw new Error("Workspace must be a Git repository")
  const stat = statSync(realpathSync(result.stdout.trim()), { bigint: true })
  return `git:${stat.dev}:${stat.ino}`
}

export class MemoryStore {
  private readonly db: DatabaseSync

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    // Refuse an insecure existing directory instead of changing permissions on user data.
    const directory = lstatSync(path.dirname(file))
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())
    )
      throw new Error("Memory directory must be private and owned by the current user")
    // Check before opening to avoid following links or opening special files. The private
    // directory is trusted against concurrent changes by other processes of the same user.
    try {
      const existing = lstatSync(file)
      if (!existing.isFile())
        throw new Error("Memory database must be a regular file, not a symlink")
      if (existing.nlink !== 1) throw new Error("Memory database must not have multiple links")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const fd = openSync(
      file,
      constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    try {
      const opened = fstatSync(fd)
      if (
        !opened.isFile() ||
        opened.nlink !== 1 ||
        (process.getuid && opened.uid !== process.getuid())
      ) {
        throw new Error(
          "Memory database must be a private, owned regular file without multiple links",
        )
      }
      fchmodSync(fd, 0o600)
    } finally {
      closeSync(fd)
    }
    this.db = new DatabaseSync(file)
    try {
      const version = Number(this.db.prepare("PRAGMA user_version").get()?.["user_version"])
      if (version > 4) throw new Error(`Memory schema ${version} is newer than supported version 4`)
      if (version === 0) {
        this.db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE candidates (
            id INTEGER PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
            key TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'candidate', created_at TEXT NOT NULL
          );
          CREATE INDEX candidates_scope ON candidates(scope);
          PRAGMA user_version = 1;
          COMMIT;`)
      }
      if (version <= 1) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE candidates ADD COLUMN reviewed_by TEXT;
          ALTER TABLE candidates ADD COLUMN reviewed_at TEXT;
          PRAGMA user_version = 2;
          COMMIT;`)
      }
      if (version <= 2) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE candidates ADD COLUMN review_reason TEXT;
          ALTER TABLE candidates ADD COLUMN superseded_by INTEGER;
          PRAGMA user_version = 3;
          COMMIT;`)
      }
      if (version <= 3) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE candidates ADD COLUMN expires_at TEXT;
          CREATE TABLE review_events (
            id INTEGER PRIMARY KEY, scope TEXT NOT NULL, candidate_id INTEGER NOT NULL,
            action TEXT NOT NULL, reviewer TEXT NOT NULL, reason TEXT, occurred_at TEXT NOT NULL,
            superseded_by INTEGER
          );
          CREATE TRIGGER record_memory_review AFTER UPDATE OF status ON candidates
          WHEN OLD.status <> NEW.status BEGIN
            INSERT INTO review_events(scope, candidate_id, action, reviewer, reason, occurred_at, superseded_by)
            VALUES(NEW.scope, NEW.id, NEW.status, NEW.reviewed_by, NEW.review_reason, NEW.reviewed_at, NEW.superseded_by);
          END;
          CREATE TRIGGER protect_review_update BEFORE UPDATE ON review_events BEGIN
            SELECT RAISE(ABORT, 'review events are immutable');
          END;
          CREATE TRIGGER protect_review_delete BEFORE DELETE ON review_events BEGIN
            SELECT RAISE(ABORT, 'review events are immutable');
          END;
          PRAGMA user_version = 4;
          COMMIT;`)
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  addCandidate(candidate: MemoryCandidate): number {
    for (const field of ["scope", "kind", "key", "value", "source"] as const) {
      if (typeof candidate[field] !== "string" || !candidate[field].trim())
        throw new Error(`Memory ${field} is required`)
    }
    if (!["fact", "procedure", "preference", "failure"].includes(candidate.kind))
      throw new Error("Invalid memory kind")
    if (candidate.expiresAt !== undefined) {
      const date = new Date(candidate.expiresAt)
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== candidate.expiresAt)
        throw new Error("Invalid memory expiry; use an ISO UTC timestamp")
    }
    const result = this.db
      .prepare(
        "INSERT INTO candidates (scope, kind, key, value, source, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        candidate.scope,
        candidate.kind,
        candidate.key,
        candidate.value,
        candidate.source,
        new Date().toISOString(),
        candidate.expiresAt ?? null,
      )
    return Number(result.lastInsertRowid)
  }

  approveCandidate(scope: string, id: number, reviewer: string): void {
    if (!reviewer.trim()) throw new Error("Memory reviewer is required")
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid memory id")
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const row = this.db
        .prepare(
          "SELECT kind, key, value, status, expires_at FROM candidates WHERE scope = ? AND id = ?",
        )
        .get(scope, id)
      if (!row) throw new Error("Memory candidate not found")
      if (row.status !== "candidate") throw new Error("Memory is not a candidate")
      if (row.expires_at !== null && String(row.expires_at) <= new Date().toISOString())
        throw new Error("Memory candidate has expired")
      const conflict = this.db
        .prepare(
          "SELECT id FROM candidates WHERE scope = ? AND kind = ? AND key = ? AND status = 'approved' AND value <> ? LIMIT 1",
        )
        .get(scope, row.kind!, row.key!, row.value!)
      if (conflict) throw new Error("Memory conflict requires explicit resolution")
      this.db
        .prepare(
          "UPDATE candidates SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ? AND scope = ?",
        )
        .run(reviewer.trim(), new Date().toISOString(), id, scope)
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  rejectCandidate(scope: string, id: number, reviewer: string, reason: string): void {
    if (!reviewer.trim()) throw new Error("Memory reviewer is required")
    if (!reason.trim()) throw new Error("Memory review reason is required")
    const result = this.db
      .prepare(
        "UPDATE candidates SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, review_reason = ? WHERE scope = ? AND id = ? AND status = 'candidate'",
      )
      .run(reviewer.trim(), new Date().toISOString(), reason.trim(), scope, id)
    if (result.changes !== 1) throw new Error("Memory candidate not found or not a candidate")
  }

  supersedeCandidate(
    scope: string,
    oldId: number,
    newId: number,
    reviewer: string,
    reason: string,
  ): void {
    if (!reviewer.trim()) throw new Error("Memory reviewer is required")
    if (!reason.trim()) throw new Error("Memory review reason is required")
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const old = this.db
        .prepare("SELECT kind, key, status, expires_at FROM candidates WHERE scope = ? AND id = ?")
        .get(scope, oldId)
      const next = this.db
        .prepare(
          "SELECT kind, key, value, status, expires_at FROM candidates WHERE scope = ? AND id = ?",
        )
        .get(scope, newId)
      if (!old || !next) throw new Error("Memory candidate not found")
      if (
        old.status !== "approved" ||
        next.status !== "candidate" ||
        old.kind !== next.kind ||
        old.key !== next.key
      )
        throw new Error("Invalid supersession")
      if (
        (old.expires_at !== null && String(old.expires_at) <= new Date().toISOString()) ||
        (next.expires_at !== null && String(next.expires_at) <= new Date().toISOString())
      )
        throw new Error("Memory candidate has expired")
      const conflict = this.db
        .prepare(
          "SELECT id FROM candidates WHERE scope = ? AND kind = ? AND key = ? AND status = 'approved' AND id <> ? AND value <> ? LIMIT 1",
        )
        .get(scope, next.kind!, next.key!, oldId, next.value!)
      if (conflict) throw new Error("Memory conflict requires explicit resolution")
      const now = new Date().toISOString()
      this.db
        .prepare(
          "UPDATE candidates SET status = 'superseded', reviewed_by = ?, reviewed_at = ?, review_reason = ?, superseded_by = ? WHERE id = ? AND scope = ?",
        )
        .run(reviewer.trim(), now, reason.trim(), newId, oldId, scope)
      this.db
        .prepare(
          "UPDATE candidates SET status = 'approved', reviewed_by = ?, reviewed_at = ?, review_reason = ? WHERE id = ? AND scope = ?",
        )
        .run(reviewer.trim(), now, reason.trim(), newId, scope)
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  expireDue(scope: string): number {
    if (!scope.trim()) throw new Error("Memory scope is required")
    const now = new Date().toISOString()
    const result = this.db
      .prepare(
        "UPDATE candidates SET status = 'expired', reviewed_by = 'system', reviewed_at = ?, review_reason = 'expiry' WHERE scope = ? AND status IN ('candidate', 'approved') AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .run(now, scope, now)
    return Number(result.changes)
  }

  reviewHistory(scope: string): Array<{
    candidateId: number
    action: string
    reviewer: string
    reason: string | null
    occurredAt: string
  }> {
    return this.db
      .prepare(
        "SELECT candidate_id AS candidateId, action, reviewer, reason, occurred_at AS occurredAt FROM review_events WHERE scope = ? ORDER BY id",
      )
      .all(scope) as unknown as Array<{
      candidateId: number
      action: string
      reviewer: string
      reason: string | null
      occurredAt: string
    }>
  }

  listCandidates(scope: string): Array<MemoryCandidate & { status: string }> {
    return this.db
      .prepare(
        "SELECT scope, kind, key, value, source, status FROM candidates WHERE scope = ? ORDER BY id",
      )
      .all(scope) as unknown as Array<MemoryCandidate & { status: string }>
  }

  close(): void {
    this.db.close()
  }
}
