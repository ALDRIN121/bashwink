import assert from "node:assert/strict"
import test from "node:test"
import { isLockContentionError } from "../../../bw-evidence/src/file-lock.ts"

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
