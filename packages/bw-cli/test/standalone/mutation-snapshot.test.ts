import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  captureWorkspaceMutationSnapshot,
  diffWorkspaceMutationSnapshots,
} from "../../src/standalone/task-loop.ts"

function withWorkspace(fn: (workspace: string) => void): void {
  const workspace = mkdtempSync(path.join(tmpdir(), "bw-snapshot-"))
  try {
    mkdirSync(path.join(workspace, ".git"))
    writeFileSync(path.join(workspace, "a.txt"), "original\n", "utf8")
    writeFileSync(path.join(workspace, "b.txt"), "one\n", "utf8")
    fn(workspace)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

/** Stands in for a `git status` that is killed at its time limit. */
function gitTimesOut(): undefined {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
  return undefined
}

const gitListsBoth = (): string => " M a.txt\0?? b.txt\0"
const gitListsNothing = (): string => ""

test("a slow git status does not empty the file scan that replaces it", () => {
  withWorkspace((workspace) => {
    const snapshot = captureWorkspaceMutationSnapshot(workspace, { gitStatus: gitTimesOut })
    assert.equal(snapshot.mode, "fs")
    assert.equal(snapshot.complete, true)
    assert.deepEqual([...snapshot.files.keys()].sort(), ["a.txt", "b.txt"])
  })
})

test("an untouched file is not reported when either git status is slow", () => {
  withWorkspace((workspace) => {
    const slowBefore = captureWorkspaceMutationSnapshot(workspace, { gitStatus: gitTimesOut })
    const after = captureWorkspaceMutationSnapshot(workspace, {
      mode: slowBefore.mode,
      gitStatus: gitListsBoth,
    })
    assert.equal(after.mode, "fs")
    assert.deepEqual(diffWorkspaceMutationSnapshots(slowBefore, after), {
      mutatedFiles: [],
      partial: false,
    })

    const before = captureWorkspaceMutationSnapshot(workspace, { gitStatus: gitListsNothing })
    const slowAfter = captureWorkspaceMutationSnapshot(workspace, {
      mode: before.mode,
      gitStatus: gitTimesOut,
    })
    assert.deepEqual(diffWorkspaceMutationSnapshots(before, slowAfter), {
      mutatedFiles: [],
      partial: true,
    })
  })
})

test("a real edit is still reported when git status is slow", () => {
  withWorkspace((workspace) => {
    const slowBefore = captureWorkspaceMutationSnapshot(workspace, { gitStatus: gitTimesOut })
    const before = captureWorkspaceMutationSnapshot(workspace, { gitStatus: gitListsBoth })
    writeFileSync(path.join(workspace, "b.txt"), "two\n", "utf8")
    writeFileSync(path.join(workspace, "c.txt"), "new\n", "utf8")

    const after = captureWorkspaceMutationSnapshot(workspace, { mode: slowBefore.mode })
    assert.deepEqual(diffWorkspaceMutationSnapshots(slowBefore, after), {
      mutatedFiles: ["b.txt", "c.txt"],
      partial: false,
    })

    // Git answered before the command but not after it: b.txt is in both snapshots, while c.txt
    // cannot be told apart from an older clean file, so the result says it is incomplete.
    const slowAfter = captureWorkspaceMutationSnapshot(workspace, {
      mode: before.mode,
      gitStatus: gitTimesOut,
    })
    assert.deepEqual(diffWorkspaceMutationSnapshots(before, slowAfter), {
      mutatedFiles: ["b.txt"],
      partial: true,
    })
  })
})

test("a listing that was cut short never makes a file look changed", () => {
  const entry = "file:9:abc"
  const full = {
    mode: "fs" as const,
    partial: false,
    complete: true,
    files: new Map([
      ["a.txt", entry],
      ["b.txt", entry],
    ]),
  }
  const cut = {
    mode: "fs" as const,
    partial: true,
    complete: false,
    files: new Map([["a.txt", "file:9:def"]]),
  }
  for (const [before, after] of [
    [full, cut],
    [cut, full],
  ] as const) {
    assert.deepEqual(diffWorkspaceMutationSnapshots(before, after), {
      mutatedFiles: ["a.txt"],
      partial: true,
    })
  }
})
