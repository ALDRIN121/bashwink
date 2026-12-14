import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  createStandaloneContract,
  renderContractSummary,
} from "../../src/standalone/contract-store.ts"

test("an unbound requirement is visible in the contract summary", () => {
  const root = mkdtempSync(path.join(tmpdir(), "bw-unbound-"))
  try {
    const workspace = path.join(root, "repo")
    mkdirSync(workspace)
    const contract = createStandaloneContract(path.join(root, "data"), workspace, {
      objective: "Check behavior",
      allowedPaths: ["src"],
      criteria: [{ id: "feature", statement: "Works" }],
    })
    assert.match(renderContractSummary(contract), /feature.*no verification command/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
