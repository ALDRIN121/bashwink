/**
 * Programs that PATH finds through a link. rustup, Volta and BusyBox choose what to be from the
 * name they were started under, and Python looks for its virtual environment beside that name.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { createBoundaryContext, grantWorkspaceTrust } from "../../src/standalone/security.ts"
import {
  executePreparedCommand,
  prepareRunCommand,
  programToStart,
} from "../../src/standalone/tools.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: "2026-12-30T00:00:00.000Z",
}
const posixOnly = { skip: process.platform === "win32" ? "links need rights on Windows" : false }

function fixture(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bw-linked-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = path.join(root, "workspace")
  const bin = path.join(root, "bin")
  mkdirSync(workspace)
  mkdirSync(bin)
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, workspace, "tester")
  const env = (first: string): NodeJS.ProcessEnv => ({
    ...process.env,
    PATH: `${first}${path.delimiter}${process.env.PATH}`,
  })
  const prepare = (first: string, command: string, args: string[], extra = {}) => {
    const boundary = { ...createBoundaryContext(workspace, dirs, config), ...extra }
    return prepareRunCommand(boundary, { command, args }, env(first))
  }
  const run = async (first: string, command: string, args: string[]) => {
    const prepared = prepare(first, command, args)
    assert.ok(prepared.ok, prepared.ok ? "" : prepared.reason)
    return await executePreparedCommand(prepared.prepared, config, {
      timeoutMs: 20_000,
      baseEnv: env(first),
    })
  }
  return { root, workspace, bin, prepare, run }
}

test(
  "a program reached through a link keeps the name it was started under",
  posixOnly,
  async (t) => {
    const f = fixture(t)
    // As rustup does: one real file, reached as `cargo`. Node reports the name in `process.argv0`.
    symlinkSync(process.execPath, path.join(f.bin, "cargo"))
    writeFileSync(path.join(f.workspace, "name.cjs"), "console.log(process.argv0)\n")
    const result = await f.run(f.bin, "cargo", ["name.cjs"])
    assert.equal(result.exitCode, 0, result.output)
    assert.equal(result.output.trim(), path.join(f.bin, "cargo"))
  },
)

test("the policy and the contract still see the real file behind the link", posixOnly, (t) => {
  const f = fixture(t)
  const target = path.join(f.root, "real-tool")
  writeFileSync(target, "#!/bin/sh\n", { mode: 0o755 })
  symlinkSync(target, path.join(f.bin, "alias-tool"))
  const prepared = f.prepare(f.bin, "alias-tool", [])
  assert.ok(prepared.ok)
  assert.equal(prepared.prepared.resolvedExecutable, target)
  assert.equal(prepared.prepared.invokedAs, path.join(f.bin, "alias-tool"))
  assert.equal(f.prepare(f.bin, "alias-tool", [], { forbiddenCommands: ["real-tool"] }).ok, false)
})

test("changing the link after approval does not change what runs", posixOnly, async (t) => {
  const f = fixture(t)
  for (const name of ["first", "second"]) {
    writeFileSync(path.join(f.root, name), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 })
  }
  const link = path.join(f.bin, "tool")
  symlinkSync(path.join(f.root, "first"), link)
  const prepared = f.prepare(f.bin, "tool", [])
  assert.ok(prepared.ok)
  rmSync(link)
  symlinkSync(path.join(f.root, "second"), link)
  const result = await executePreparedCommand(prepared.prepared, config, { timeoutMs: 20_000 })
  assert.equal(result.output.trim(), "first")
})

test("python in a virtual environment uses that environment", posixOnly, async (t) => {
  const f = fixture(t)
  const venv = path.join(f.root, "venv")
  const made = spawnSync("python3", ["-m", "venv", "--without-pip", venv], { encoding: "utf8" })
  if (made.status !== 0) return t.skip("python3 with venv is not available")
  writeFileSync(path.join(f.workspace, "prefix.py"), "import sys\nprint(sys.prefix)\n")
  const result = await f.run(path.join(venv, "bin"), "python", ["prefix.py"])
  assert.equal(result.exitCode, 0, result.output)
  assert.equal(realpathSync(result.output.trim()), realpathSync(venv))
})

test("only macOS starts the link itself, and only one in a virtual environment", posixOnly, (t) => {
  const f = fixture(t)
  const real = path.join(f.root, "real-python")
  const other = path.join(f.root, "other-python")
  for (const file of [real, other]) writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 })
  const link = path.join(f.bin, "python")
  symlinkSync(real, link)
  const prepared = f.prepare(f.bin, "python", [])
  assert.ok(prepared.ok)
  assert.equal(programToStart(prepared.prepared, "darwin"), real, "no virtual environment")
  writeFileSync(path.join(f.root, "pyvenv.cfg"), "")
  assert.equal(programToStart(prepared.prepared, "darwin"), link)
  assert.equal(programToStart(prepared.prepared, "linux"), real)
  rmSync(link)
  assert.equal(programToStart(prepared.prepared, "darwin"), real, "the link is gone")
  symlinkSync(other, link)
  assert.equal(programToStart(prepared.prepared, "darwin"), real, "the link leads elsewhere now")
})
