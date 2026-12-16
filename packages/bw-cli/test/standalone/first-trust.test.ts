import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  canonicalWorkspace,
  loadWorkspacePermissions,
  nextPermissionMode,
  permissionsFilePath,
  setWorkspacePermissionMode,
} from "../../src/standalone/security.ts"

test("T07: a new workspace starts in manual, not accept-edits", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-first-trust-"))
  try {
    const ws = path.join(dir, "ws")
    mkdirSync(ws)
    const state = loadWorkspacePermissions(path.join(dir, "cfg"), ws)
    assert.equal(state.mode, "manual")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("T07: an explicit saved mode is preserved", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-first-trust-"))
  try {
    const ws = path.join(dir, "ws")
    mkdirSync(ws)
    setWorkspacePermissionMode(path.join(dir, "cfg"), ws, "accept-edits")
    const state = loadWorkspacePermissions(path.join(dir, "cfg"), ws)
    assert.equal(state.mode, "accept-edits")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("T07: a legacy implicit accept-edits entry falls back to manual", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-first-trust-"))
  try {
    const ws = path.join(dir, "ws")
    const cfg = path.join(dir, "cfg")
    mkdirSync(ws)
    mkdirSync(cfg)
    const store = {
      version: 1,
      workspaces: {
        [canonicalWorkspace(ws)]: { mode: "accept-edits", rules: [], updatedAt: "" },
      },
    }
    writeFileSync(permissionsFilePath(cfg), JSON.stringify(store))
    const state = loadWorkspacePermissions(cfg, ws)
    assert.equal(state.mode, "manual")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("T07: a legacy explicitly saved accept-edits choice is preserved", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-first-trust-"))
  try {
    const ws = path.join(dir, "ws")
    const cfg = path.join(dir, "cfg")
    mkdirSync(ws)
    mkdirSync(cfg)
    const store = {
      version: 1,
      workspaces: {
        [canonicalWorkspace(ws)]: {
          mode: "accept-edits",
          rules: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }
    writeFileSync(permissionsFilePath(cfg), JSON.stringify(store))
    const state = loadWorkspacePermissions(cfg, ws)
    assert.equal(state.mode, "accept-edits")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("T07: the mode cycle order is unchanged", () => {
  assert.equal(nextPermissionMode("accept-edits"), "smart")
  assert.equal(nextPermissionMode("ask"), "accept-edits")
})
