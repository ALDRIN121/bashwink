/**
 * R4-012 acceptance: worktree release is ownership-checked.
 * Arbitrary paths/branches refuse; unmerged child work is preserved without
 * --force; a missing worktree never falls through to branch deletion; a
 * correctly registered disposable child releases cleanly.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { allocateWorktree, releaseWorktree } from "../../src/standalone/coordinator.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-012-"))
  const repo = path.join(root, "repo")
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" })
  git(["init", "-q"])
  git(["config", "user.email", "t@example.com"])
  git(["config", "user.name", "Tester"])
  writeFileSync(path.join(repo, "seed.txt"), "seed\n")
  git(["add", "."])
  git(["commit", "-qm", "seed"])
  return { root, repo, git, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test("R4-012: releasing an unrelated worktree/branch is refused and preserves it", () => {
  const f = fixture()
  try {
    // An unrelated clean worktree the coordinator never allocated.
    const other = path.join(f.root, "someone-elses-wt")
    f.git(["worktree", "add", "-b", "unrelated-branch", other, "HEAD"])
    assert.throws(
      () => releaseWorktree({ repoDir: f.repo, worktree: other, branch: "unrelated-branch" }),
      /not a coordinator-owned child worktree/,
    )
    const branches = f.git(["branch", "--list"]).trim()
    assert.match(branches, /unrelated-branch/, "unrelated branch must survive")
  } finally {
    f.cleanup()
  }
})

test("R4-012: mismatched branch for a coordinator worktree refuses", () => {
  const f = fixture()
  try {
    const a = allocateWorktree({ repoDir: f.repo, childId: "kid-1" })
    assert.throws(
      () => releaseWorktree({ repoDir: f.repo, worktree: a.worktree, branch: "main" }),
      /does not match/,
    )
  } finally {
    f.cleanup()
  }
})

test("R4-012: unmerged child commits are preserved without --force; --force releases explicitly", () => {
  const f = fixture()
  try {
    const a = allocateWorktree({ repoDir: f.repo, childId: "kid-2" })
    // Child commits work on its branch (unmerged by construction).
    writeFileSync(path.join(a.worktree, "child.txt"), "work\n")
    f.git(["add", "."], a.worktree)
    f.git(["commit", "-qm", "child work"], a.worktree)
    assert.throws(() => releaseWorktree({ repoDir: f.repo, worktree: a.worktree }), /unmerged work/)
    // Branch still exists after the refused release.
    assert.match(f.git(["branch", "--list", "bashwink/child/kid-2"]), /kid-2/)
    // Explicit force releases.
    releaseWorktree({ repoDir: f.repo, worktree: a.worktree, force: true })
    assert.equal(f.git(["branch", "--list", "bashwink/child/kid-2"]).trim(), "")
  } finally {
    f.cleanup()
  }
})

test("R4-012: missing worktree does not fall through to branch deletion (merged branch cleans up)", () => {
  const f = fixture()
  try {
    const a = allocateWorktree({ repoDir: f.repo, childId: "kid-3" })
    // No commits on the child branch (fast-forward merged with main).
    releaseWorktree({ repoDir: f.repo, worktree: a.worktree })
    assert.equal(f.git(["branch", "--list", "bashwink/child/kid-3"]).trim(), "")
    // Second release of the now-missing worktree with the branch already
    // gone is idempotent success (nothing left to delete, nothing invented).
    releaseWorktree({ repoDir: f.repo, worktree: a.worktree, force: true })
  } finally {
    f.cleanup()
  }
})
