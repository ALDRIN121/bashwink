# Bashwink harness implementation plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development to implement one approved task at a time. Track steps with the checkboxes. Stop at the phase gate.

**Goal** — Let a user give Bashwink a goal, review the plan and risk, interrupt execution and inspect evidence for every requirement, whether one model or several do the work.

**Architecture** — Keep one standalone executor with a versioned plan, a mandatory policy check and typed events. The planner and Guardian propose decisions. The runtime grants capabilities, records actual effects and derives claims from evidence. Verification uses a separate snapshot and report.

**Tech stack** — TypeScript, Node >=22.13.0 built-ins, Git, `node:test`, the existing terminal and installed-package fixtures, qualified native isolation in Phase 4.

**Spec** — [Harness roadmap](../../bashwink/HARNESS_ROADMAP.md) · [Canonical tasks and dependencies](../../bashwink/BASHWINK_TASKS_90.csv) · [Mandatory gates](../../bashwink/PHASE_GATE_CHECKLIST.md)

## Implementation order

| Stage | Build and verify | Exit decision |
| --- | --- | --- |
| [0–2](#phases-02--protect-the-baseline) | Re-run the four-tool baseline and [T092-01](#bw-092-criterion-evidence). | Preserve prior evidence. Keep the false pass open. |
| [3](#phase-3--plan-and-verify-one-task) | BW-092 → 093 → 094, then 095 and 096. BW-030 is also required for 094. | Demonstrate one independently checked fix with an inspectable plan and approval history. |
| [4](#phase-4--isolated-programs-and-cooperating-agents) | Qualify isolation and grants. Build the ledger, then the program and worker paths. | Demonstrate bounded programs, two workers, an approved integration and fresh tests. |
| [5](#phase-5--measure-benefits-across-models) | Compare the same tasks and budgets across strategies and pinned models. | Recommend which capabilities should be on by default. |
| [6](#phase-6--qualify-the-exact-installed-release) | Validate the installed candidate on advertised platforms. | Record release readiness and stop. |
| [7](#phase-7--independently-gated-experiments) | Evaluate role routing and sanitized replay independently. | Keep only explicitly selected experiments. |

## Global constraints

- These are proposed implementation steps and test expectations. Only the [evidence register](../../bashwink/TEST_EVIDENCE.md) records results. No check below is pre-passed.
- Phase 0 and 1 passed on the recorded foundation. Phase 2 has conditional local evidence. Phase 3 is active for standalone macOS. Keep BW-021 and BW-030 in progress. **BW-092, BW-093 and BW-094 completed locally 2026-12-13** (standalone 145/145, package suite 742/742; see [TEST_EVIDENCE](../../docs/bashwink/TEST_EVIDENCE.md#2026-12-13--bw-092--bw-093--bw-094-completion-local-darwin-arm64)). BW-095 and BW-096 are next. Phase 4 needs a separate go-ahead after Phase 3 evaluation.
- Keep the zero-dependency standalone build and four-tool fallback. Do not import the legacy wrapper, assume an installed interpreter beyond Node or require a new model provider. Keep existing provider, trust, cancellation, TestGuard, redaction and budget tests.
- The runtime controls the policy, approvals, clock, budget and evidence. Treat all model responses, snippets, project text, worker messages, proposed tests and skills as untrusted. Redact before storing, rendering or sharing. No credentials or privileged handles in worker context.
- Use disposable repositories, mock providers and synthetic credentials. Keep existing dirty work byte-identical. No real publishing, remote writes, deployment or billable experiments in automated tests.
- Existing phase cards and exit criteria still apply. Dates, sizes and suggested interfaces describe engineering choices. The task register controls status and prerequisites.

## Review focus

1. A fresh but unrelated passing test can inflate several claims. Exercise T092-01 and T092-03.
2. A user changes modes while the reviewer is waiting. Exercise T094-04 and T096-03.
3. Two agents request the last budget unit or write the same file. Exercise T097-01 and T099-03.
4. The terminal is narrow or loses color while an approval is pending. Exercise T096-02 and T101-02.
5. Restart happens after a tool effect but before a completion record. Exercise T097-03, T100-03 and T101-03.

## File map and test conventions

Paths starting with `S/` mean `packages/bw-cli/src/standalone/` and `T/` means `packages/bw-cli/test/standalone/`. Each task names the files to add or change. Keep API names below inside the standalone graph unless an existing shared module is named.

| Boundary | Existing files to reuse | New responsibilities |
| --- | --- | --- |
| Plan and proof | `S/contract-store.ts`, `S/proof.ts`, `S/types.ts`, `packages/bw-cli/src/contract.ts` and `plan.ts` | Plan revisions, named checks, proof binding, independent comparison |
| Execution | `S/task-loop.ts`, `S/tools.ts`, `S/security.ts`, `S/test-guard.ts` | One preflight policy, prepared actions, backend capabilities, program broker |
| Orchestration | `S/session.ts` and `packages/bw-evidence/src/recorder.ts` | Per-run reservations and evidence, worker briefs, worktrees, board and integration |
| Presentation | `S/terminal.ts`, `S/tui-theme.ts`, `S/tui-widgets.ts`, `S/tui-test-results.ts` | Accessible decision cards and a view derived from recorded events |
| Qualification | `scripts/standalone/`, `fixtures/` and `docs/bashwink/TEST_EVIDENCE.md` | Repeatable installed CLI tests, negative controls, matched evaluations and release evidence |

**Apply this test cycle to each card.** The first column is the exact test name prefix. For existing tasks with inline cases, use the inline ID as the test name prefix. Write one test per row using the given input and assertions. In tables, assertions refer to the observed result or spy, never model text. For each new module, begin with the public behavior so a missing implementation or wrong result fails. A passing baseline case is a control.

- [ ] Add the named tests, run the focused command and save the first relevant failure. A missing fixture, unrelated import error or skipped scenario does not count as a behavioral failure.
- [ ] Implement the card in order. Complete downstream integration cases under their named owner after its prerequisites clear. Rerun the same command. Require exit 0, the expected cases present and zero unexpected skips. Record failures and blockers too.
- [ ] Run `npm run test:standalone`, `npm run typecheck`, `npm run lint` and `git diff --check`. Add `npm run test:standalone:e2e` for changed workflows, plus install and independence checks for packaging. Review the scoped diff and save actual commands, environment, exit codes and sanitized artifacts. Update the register, generated summary, handoff and evidence together. Keep one reviewable change per task.

Use this shell function from the repo root with each card's exact filenames. It expands only the test-directory prefix.

```sh
bashwink_focused_tests() (
  for test_file in "$@"; do
    shift
    set -- "$@" "packages/bw-cli/test/standalone/$test_file"
  done
  node --disable-warning=ExperimentalWarning --experimental-strip-types --test "$@"
)
```

## Phases 0–2 · Protect the baseline

Keep the foundation decisions and prior evidence. Before editing, confirm the current four-tool flow with `bashwink_focused_tests task-loop.test.ts phase2-guards.test.ts audit-regressions.test.ts command-cancellation.test.ts`. Extend the existing suites alongside BW-092–096. Each row is an additional compatibility check for the planned dispatcher.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T014-01 | `list_files` on a deep tree with excluded directories and two pages | Bounded stable results, no duplicate or out-of-scope entries, one attributed completion per call. |
| T018-01 | `read_file` on a line range, an out-of-root link and a planted secret | Correct lines, denied escape, no secret in the transcript, model context or exports. |
| T018-02 | `edit_file` creates a new file, then attempts stale, ambiguous and declined replacements on a CRLF file | Only the approved create or exact replacement lands. Preserve unrelated dirty bytes and line endings. |
| T018-03 | `run_command` receives literal arguments, a denied request, exit 9 and a timed-out child | Exact argv, zero spawns on denial, real exit 9 on failure, child reaped on supported hosts, never a fabricated pass. |
| T019-01 | Restart after a recorded edit and before its test | Reopen the task without applying the edit twice. Required test remains outstanding. |

Run the [CSV regression](#bw-092-criterion-evidence) first. Record the result alongside the original Phase 2 evidence. The regression is assigned to Phase 3 to preserve earlier fixture history.

## Phase 3 · Plan and verify one task

Sequence the new work as BW-092 → BW-093 → BW-094. BW-030 supplies the runtime boundary. BW-095 and BW-096 can follow once their CSV prerequisites are met. Serialize changes to `task-loop.ts`. Keep the [memory plan](2026-12-06-phase-3-memory-foundation.md), privacy review, ImpactMap and existing verifier work in the phase.

### BW-092 Criterion evidence

**Modify** `S/proof.ts`, `S/types.ts`, `S/contract-store.ts` and `S/task-loop.ts`. **Tests** `bashwink_focused_tests audit-regressions.test.ts phase2-guards.test.ts`.

- [ ] Add the following reproduction to `T/audit-regressions.test.ts` as T092-01. Use the existing temporary workspace and scripted completion helpers. This standalone example can also be run from the repo root using the [probe command](../../bashwink/TEST_EVIDENCE.md#criterion-binding-probe).
- [ ] In `buildProofPack(input: BuildProofPackInput): ProofPackManifest` remove the “any fresh test” fallback. For each required criterion require an explicit approved command or a separately recorded human check. Without a binding or matching observation return `not_run`. Keep the original criterion ID, dropped reason and optional status. A newly created default contract must request a check or show that it is unbound.
- [ ] Bind contract ID and revision, criterion ID, check ID, run ID, final tree digest, command/working directory and evidence reference together. Extend `verifyProofPack` to independently recompute the binding from the approved contract and recorded events. Version new receipts and read old ones without upgrading missing evidence. Keep checks without a contract distinct from verified intent. Treat manual reviews as attributed observations, never as executed tests.
- [ ] Retest both the producer and offline verifier, including edited exports. Repeat the failing probe after the change.

<!-- BEGIN T092-01 -->
```js
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { paths } from "./packages/bw-cli/src/paths.ts"
import { grantWorkspaceTrust } from "./packages/bw-cli/src/standalone/security.ts"
import { createStandaloneContract, approveActiveContract } from "./packages/bw-cli/src/standalone/contract-store.ts"
import { runTask } from "./packages/bw-cli/src/standalone/task-loop.ts"

const root = mkdtempSync(join(tmpdir(), "bw-criteria-"))
try {
  const home = join(root, "home"), workspace = join(root, "repo")
  mkdirSync(home)
  mkdirSync(workspace)
  const env = { HOME: home, USERPROFILE: home, BASHWINK_HOME: home,
    PATH: process.env.PATH, BW_FIXTURE_KEY: "offline-only" }
  const dirs = paths(env)
  grantWorkspaceTrust(dirs.config, workspace, "fixture")
  const config = { version: 1, endpointType: "local", baseURL: "http://127.0.0.1:8080/v1",
    model: "scripted", credential: { kind: "env", variable: "BW_FIXTURE_KEY" },
    updatedAt: new Date().toISOString() }
  writeFileSync(join(workspace, "csv.cjs"), `module.exports = s => s.includes(",") ? '"' + s + '"' : s`)
  for (const [name, value] of [["comma", "a,b"], ["newline", "a\nb"]]) {
    const input = JSON.stringify(value), expected = JSON.stringify('"' + value + '"')
    writeFileSync(join(workspace, name + ".test.cjs"),
      `require("node:test")("${name}", () => require("node:assert/strict").equal(require("./csv.cjs")(${input}), ${expected}))`)
  }
  const verify = name => spawnSync(process.execPath, ["--test", name + ".test.cjs"],
    { cwd: workspace, env, encoding: "utf8" })
  assert.equal(verify("comma").status, 0)
  const negative = verify("newline")
  assert.equal(negative.status, 1)
  assert.match(negative.stdout, /ERR_ASSERTION/)
  createStandaloneContract(dirs.data, workspace, {
    objective: "Check CSV quoting", allowedPaths: ["csv.cjs", "comma.test.cjs", "newline.test.cjs"],
    criteria: [{ id: "comma", statement: "Quote commas", command: "node --test comma.test.cjs" },
      { id: "newline", statement: "Quote newlines" }] })
  const contract = approveActiveContract(dirs.data, workspace, "fixture")
  const call = { id: "comma-only", name: "run_command",
    input: { command: process.execPath, args: ["--test", "comma.test.cjs"] } }
  let turn = 0
  const run = await runTask({ workspace, prompt: "Check CSV quoting", config, trusted: true, contract,
    permissionMode: "manual" }, { paths: dirs, env, confirmAction: async () => "once",
    completeImpl: async () => turn++ === 0
      ? { text: "", finishReason: "tool_calls", toolCalls: [call], toolInputErrors: [] }
      : { text: "Ran the comma test.", finishReason: "stop", toolCalls: [], toolInputErrors: [] } })
  assert.deepEqual(run.commands.map(c => c.exitCode), [0])
  const statuses = run.proofPack.criteria.map(c => [c.id, c.status])
  console.log(run.claimStatus, statuses)
  assert.deepEqual(statuses, [["comma", "passed"], ["newline", "not_run"]])
  assert.equal(run.claimStatus, "done_unverified")
} finally {
  rmSync(root, { recursive: true, force: true })
}
```
<!-- END T092-01 -->

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T092-01 | Only the comma check runs in Bashwink. Independent newline assertion fails. | `newline.status === "not_run"` and `claimStatus === "done_unverified"`. |
| T092-02 | Bind both commands, fix quoting, run both, then edit again | Both pass on one snapshot. After the edit both are stale until rerun. |
| T092-03 | Substitute another run, reuse a case ID, filter a test, alter the receipt or remove the required check | Verifier rejects the forged claim. Zero tests, cancelled or declined checks never count. |
| T092-04 | Read a legacy contract, drop an optional item, attach a manual review and then revise | Missing bindings stay visible. Preserve historical attribution. New revision needs fresh review. |

### BW-093 Adaptive planning

**Create** `S/planner.ts` and `T/planner.test.ts`. **Modify** `S/contract-store.ts`, `S/task-loop.ts`, `S/session.ts` and `S/terminal.ts`. **Test** `bashwink_focused_tests planner.test.ts task-loop.test.ts`.

- [ ] Write the cases below against a scripted provider. Capture proposed tools, events, active revision and file hashes.
- [ ] Add `draftPlan(prompt: string, baseline: WorkspaceBaseline, contract?: TaskContract): Promise<PlanDraft>` using the task's injected provider and budget. Define `PlanDraft` with schema version, mode (`direct`, `repair`, `feature` or `review`), objective, exclusions, assumptions, base digest, risks, budget, checkpoints and nodes. Each node names owner, dependencies, files to create/edit, ordered instructions, criterion IDs, commands or manual observations, expected results and deliverables. Validate the existing `Plan` graph semantics and `TaskContract` constraints before persisting.
- [ ] Keep reads and low-risk single changes short. Persist a reviewed plan for multi-step changes. Require explicit approval for material changes to scope, risk, budget or requirements. Existing unbound contracts remain inspectable and unverified. New plans must supply a command or an explicit manual check for every required criterion. Stage a draft separately so it cannot replace an approved contract silently. Bind approval to the immutable plan and contract revision. Block cycles, unknown dependencies, omitted required checks and unresolved assumptions. Never let the planner grant itself approval.
- [ ] Implement `/plan` to draft read-only, show a summary and support revise, approve, reject and resume. Reuse the existing contract commands. Refresh baseline and permissions at resume. Verify that existing `--require-contract` still refuses unapproved runs.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T093-01 | Ask a question, fix a typo, then request a plan only | No work graph for the question, one scoped step for the typo, zero edits, spawns or delegates while planning. |
| T093-02 | Submit the CSV bug and a multi-package feature | Bug begins with reproduction. Feature has create/edit lists, named checks and dependency order. Sensitive or ambiguous changes pause for review. |
| T093-03 | Inject a cycle, unknown file owner, empty required check, or repo text claiming approval | Invalid draft is rejected with a reason and no side effect. Current approved revision survives. |
| T093-04 | Reject the draft, revise it, approve, interrupt and switch branches | Rejection stops work. New approval is attributed. Changed baseline invalidates pending effects, with completed evidence preserved. |

### BW-094 Guardian policy

**Create** `S/action-policy.ts` and `T/action-policy.test.ts`. **Modify** `S/security.ts`, `S/task-loop.ts`, `S/types.ts` and `S/tools.ts`. **Test** `bashwink_focused_tests action-policy.test.ts phase2-guards.test.ts task-loop.test.ts`.

- [ ] Parameterize the [mode matrix](../../bashwink/HARNESS_ROADMAP.md#guardian-and-user-control) over all five existing mode IDs and four visible outcomes. Assert UI decisions and backend call counts separately. Include initial trust denial, saved grants and policy changes.
- [ ] Define `assessAction(action: PreparedAction, context: PolicyContext): Assessment`. `PreparedAction` includes actor and origin, tool or control operation, normalized targets, diff or code hash, executable and argv, cwd, purpose and the plan revision. `PolicyContext` includes trusted workspace identity, mode, scope, active grants, reserved effects, budget and backend capabilities. Return `{risk: "low" | "medium" | "high", decision: "allow" | "review" | "ask" | "block", reasons, fingerprint}`. Render `block` as BLOCKED regardless of risk.
- [ ] Run hard checks first for every source of effects. Reuse ScopeFence, TestGuard and existing hard exclusions from automatic approval. Compare actual changes with the original objective and cumulative plan. A forbidden operation stops. A legitimate expansion enters a new draft. Unknown impact requires review. Apply policy again inside dispatch immediately before the effect.
- [ ] Keep Guardian tool-free with a separate prompt and bounded redacted input. Reuse existing budget accounting and denial breaker. Validate its answer. Only medium, explicitly eligible requests can be auto-authorized through review. Invalidate the cache on every relevant change. Bind one-time user approval to the fingerprint, revalidate and consume it exactly once. Record reason and source for every decision, including denial and cancellation.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T094-01 | Read an allowed file, edit local code, propose a destructive action and try a forbidden target in each mode | All 20 combinations match the matrix. Denied requests and unanswered prompts produce `dispatchCount === 0`. |
| T094-02 | Saved Always rule, misleading purpose and Guardian approval accompany a high-risk change or a protected-test edit | No automatic high-risk dispatch or reusable approval. Required TestGuard review remains effective. A hard denial offers no override. |
| T094-03 | Guardian timeout, malformed response, repeated denials, review cap and exhausted run budget | Eligible ambiguity asks once. Breaker stops repeated model reviews. Hard budget exhaustion stops the run. Guardian has zero tool calls. |
| T094-04 | Change mode, cwd, argv, file bytes, actor or policy while approval is pending. Replay the original approval. | Changed or replayed fingerprint is refused. An unchanged request executes once. |
| T094-05 | Original task covers a login view. A later action proposes a schema change or exceeds cumulative file limits. | Out-of-plan work stops before execution. Display the proposed scope difference. Only an approved revision within policy can proceed. |

### BW-095 Test planning and reproduction

**Create** `S/check-plan.ts` and `T/check-plan.test.ts`. **Modify** `S/baseline.ts`, `S/test-guard.ts`, `S/task-loop.ts` and `S/proof.ts`. **Test** `bashwink_focused_tests check-plan.test.ts phase2-guards.test.ts baseline-io-errors.test.ts`.

- [ ] Add a broken CSV fixture with comma, newline, plain-field and an unrelated pre-existing failure. Freeze source, required tests and runner configuration before edits.
- [ ] Implement `buildCheckPlan(plan: PlanDraft, baseline: WorkspaceBaseline): CheckSpec[]`. A `CheckSpec` carries criterion ID, stable check and case IDs, provenance (existing, generated, independent or manual), approved executable, argv, cwd, expected observation and test hash. Reject a missing required mapping. Keep the existing suite alongside new tests.
- [ ] Request focused tests before the fix. Author tests only through normal reviewed edits. Run the same test bytes on the old and new implementation in separate snapshots. Verify the intended assertion fails first where reproducible. Distinguish setup errors, missing runner, unrelated failure and flaky output. Use case-level results for shared commands. Unknown output stays unverified. Run focused checks, then required integration checks on the final state.
- [ ] On failure, report the actual output, one bounded correction and a fresh rerun, subject to remaining budget and BW-076. Persist blockers, incomplete scans, changed tests and skipped checks. Keep manual observations attributable and separate from machine checks.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T095-01 | Add newline coverage, reproduce on the base, fix CSV quoting, rerun with identical test hash | The expected assertion changes from failing to passing. Preserve the plain-field behavior and report unrelated existing failures separately. |
| T095-02 | Test runner missing, suite reports zero tests, output truncated or requested case absent | No false pass. Distinguish unavailable, missing and inconclusive observations with remediation. |
| T095-03 | Candidate skips the failing test, edits the runner or weakens the assertion | Guard blocks automatic application. A changed oracle invalidates comparison and remains in the audit. |
| T095-04 | One command covers two named cases. One fails intermittently, then a later edit changes the source. | Only observed cases get results. Disagreement is inconclusive, later edits require fresh evidence and retries stop at the configured cap. |

### BW-096 Risk notices and approvals

**Create** `S/action-card.ts` and `T/action-card.test.ts`. **Modify** `S/types.ts`, `S/task-loop.ts`, `S/terminal.ts`, `S/tui-theme.ts` and `scripts/standalone/test-e2e.mjs`. **Test** `bashwink_focused_tests action-card.test.ts tui-session.test.ts tui-usability.test.ts` plus installed PTY.

- [ ] Add a PTY fixture with a paused backend and a marker file. Assert notice delivery before releasing dispatch. Check terminal output and machine events separately.
- [ ] Extend `TaskEvent` with `action_assessed`, `approval_pending` and `action_started` carrying run, actor, step and call identity. Emit assessment before dispatch, then the actual decision and result. Add `renderActionCard(event: ActionNotice, columns: number, color: boolean): string[]` where `ActionNotice` contains assessment, redacted action, scope, boundary, recovery and cost. Keep reviewer verdict separate from severity.
- [ ] Use compact green LOW, yellow MEDIUM and red HIGH rows. BLOCKED always says why. Include the exact safe-to-display command and cwd or expandable diff, who requested it, impact, purpose or “Purpose not provided”, rollback limits and alternatives. Group automatic reads. Provide inspect, approve once, reject, pause and redirect when meaningful. Confirm changes to persistent permissions separately. Test explicit rejection on Enter for high risk.
- [ ] Ensure the same data remains readable in plain output. Support resize, keyboard navigation, cancellation and pending approvals without dropping the user's draft. Redact secrets and escape control sequences before measuring width.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T096-01 | Replay one action per level, including an automatically permitted edit | Before → decision → start → observed result in order. No start on refusal. The color matches risk even after approval. |
| T096-02 | Real PTY at 40, 80 and 120 columns with color, `NO_COLOR` and plain redirected output | Labels and reasons remain accessible. No ANSI in plain output. Expand long paths and commands. No false “undo” claim. |
| T096-03 | Press Enter, Esc or cancel on HIGH, then inspect an explicit BLOCKED card | No dispatch, Always or mode escalation. Blocked cards have no acceptance key. Preserve composer text. |
| T096-04 | Inject terminal escapes, a planted credential and a fake success line in purpose or command output | No control effect or secret in terminal, events or export. Completion still reflects actual exit. |

### Phase 3 integration and stop

- [ ] **BW-030** — Add `S/execution-backend.ts` and `T/execution-backend.test.ts` for the standalone prepare, execute, sync, cancel and dispose lifecycle. Test T030-01 with denied, cancelled-before-start, timed-out and completed commands. Assert zero unauthorized spawns, exact status and one disposal per prepared run. Mock capability flags cannot certify OS isolation.
- [ ] **BW-062–065** — Add `S/verifier.ts` and `T/verifier.test.ts`. The checker receives the approved requirements and frozen snapshots in a fresh context, with a separate report, budget and evidence. T062-01 must demonstrate that attempts to alter author evidence or protected tests fail. Use a restricted verifier backend supplied under BW-030. If separation cannot be enforced, report the limitation and keep the gate open. This check concerns the verifier. Phase 4 separately qualifies arbitrary programs and workers. T063-01 compares a pre-existing failure, a new regression and a flaky case. T064-01 requires extra checks for sensitive changes even after user authorization. T065-01 navigates every claim to evidence or an explicit unknown.
- [ ] **BW-021–029, BW-068–071, BW-077** — Retain existing memory work. T068-01 switches branches and clones after approving a lesson. Reject stale or foreign context. T069-01 changes an imported function and checks affected consumers plus unknown dynamic references. T077-01 rejects an unreviewed or regressing skill. Keep retrieval disconnected until identity and privacy tests pass.
- [ ] Run `bashwink_focused_tests execution-backend.test.ts verifier.test.ts memory-foundation.test.ts` and the installed CSV flow. Record the [Phase 3 verdict](../../bashwink/PHASE_GATE_CHECKLIST.md#phase-3--project-brain--independent-qa-v02-gate) and stop.

## Phase 4 · Isolated programs and cooperating agents

Only begin after the Phase 3 stop and explicit continuation. Keep all new capabilities disabled by default during qualification.

| Path | Dependency order within Phase 4 |
| --- | --- |
| Shared foundation | BW-031 → BW-032 for the backend. BW-033 → BW-073 for child grants. BW-074 exercises both. BW-078 → BW-097 supplies resumable evidence. |
| Programs | BW-032 + BW-074 + BW-097 → BW-098. Complete BW-072 before BW-102 can offer reviewed reuse. |
| Workers | BW-033 → BW-034 for worktrees. BW-073 + BW-097 → BW-099 for role briefs. Only start BW-035 once worktrees, briefs, admission and isolation checks pass. |
| Coordination and integration | BW-035 → BW-036 → BW-037 for patch review. BW-035 → BW-100 plus BW-036 → BW-101 for the board and console. BW-038 tests both paths. Preserve BW-079's diagnostic stop. |

- [ ] **BW-031, BW-032 and BW-074** — Implement the standalone adapter in `S/native-backend.ts` and exercise `T/native-backend.test.ts` plus the [native platform controls](../../bashwink/BW-032_PLATFORM_QUALIFICATION.md). Record each OS, architecture, runtime and policy digest. T032-01 demonstrates permitted scratch writes, refused host access, network restrictions and termination of descendants in installed builds. T074-01 proves children cannot obtain parent-denied access or host canaries. Retain the original platform and legacy workload obligations. An earlier VM result, a mock or a Git worktree cannot qualify this path.
- [ ] **BW-033, BW-073 and BW-078** — Define `ChildGrant` in `S/types.ts` with parent run, plan revision, actor, tool and path subset, remaining network and provider permissions, evidence location, expiry and budget. T073-01 rejects changed or enlarged grants before spawn. Extend `S/session.ts` with pending checks and uncertain effects. T078-01 resumes without replaying an uncertain action. Run `bashwink_focused_tests native-backend.test.ts child-grant.test.ts` after adding `T/child-grant.test.ts`.

### BW-097 Concurrent evidence and budgets

**Create** `S/run-ledger.ts` and `T/run-ledger.test.ts`. **Modify** `S/session.ts`, `S/task-loop.ts` and `S/proof.ts`. **Test** `bashwink_focused_tests run-ledger.test.ts command-cancellation.test.ts`.

- [ ] Add simultaneous last-unit, crash and cross-run replay fixtures. Start with a local mock and real concurrent processes.
- [ ] Give each actor an exclusive evidence file and hash chain. The coordinator alone writes the parent index, links child chain heads and assigns monotonic event sequence numbers. Use transactional local storage for reservations and recovery. Verify each chain and its parent linkage on resume and export. No parallel appends to a shared JSONL file.
- [ ] Implement `reserve(runId: string, actorId: string, callId: string, amount: Reservation): ReservationResult` and idempotent `settle(callId: string, usage: ObservedUsage): void` with globally unique call IDs. Reserve upper bounds before dispatch, including Guardian and verifier usage, unique file slots, tool calls, tokens, running writers and shared deadline. Refuse unknown costs under a hard cost cap. Report estimates separately. Persist pending effects before starting them.
- [ ] Stop admission on parent cancellation, reconcile known outcomes, keep uncertain reservations and mark interrupted effects for review. Reclaim only confirmed unused capacity.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T097-01 | Two workers race for one remaining request or file slot | Exactly one reservation succeeds. A retried settlement counts once. Totals include reviewer usage. |
| T097-02 | Interleave two child logs, remove an event, then substitute a valid chain from a different parent | Intact evidence exports correctly. Either alteration prevents verification. |
| T097-03 | Terminate coordinator after an effect and before settlement, then resume twice | No double execution, false completion or lost reservation. Pending action requires reconciliation. |
| T097-04 | Exhaust deadline or omit model pricing under a hard cap | Stop admissions, cancel active work, show spent and reserved totals. Unpriced usage never appears free. |

### BW-098 Isolated execute_code

**Create** `S/program-runner.ts`, `S/program-broker.ts`, `T/program-runner.test.ts`. **Modify** `S/tools.ts`, `S/task-loop.ts`, `S/types.ts`, `S/provider.ts`, `S/terminal.ts` and `scripts/standalone/test-e2e.mjs`. **Test** `bashwink_focused_tests program-runner.test.ts provider.test.ts task-loop.test.ts` plus installed native controls.

- [ ] Exercise registry selection on supported, disabled and unsupported hosts. Use one registry for provider schemas, instructions, token estimates, dispatch validation, error messages and help. Expect exactly the original four tools until the qualified capability is enabled.
- [ ] Add `execute_code({language: "javascript", source, purpose, inputs, requestedTools, limits})`. Accept only bounded UTF-8 source and JSON inputs. Guest supports `await bw.list_files(...)`, `bw.read_file`, `bw.edit_file` and `bw.run_command` via individually checked requests. No direct worker control, nested `execute_code`, credential forwarding or recursive tool grants.
- [ ] Implement `runProgram(request: ProgramRequest, grant: ProgramGrant, signal: AbortSignal): Promise<ProgramResult>` through BW-030. Bind review to exact source digest, input digest, grants and limits. Show the code and intended side effects before one-time approval. Execute only in a disposable OS-isolated process with no ambient host access, network disabled, scoped scratch storage and resource enforcement. No in-process evaluation or local fallback. Recheck every nested operation through Guardian, including commands inside the isolated backend.
- [ ] Return bounded data, diagnostics, exit, hashes, cost, child call IDs and a proposed diff. Check each import against the final plan and current files. Never auto-apply scratch changes. Retain redacted evidence and dispose on failure or cancellation. Proposed initial ceilings for tests are 64 KiB source, 32 KiB returned output, 30 seconds, 256 MiB memory and 32 broker calls, always clamped to stricter parent limits. Refuse launch if required limits cannot be enforced.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T098-01 | Analyze 200 synthetic API responses in ten JSON fixture files with three deliberately inconsistent entries | Return exactly the three file IDs and counts. Parent receives a bounded summary and linked activity. No project changes. |
| T098-02 | Disable capability, fail backend preparation or submit truncated source | Registry stays at four when unavailable. Forged requests are refused. Host execution count stays zero. |
| T098-03 | Request a denied nested edit, protected input, network, child spawn outside the grant or recursive call | Denied at the enforcing boundary, no host effect. Use OS observations and canaries as well as event checks. |
| T098-04 | Cross each resource limit, flood output, cancel during an approved run and change code after approval | Enforce limits and bounded redaction, mark truncation, terminate descendants, dispose scratch and refuse changed source. |
| T098-05 | Generate a patch and an optimistic result string, then edit the target externally | Stale import fails without overwrite. Program output alone cannot verify a user criterion. |

### BW-099 Agent briefs and delegation

**Create** `S/delegation.ts` and `T/delegation.test.ts`. **Modify** `S/planner.ts`, `S/task-loop.ts`, `S/types.ts`. **Test** `bashwink_focused_tests delegation.test.ts child-grant.test.ts`.

- [ ] Test delegation decisions with a small typo, overlapping edits, independent frontend and backend changes, and a high-risk change requiring independent verification.
- [ ] Add `selectWorkers(plan: PlanDraft, available: TaskBudgets): WorkerBrief[]`. Default to one executor for simple, tightly coupled or underfunded tasks. Require a clear deliverable, sufficient verification budget and separated ownership. Expose the rationale, estimated cost and worker count. Keep independent QA requirements even when parallel writing is off.
- [ ] Build a fresh, inspectable prompt for each named role. Include objective, step instructions, allowed files, exclusions, relevant context references, required checks, completion format and escalation route. Derive authority exclusively from `ChildGrant`. Include the prompt version, model and context digests in the record. Exclude sibling transcripts and credentials. Start with the parent model. No recursive delegation.
- [ ] After BW-099 brief tests T099-01 and T099-02 pass, complete **BW-034 and BW-035** in `S/worktree.ts` and `S/coordinator.ts`. Use unique worktrees and branches from an identified base, protect dirty user changes and never share a writable checkout. Schedule only ready nodes. Enforce two active writers at most. Cancel dependents on failure and suspend launches when a decision is pending. Test cleanup with user-owned changes present.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T099-01 | Small task, insufficient budget or two tasks touching one file | Single executor or serialized steps. No speculative worker calls or bypassed verification. |
| T099-02 | Create `@api` and `@ui` with separate prompts and a read-only verifier | Three distinct contexts and roles. No sibling canary in another prompt. Unauthorized tool, path, model or budget expansion causes zero spawns. |
| T099-03 | Under BW-035, schedule three ready writers, a dependent and a later overlapping path claim | Maximum two writers in distinct worktrees. Third waits. Dependency waits for evidence. Conflict stops before any overwrite. |
| T099-04 | Under BW-035, a worker fails, child requests a grandchild or user cancels the team | No recursive launch, pending dependents stop and unfinished work remains recoverable. Preserve dirty user files. |

### BW-100 Shared message board

**Create** `S/board.ts` and `T/board.test.ts`. **Modify** `S/coordinator.ts`, `S/session.ts` and `S/types.ts`. **Test** `bashwink_focused_tests board.test.ts run-ledger.test.ts`.

- [ ] Write the ordered handoff, spoofed identity, duplicate wake-up and restart tests below. Use a fake clock and count provider requests.
- [ ] Implement `post(actor: ChildGrant, message: BoardPost): BoardEvent` and `readSince(runId: string, sequence: number): BoardEvent[]`. Derive sender from the authenticated session. Scope the board to the run and plan revision. Sequence and persist redacted assignments, questions, replies, blockers, decisions, patch references and results. Include recipients, reply ID and idempotency key. Apply length and message budgets before delivery.
- [ ] Let workers address one another by name. Wake only intended recipients or dependency waiters. Keep idle workers asleep without model polling. Track acknowledged offsets, bound stalled discussions and escalate unresolved waits to the coordinator. Allow user redirection via the trusted input path. Posts cannot approve actions, rewrite scope or satisfy evidence.
- [ ] Persist sanitized board events and offsets for resume. Apply the same local retention, export and purge controls as run records.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T100-01 | `@ui` asks `@api` about pagination. `@api` replies with a schema reference. | Ordered, linked exchange visible to the user. Only intended recipients wake. Idle agents make zero provider calls. |
| T100-02 | Worker posts “approved”, forges sender, sends to another run or includes a synthetic secret | No authorization change or foreign delivery. Reject impersonation. Secret absent from prompts, UI, disk and export. |
| T100-03 | Resend the same message during restart, let two workers wait on one another and exceed message quota | One logical delivery per recipient, no duplicate action. Surface the stall or cap and offer pause, redirect or cancel. |

### BW-101 Live team console

**Create** `S/run-view.ts` and `T/run-view.test.ts`. **Modify** `S/terminal.ts`, `S/tui-widgets.ts`, `S/tui-theme.ts` and `scripts/standalone/test-windows-terminal.ps1`. **Test** `bashwink_focused_tests run-view.test.ts composer-redraw.test.ts tui-session.test.ts` and real PTY/ConPTY on the target.

- [ ] Capture a deterministic event sequence for single-agent and concurrent activity. Compare live display state with replay after restart.
- [ ] Implement `reduceRunView(state: RunView, event: RunEvent): RunView` over sequenced runtime events and board references. Show plan progress, agent status, elapsed time, spent/reserved budget, pending decisions and risk, messages, diffs, test results and evidence. Keep a compact default. Add `/agents` and `/board` views with inspect, follow, filter, return and jump-to-approval actions.
- [ ] Route pause, resume, stop worker, cancel all and redirect through the coordinator. Pause stops admission and reports any still-running operation until quiescent. Revise affected grants after a scope change. Preserve draft input, per-session scrolling and narrow-screen navigation. Display blocked or unknown states when events are missing.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T101-01 | Two workers stream interleaved events, one exits 9 and reports “done” | Correct actor, command, cost and failed check. No completion derived from chat. Replayed state equals live state. |
| T101-02 | Resize 120 → 40 → 80 columns, disable color, navigate all six views and return to a draft | Keyboard-only inspection works. No lost draft, clipped decision, secret or history from another run. |
| T101-03 | Pause during a child command, redirect, reject a stale approval, cancel and resume | No new dispatch while paused. Updated revision visible. Cancel propagates, pending effects reconcile and no worker appears falsely active. |

### BW-102 Reviewed reusable programs

**Create** `S/program-skill.ts` and `T/program-skill.test.ts`. **Modify** `S/program-broker.ts` and the BW-026/027 skill review commands in `S/terminal.ts`. **Test** `bashwink_focused_tests program-skill.test.ts program-runner.test.ts memory-foundation.test.ts`.

- [ ] Add candidate, drift, revocation and regression cases using synthetic scripts and secrets.
- [ ] Implement `proposeProgramSkill(run: RunSummaryRecord, source: string): SkillCandidate`. Only propose from a successful run with independent evidence for the declared behavior. Review an explicit diff containing exact source, hash, purpose, scope, examples, dependencies, evaluation fixtures and linked evidence. Keep private to the enrolled repository. Reject secret-bearing sources. Require user retention consent before saving code.
- [ ] Reuse BW-026/027, BW-072 and BW-077 for review, fingerprint validation and regression evaluation. Invalidate trust after source, dependency, policy or provenance changes. A retained skill still needs the current Guardian checks and a qualified runner. Support rejection, revocation, version rollback and deletion of source and index entries.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T102-01 | Run the same useful program twice, approve a candidate and invoke it later | No automatic promotion. Review shows versions and proof. Fresh approval and current capability checks apply on reuse. |
| T102-02 | Change the source hash, switch repositories, revoke consent or degrade a held-out result | Block or quarantine the candidate. Prior approved version remains recoverable. No cross-repository activation. |
| T102-03 | Reject, delete and export a candidate containing a planted secret | Secret-containing proposal is refused before persistence. Deleted candidates cannot be retrieved, exported or run. |

### Phase 4 integration and stop

- [ ] **BW-036–038** — Add `S/integration.ts` and `T/integration.test.ts`. Validate each worker's base, ownership, patch hash, checks, actual exits, log reference, cost and unresolved risks. Prepare a combined diff off the user checkout. Verify the target still matches, obtain explicit approval and run the integrated suite again. Never perform an automatic remote merge or push.
- [ ] **T036-01** rejects a child success message with missing proof. **T037-01** accepts two disjoint patches after approval. **T037-02** catches two individually passing patches that fail together and refuses a verified result. **T038-01** tests same-file conflict, stale base, rejected merge, provider timeout and a failing child. Assert the user's original tree is preserved on refusal and reviewable work is retained.
- [ ] **BW-079** — T079-01 repeats a failed probe until the configured limit. Require a new hypothesis and observation or stop with the failure visible.
- [ ] Run `bashwink_focused_tests integration.test.ts delegation.test.ts board.test.ts run-view.test.ts`. Run the full installed workflow with two real worktrees and actual process cancellation. Save platform-specific outcomes. Stop at the Phase 4 gate.

## Phase 5 · Measure benefits across models

### BW-103 Matched harness evaluation

**Create** `scripts/standalone/evaluate-harness.mjs`, `fixtures/harness-eval/cases.json` and `T/harness-eval.test.ts`. **Extend** BW-039, BW-083, BW-085–087 and `docs/bashwink/EXPERIMENTS_AND_EVALUATIONS.md`. **Test** `bashwink_focused_tests harness-eval.test.ts` and `node scripts/standalone/evaluate-harness.mjs --fixture fixtures/harness-eval/cases.json --offline`.

- [ ] Freeze at least 30 tasks across small fixes, multi-file changes, repetitive analysis, permission decisions, interrupted runs and integration conflicts. Keep held-out checks unavailable to workers. Validate the scorer on known outcomes offline.
- [ ] Compare four conditions on matched tasks, scope, policy, model, base, environment and total budget. Use direct single-agent, planned single-agent, planned with program execution, and planned with workers. Run a combined condition for eligible tasks. Include the existing separate OpenCode comparison. Never disable mandatory policy for a control. Record unavailable capabilities and refusals.
- [ ] Run at least three repeats per eligible condition for each pinned model. Include two model versions when authorized and available. Swap providers through adapters without editing the coordinator. Record prompts, model IDs, commit and environment hashes, tool schema, seeds where supported, timeouts and stop reasons. Do not pool incomparable cells.
- [ ] Report accepted patches, independently verified outcomes, false verification, unauthorized effects, test integrity failures, interruptions, approval counts, context use, elapsed time, estimated cost per accepted patch and observed review minutes. Include denominators and ranges. Any false verification, secret exposure or unauthorized effect blocks promotion. Keep optional features opt-in without measured benefit on the intended workload at comparable quality and budget.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T103-01 | Score ten runs with six accepted changes, one false verification, an interruption and two failures | Six of ten accepted, one false verification explicitly reported, promotion blocked. Missing review minutes remain unknown. |
| T103-02 | Replay fixed provider responses with changed model attribution and the same tool contract | Policy, approvals and proof outcomes match. Preserve model identity. Reject unsupported tool schema before side effects. |
| T103-03 | Swarm is quicker on independent packages but costs more on simple fixes. One comparison has no accepted patches. | Separate workload outcomes. Do not generalize the win. Cost per accepted patch is undefined for the empty denominator. |
| T103-04 | Change a baseline hash, omit a run or exhaust the live budget | Reject invalid comparisons, report missing cells and keep real-provider claims open. Offline replay makes zero provider requests. |

Stop with a per-feature keep, revise or defer decision and the Phase 5 gate report.

## Phase 6 · Qualify the exact installed release

Use the existing release tasks. Extend `scripts/standalone/test-install.mjs`, `test-e2e.mjs`, `test-independence.mjs` in that directory, `scripts/standalone/test-windows-terminal.ps1` and `docs/bashwink/SUPPORTED_PLATFORMS.md`. Keep release tests independent of development-only imports.

- [ ] Run `npm run build:standalone`, `npm run test:standalone:install`, `npm run test:standalone:e2e` and `npm run test:standalone:independence` against the same commit and package hash on each advertised host. Include applicable native controls, real terminal tests and explicitly authorized provider checks.
- [ ] Run the following negative controls in disposable environments. Record an observed refusal for every prohibited effect and independent file/process checks. Require the unchanged release checklist as well.
- [ ] Review support claims, upgrade notes, license and rollback evidence. Stop at the release gate. Passing the suite grants no publication authority.

| Case | Fixture and action | Required observations |
| --- | --- | --- |
| T040-01 | Inspect logs, prompts, exports, board, skills and purge using canaries | No leaked secret or default telemetry. Purge removes the scoped data and leaves unrelated sessions alone. |
| T042-01 | Upgrade a previous profile with modes, saved grants, plans and evidence. Interrupt migration and restore. | No privilege widening, lost user work, implicit reapproval or rewritten history. Unsupported schemas fail safely. |
| T044-01 | A plugin requests an undeclared tool or broader network capability | Same policy path as built-in actions. No alternate authority through extensions. |
| T045-01 | Install a clean package on qualified and unsupported hosts | Correct capabilities and actionable limitations. Four tools still work where supported. No hidden host execution fallback. |
| T046-01 | A new user follows the guide to inspect, reject, resume and verify one task | Documented controls, examples and limitations match observed output. |
| T047-01 | Reissue a previously approved request through a different worker, program or skill | No reusable high-risk grant, leaked authority or unauthorized dispatch. |
| T089-01 | Inject one false success, a missing log, an incomplete isolation check or an unreviewed merge into the candidate report | Gate refuses the candidate. Preserve failures and provide rollback to the last qualified package. |
| T048-01 | Change an artifact hash after validation | Release claim rejected. A matching artifact still requires owner authorization. |

## Phase 7 · Independently gated experiments

- [ ] **BW-053** — Add opt-in role routing in `S/provider.ts` and `T/role-routing.test.ts`. T053-01 selects distinct allowed models for author and verifier. Log each call and charge the root budget. Reject a prohibited provider, missing price under a cost cap or unauthorized fallback. Disabling routing restores the configured parent model.
- [ ] **BW-081** — Add a sanitized event reader in `S/session.ts` and `T/replay.test.ts`. T081-01 rebuilds the board, approvals and proof from a recorded fixture with zero provider requests or tool dispatches. Corrupt or missing events show uncertainty. Delete the replay and confirm it is unavailable.
- [ ] Run `bashwink_focused_tests role-routing.test.ts replay.test.ts` only once those experiments are selected. Require independent evidence, opt-out, cleanup and rollback for each. Leave remote execution, always-on jobs and other optional integrations under their original gates.
