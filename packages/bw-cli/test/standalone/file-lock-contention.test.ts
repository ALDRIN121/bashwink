import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { isLockContentionError, replaceFileSync } from "../../../bw-evidence/src/file-lock.ts"

const err = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })

test("W9: EEXIST is contention on every platform", () => {
  assert.equal(isLockContentionError(err("EEXIST")), true)
})

test("W9: Windows delete-race codes are contention only on win32", () => {
  const expected = process.platform === "win32"
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    assert.equal(isLockContentionError(err(code)), expected, code)
  }
})

test("W9: genuine open errors are never contention", () => {
  for (const code of ["ENOENT", "EISDIR", "ENOTDIR", "EROFS", "EMFILE", "EINVAL"]) {
    assert.equal(isLockContentionError(err(code)), false, code)
  }
  assert.equal(isLockContentionError(undefined), false)
  assert.equal(isLockContentionError(new Error("plain")), false)
})

test("replacing a file waits for a reader on Windows instead of failing", () => {
  const isBusy = (error: unknown) => (error as NodeJS.ErrnoException).code === "EPERM"
  let calls = 0
  const busyFor = (times: number) => () => {
    calls += 1
    if (calls <= times) throw err("EPERM")
  }
  replaceFileSync("a", "b", { rename: busyFor(3), isBusy })
  assert.equal(calls, 4)

  calls = 0
  const busy = { rename: busyFor(Infinity), isBusy, timeoutMs: 30 }
  assert.throws(() => replaceFileSync("a", "b", busy), { code: "EPERM" })
  assert.ok(calls > 1, "it retried before it gave up")

  calls = 0
  const missing = () => {
    calls += 1
    throw err("ENOENT")
  }
  assert.throws(() => replaceFileSync("a", "b", { rename: missing, isBusy }), { code: "ENOENT" })
  assert.equal(calls, 1, "any other error is thrown at once")
})

test(
  "a real reader on Windows only delays the replacement",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bw-replace-"))
    try {
      const target = path.join(dir, "index.json")
      writeFileSync(target, "old")
      writeFileSync(`${target}.tmp`, "new")
      const reader = spawn(process.execPath, [
        "-e",
        `const fs = require("node:fs"); const fd = fs.openSync(${JSON.stringify(target)}, "r");
       console.log("open"); setTimeout(() => fs.closeSync(fd), 300)`,
      ])
      await once(reader.stdout, "data")
      let attempts = 0
      const rename = (from: string, to: string) => {
        attempts += 1
        renameSync(from, to)
      }
      replaceFileSync(`${target}.tmp`, target, { rename })
      assert.ok(attempts > 1, "Windows refused the rename while the file was open")
      assert.equal(readFileSync(target, "utf8"), "new")
      if (reader.exitCode === null) await once(reader, "exit")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
