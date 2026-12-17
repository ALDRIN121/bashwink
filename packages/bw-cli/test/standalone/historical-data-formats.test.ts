// Historical data-format matrix (T24): every persisted store is exercised
// with a fixture in an OLDER accepted format (migrate/read) and with a format
// the current reader cannot represent (fail closed, never guess).
// SQLite memory-store migrations (user_version 1 and 3) are covered in
// memory-foundation.test.ts; the JSON/record formats are covered here.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  STANDALONE_CONFIG_VERSION,
  loadStandaloneConfig,
  parseStandaloneConfig,
  saveStandaloneConfig,
} from "../../src/standalone/config.ts"
import {
  MEMORY_SCHEMA_VERSION,
  emptyMemoryStore,
  parseMemoryStore,
  writeMemoryStore,
} from "../../src/standalone/memory.ts"
import {
  createSession,
  loadSession,
  saveSession,
  sessionFilePath,
} from "../../src/standalone/session.ts"
import { verifyProofPack } from "../../src/standalone/proof.ts"
import { loadActiveContract } from "../../src/standalone/contract-store.ts"
import { RunLedger } from "../../src/standalone/run-ledger.ts"
import { SkillCandidateStore } from "../../src/standalone/skill-store.ts"
import { createStandaloneRecorder } from "../../src/standalone/security.ts"
import type { ProofPackManifest } from "../../src/standalone/types.ts"

function tempRoot(label: string): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), `bw-history-${label}-`))
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const minimalConfig = {
  version: STANDALONE_CONFIG_VERSION,
  endpointType: "local",
  model: "local-a",
  credential: { kind: "none" },
  baseURL: "http://127.0.0.1:8080/v1",
  updatedAt: "2026-12-17T00:00:00.000Z",
}

test("historical matrix: config v1 loads, future config versions fail closed", () => {
  const { root, cleanup } = tempRoot("config")
  try {
    saveStandaloneConfig(root, minimalConfig as never)
    const loaded = loadStandaloneConfig(root)
    assert.equal(loaded.status, "ok")
    assert.equal(loaded.status === "ok" && loaded.config.version, 1)

    // v0/unversioned config was never a released shape: must be refused, not guessed.
    assert.throws(
      () => parseStandaloneConfig(JSON.stringify({ ...minimalConfig, version: undefined })),
      /version/i,
    )
    const future = loadStandaloneConfig(root)
    assert.equal(future.status, "ok")
    writeFileSync(
      path.join(root, "standalone.json"),
      JSON.stringify({ ...minimalConfig, version: STANDALONE_CONFIG_VERSION + 1 }),
    )
    const refused = loadStandaloneConfig(root)
    assert.equal(refused.status, "invalid")
    assert.match(
      refused.status === "invalid" ? refused.reason : "",
      /Unsupported standalone config version 2/,
    )
  } finally {
    cleanup()
  }
})

test("historical matrix: memory JSON v0 legacy array migrates to v1; future versions fail closed", () => {
  const now = "2026-01-01T00:00:00.000Z"
  // v0: unversioned array of { kind, key|subject, content|text } with no scope.
  const v0 = parseMemoryStore([{ kind: "command", key: "test", content: "npm test" }], {
    scope: "repo:acme/app",
    now,
  })
  assert.equal(v0.ok, true)
  if (!v0.ok) return
  assert.equal(v0.migratedFrom, 0)
  assert.equal(v0.store.version, MEMORY_SCHEMA_VERSION)
  assert.equal(v0.store.memories.length, 1)
  assert.equal(v0.store.memories[0]?.scope, "repo:acme/app")
  assert.equal(v0.store.memories[0]?.content, "npm test")
  assert.equal(v0.store.memories[0]?.trust, "unverified", "migration never fabricates trust")
  // Migrated store round-trips as v1 and is not re-migrated.
  const v1 = parseMemoryStore(v0.store)
  assert.equal(v1.ok, true)
  if (v1.ok) assert.equal(v1.migratedFrom, undefined)

  const future = parseMemoryStore({ version: MEMORY_SCHEMA_VERSION + 1, memories: [] })
  assert.equal(future.ok, false)
  assert.match(future.ok ? "" : future.reason, /newer than supported/)
  const unversioned = parseMemoryStore({ memories: [] })
  assert.equal(unversioned.ok, false, "an object with no version is not a valid store")
  const malformedV0 = parseMemoryStore([{ kind: "not-a-kind", key: "x", content: "y" }])
  assert.equal(
    malformedV0.ok,
    false,
    "v0 entries that cannot be understood are rejected, not skipped",
  )

  const { root, cleanup } = tempRoot("memory")
  try {
    writeMemoryStore(path.join(root, "memory.json"), emptyMemoryStore())
    const onDisk = JSON.parse(readFileSync(path.join(root, "memory.json"), "utf8")) as {
      version: number
    }
    assert.equal(onDisk.version, MEMORY_SCHEMA_VERSION)
  } finally {
    cleanup()
  }
})

test("historical matrix: session v1 record loads; an unknown record version is ignored", () => {
  const { root, cleanup } = tempRoot("session")
  try {
    const session = createSession(root, "main")
    saveSession(root, session)
    const loaded = loadSession(root, session.id)
    assert.equal(loaded?.version, 1)
    assert.equal(loaded?.id, session.id)

    const file = sessionFilePath(root, session.id)
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    writeFileSync(file, JSON.stringify({ ...raw, version: 2 }))
    assert.equal(
      loadSession(root, session.id),
      undefined,
      "future session record versions are not guessed",
    )
    writeFileSync(file, "{ not json")
    assert.equal(
      loadSession(root, session.id),
      undefined,
      "corrupt session file is ignored, not repaired",
    )
  } finally {
    cleanup()
  }
})

test("historical matrix: ProofPack v1 is refused as a verified claim; unknown versions are unsupported", () => {
  const { root, cleanup } = tempRoot("proof")
  try {
    const evidenceDir = path.join(root, "evidence")
    mkdirSync(evidenceDir, { recursive: true })
    const rec = createStandaloneRecorder(evidenceDir, "hist-run")
    rec.recordTool(
      "after",
      { id: "r", tool: "read_file", sessionID: "hist-run" },
      { status: "completed" },
    )
    const evidenceFile = path.join(evidenceDir, "evidence.jsonl")
    const base = {
      version: 1,
      runId: "hist-run",
      checks: [],
      criteria: [],
      testIntegrity: [],
      verified: true,
      claimStatus: "verified",
      unverifiedReasons: [],
      changedFiles: [],
      evidenceFile,
      evidenceEntries: 1,
      evidenceChainOk: true,
    }
    const legacy = verifyProofPack(base as unknown as ProofPackManifest)
    assert.equal(legacy.ok, false)
    assert.ok(
      legacy.issues.some((issue) =>
        /Legacy verified proof lacks an evidence-bound contract/.test(issue),
      ),
      "a v1 proof claiming verified must fail closed with the legacy reason",
    )
    const future = verifyProofPack({ ...base, version: 3 } as unknown as ProofPackManifest)
    assert.ok(future.issues.some((issue) => /Unsupported ProofPack version: 3/.test(issue)))
  } finally {
    cleanup()
  }
})

test("historical matrix: contract index and run ledger accept only version 1", () => {
  const { root, cleanup } = tempRoot("stores")
  try {
    // Contract active index.
    const dataDir = path.join(root, "data")
    const contracts = path.join(dataDir, "contracts")
    mkdirSync(contracts, { recursive: true })
    writeFileSync(
      path.join(contracts, "active.json"),
      JSON.stringify({ version: 2, workspaces: {} }),
    )
    assert.throws(
      () => loadActiveContract(dataDir, path.join(root, "workspace")),
      /Invalid contract index schema/,
    )

    // Run ledger index.
    const ledgerDir = path.join(root, "ledger")
    mkdirSync(ledgerDir, { recursive: true })
    writeFileSync(path.join(ledgerDir, "ledger-index.json"), JSON.stringify({ version: 2 }))
    assert.throws(() => RunLedger.open({ dir: ledgerDir }), /version=2/)
  } finally {
    cleanup()
  }
})

test("historical matrix: skill-candidate store accepts only version 1", () => {
  const { root, cleanup } = tempRoot("skills")
  try {
    const store = new SkillCandidateStore(root)
    assert.deepEqual(store.list(), [], "missing store file means an empty v1 store")
    writeFileSync(SkillCandidateStore.fileFor(root), JSON.stringify({ version: 2, candidates: [] }))
    assert.throws(() => store.list(), /unsupported skill store version 2/)
  } finally {
    cleanup()
  }
})
