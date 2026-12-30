/** A contract's allowed commands name programs, and a workspace file with the same name is not one. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { prepareRunCommand } from "../../src/standalone/tools.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: "2026-12-30T00:00:00.000Z",
}
const SUFFIX = process.platform === "win32" ? ".cmd" : ""

test("allowedCommands: a name means the program on PATH, a path means that file", (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-allowed-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = path.join(root, "workspace")
  const bin = path.join(root, "bin")
  const program = (file: string) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file + SUFFIX, SUFFIX ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 })
  }
  program(path.join(bin, "npm"))
  program(path.join(bin, "other"))
  program(path.join(workspace, "tools", "npm"))
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, workspace, "tester")
  const env = { ...process.env, PATH: bin }
  const allowed = (allowedCommands: string[], command: string) =>
    prepareRunCommand(
      { ...createBoundaryContext(workspace, dirs, config), allowedCommands },
      { command, args: ["test"] },
      env,
    ).ok

  assert.equal(allowed(["npm"], "npm"), true, "the installed program by name")
  assert.equal(allowed(["npm"], path.join(bin, "npm")), true, "the installed program by path")
  assert.equal(allowed([path.join(bin, "npm")], "npm"), true, "an entry that is a full path")
  assert.equal(allowed(["npm"], "./tools/npm"), false, "a workspace script of the same name")
  assert.equal(allowed([path.join(bin, "npm")], "./tools/npm"), false, "same name, other path")
  assert.equal(allowed(["./tools/npm"], "./tools/npm"), true, "a workspace script by its path")
  assert.equal(allowed(["./tools/npm"], "npm"), false, "that path does not allow the program")
  assert.equal(allowed(["npm"], "other"), false, "a different program")
  const runtime = path.basename(process.execPath).replace(/\.exe$/i, "")
  assert.equal(allowed([runtime], process.execPath), true, "the runtime that runs Bashwink")
})
