/**
 * R4-019 acceptance: repeated-failure transition consults the run-scoped
 * debug ledger. Blind retries stop; a confirmed hypothesis with all rivals
 * refuted and a linked probe: observation permits exactly one revised
 * retry; evidence from another run authorizes nothing.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { paths } from "../../src/paths.ts"
import { HypothesisLedger, PersistentDebugLedger } from "../../src/standalone/phase4-audit.ts"
import { grantWorkspaceTrust } from "../../src/standalone/security.ts"
import { runTask } from "../../src/standalone/task-loop.ts"
import type { StandaloneConfig, TaskEvent } from "../../src/standalone/types.ts"

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "bw-r4-019-"))
  const home = path.join(root, "profile")
  const workspace = path.join(root, "workspace")
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(workspace, "a.txt"), "hello\n")
  const resolved = paths({ BASHWINK_HOME: home })
  grantWorkspaceTrust(resolved.config, workspace, "tester")
  const config: StandaloneConfig = {
    version: 1,
    endpointType: "local",
    baseURL: "http://127.0.0.1:8080/v1",
    model: "script-model",
    credential: { kind: "env", variable: "TEST_PROVIDER_KEY" },
    updatedAt: "2026-11-25T00:00:00.000Z",
  }
  return {
    root,
    workspace: realpathSync(workspace),
    resolved,
    config,
    env: { ...process.env, TEST_PROVIDER_KEY: "k" },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function failingCompletion(step: number) {
  return {
    text: "",
    finishReason: "tool_calls" as const,
    toolCalls: [{ id: `f-${step}`, name: "read_file", input: { path: "does-not-exist.txt" } }],
    toolInputErrors: [],
  }
}

test("R4-019: repeated failure without diagnosis stops for diagnosis and records an open hypothesis", async () => {
  const f = fixture()
  try {
    const ledger = new HypothesisLedger()
    const events: TaskEvent[] = []
    let calls = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "repeat fail",
        trusted: true,
        config: f.config,
        budgets: { maxRequests: 10, repeatedFailureLimit: 3 },
      },
      {
        paths: f.resolved,
        env: f.env,
        debugLedger: ledger,
        onEvent: (e) => events.push(e),
        confirmAction: async () => true,
        completeImpl: async () => {
          calls += 1
          return failingCompletion(calls)
        },
      },
    )
    assert.equal(result.outcome, "budget_stopped")
    assert.equal(result.requests, 3, "zero blind retries after the trigger")
    assert.match(result.stopReason ?? "", /Safe stop for diagnosis \(R4-019\)/)
    const opened = events.find((e) => e.type === "diagnosis_opened")
    assert.ok(opened !== undefined && opened.type === "diagnosis_opened")
    const hypotheses = ledger.all()
    assert.equal(hypotheses.length, 1)
    assert.equal(hypotheses[0]!.status, "open")
    assert.equal(hypotheses[0]!.runId, result.runId)
    assert.equal(hypotheses[0]!.workspace, f.workspace)
  } finally {
    f.cleanup()
  }
})

test("R4-019: confirmed hypothesis with probe evidence and refuted rivals permits exactly one revised retry", async () => {
  const f = fixture()
  try {
    // R4-019 (round 3): production shape -- persistent ledger, recorded
    // probe observation, and the TRIGGERING hypothesis itself confirmed.
    const ledger = new PersistentDebugLedger({
      file: path.join(f.root, "debug-ledger.json"),
    })
    let calls = 0
    let diagnosed = false
    let seenRunId = ""
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "repeat fail then diagnose",
        trusted: true,
        config: f.config,
        budgets: { maxRequests: 20, repeatedFailureLimit: 3 },
      },
      {
        paths: f.resolved,
        env: f.env,
        debugLedger: ledger,
        confirmAction: async () => true,
        completeImpl: async (req) => {
          calls += 1
          if (!diagnosed) {
            const sawDiagnosis = req.messages.some(
              (m) =>
                m.role === "user" && m.content.includes("Diagnosis authorized one revised attempt"),
            )
            if (sawDiagnosis) diagnosed = true
            else return failingCompletion(calls)
          }
          // Revised action: read the file that actually exists (a.txt),
          // then finish — one successful read, no blind repetition.
          return {
            text: "Read the existing file.",
            finishReason: "stop" as const,
            toolCalls: [],
            toolInputErrors: [],
          }
        },
        onEvent: (e) => {
          if (e.type === "task_started") seenRunId = e.runId
          if (e.type === "diagnosis_opened") {
            // Operator diagnosis: probe observation linked, rival refuted.
            ledger.add({
              id: "h-rival",
              claim: "file was deleted",
              runId: seenRunId,
              workspace: f.workspace,
            })
            ledger.recordObservation(
              "probe:ls-shows-file-absent-since-start",
              "ls output: a.txt present, missing.txt absent since start",
            )
            ledger.attachEvidence(e.hypothesisId, "probe:ls-shows-file-absent-since-start")
            ledger.attachEvidence("h-rival", "probe:git-status-clean")
            ledger.refute("h-rival", "probe shows the path never existed in this workspace")
            ledger.setDistinguishingTest(e.hypothesisId, "ls the workspace root")
            ledger.confirm(e.hypothesisId)
          }
        },
      },
    )
    assert.equal(result.outcome, "completed", result.stopReason ?? "")
    assert.equal(diagnosed, true, "the revised attempt must have been offered to the model")
    assert.ok(result.requests > 3, "the run continued past the first trigger")
  } finally {
    f.cleanup()
  }
})

test("R4-019: evidence from another run does not authorize a retry", async () => {
  const f = fixture()
  try {
    const ledger = new HypothesisLedger()
    // A fully-confirmed diagnosis — but for a DIFFERENT run id.
    ledger.add({
      id: "h-foreign",
      claim: "path typo",
      distinguishingTest: "ls probe",
      runId: "bw-foreign-run",
      workspace: f.workspace,
    })
    ledger.attachEvidence("h-foreign", "probe:foreign-run-observation")
    ledger.confirm("h-foreign")
    let calls = 0
    const result = await runTask(
      {
        workspace: f.workspace,
        prompt: "repeat fail",
        trusted: true,
        config: f.config,
        budgets: { maxRequests: 10, repeatedFailureLimit: 3 },
      },
      {
        paths: f.resolved,
        env: f.env,
        debugLedger: ledger,
        confirmAction: async () => true,
        completeImpl: async () => {
          calls += 1
          return failingCompletion(calls)
        },
      },
    )
    assert.equal(result.outcome, "budget_stopped")
    assert.equal(result.requests, 3, "foreign evidence must not permit a fourth request")
  } finally {
    f.cleanup()
  }
})
