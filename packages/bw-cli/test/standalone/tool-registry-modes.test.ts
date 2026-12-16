import assert from "node:assert/strict"
import test from "node:test"
import { effectiveToolDefinitions } from "../../src/standalone/task-loop.ts"

const READ_ONLY = ["list_files", "read_file", "search_code"]
const ALL = ["list_files", "read_file", "search_code", "edit_file", "run_command", "execute_code"]

function names(
  mode: Parameters<typeof effectiveToolDefinitions>[0],
  trusted: boolean,
  unlock = false,
) {
  return effectiveToolDefinitions(mode, trusted, unlock).map((d) => d.name)
}

test("R04: five-mode tool registry — ask is read-only in every trust state", () => {
  for (const trusted of [true, false]) {
    for (const unlock of [true, false]) {
      assert.deepEqual(
        names("ask", trusted, unlock),
        READ_ONLY,
        `ask trusted=${trusted} unlock=${unlock}`,
      )
    }
  }
})

test("R04: five-mode tool registry — trusted workspaces expose all six in action modes", () => {
  for (const mode of ["accept-edits", "smart", "auto", "manual"] as const) {
    assert.deepEqual(names(mode, true), ALL, `mode=${mode} trusted`)
  }
})

test("R04: five-mode tool registry — untrusted workspaces stay read-only without an unlock", () => {
  for (const mode of ["accept-edits", "smart", "auto", "manual"] as const) {
    assert.deepEqual(names(mode, false), READ_ONLY, `mode=${mode} untrusted`)
    // Explicit unlock (user granted trust in this process) exposes all six.
    assert.deepEqual(names(mode, false, true), ALL, `mode=${mode} untrusted+unlock`)
  }
})

test("R04: advertised registry always is a subset of the dispatchable registry", () => {
  for (const mode of ["ask", "accept-edits", "smart", "auto", "manual"] as const) {
    for (const trusted of [true, false]) {
      const advertised = new Set(names(mode, trusted))
      for (const name of advertised) {
        assert.ok(ALL.includes(name), `${name} is not a known tool`)
      }
    }
  }
})
