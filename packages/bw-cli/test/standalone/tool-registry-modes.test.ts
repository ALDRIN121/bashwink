import assert from "node:assert/strict"
import test from "node:test"
import { effectiveToolDefinitions } from "../../src/standalone/task-loop.ts"

const READ_ONLY = ["list_files", "read_file", "search_code"]
// Action-mode set: the five core tools always; execute_code only on hosts
// where the isolation runtime is available (gatedToolDefinitions drops it
// elsewhere), so action modes are compared against the manual/trusted set.
const CORE_ACTION = ["list_files", "read_file", "search_code", "edit_file", "run_command"]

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

test("R04: five-mode tool registry — trusted workspaces expose the action set in every action mode", () => {
  const actionSet = names("manual", true)
  for (const core of CORE_ACTION) assert.ok(actionSet.includes(core), `action set missing ${core}`)
  for (const mode of ["accept-edits", "smart", "auto", "manual"] as const) {
    assert.deepEqual(names(mode, true), actionSet, `mode=${mode} trusted`)
  }
})

test("R04: five-mode tool registry — untrusted workspaces stay read-only without an unlock", () => {
  for (const mode of ["accept-edits", "smart", "auto", "manual"] as const) {
    assert.deepEqual(names(mode, false), READ_ONLY, `mode=${mode} untrusted`)
    // Explicit unlock (user granted trust in this process) exposes the full action set.
    assert.deepEqual(
      names(mode, false, true),
      names("manual", true),
      `mode=${mode} untrusted+unlock`,
    )
  }
})

test("R04: advertised registry always is a subset of the dispatchable registry", () => {
  for (const mode of ["ask", "accept-edits", "smart", "auto", "manual"] as const) {
    for (const trusted of [true, false]) {
      const advertised = new Set(names(mode, trusted))
      for (const name of advertised) {
        assert.ok(
          CORE_ACTION.includes(name) || name === "execute_code",
          `${name} is not a known tool`,
        )
      }
    }
  }
})
