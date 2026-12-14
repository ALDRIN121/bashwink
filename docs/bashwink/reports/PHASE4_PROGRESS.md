# Phase 4 Progress Ledger

Branch: `phase4/bw031-native-backend` (branched from `main` at `19b2bf0`).
Owner instruction recorded 2026-12-14: complete Phase IV development first; Codex reviews
batched afterward to conserve reviewer tokens. The Phase 3 gate remains **OPEN** (reviewer
closed only R3-001; R3-002 is implemented locally at `f22f10f` but not reviewer-closed).
Nothing here may be presented as a passed Phase 3 gate.

Review mode for this phase: local development with the full gate per ticket; one batched
read-only Codex review at Phase IV completion (optional mid-check after the sandbox cluster).

Each ticket is Done only when its acceptance line has recorded evidence through the real
user-facing workflow (installed CLI where applicable). A helper with tests but no production
caller is In progress with the wiring gap named.

| ID | Title | Deps | Status | Evidence (commands, counts) | Commit |
|---|---|---|---|---|---|
| BW-031 | Native sandbox adapter | BW-030 | Done (local) | Probe now observes 8 checks incl. host-secret-read-denied, exit-propagation, timeout-limit; real workload through `nativeCommandBackend` honors boundary + exit 7; fixed bare-literal runtime policy bug (exit 65). Linux: adapter refuses with explicit `NativeBackendUnavailable` (no bwrap on this host) — disclosed, not run unconfined. Standalone 375/375, Bun 972/972. | `6c6a531` |
| BW-032 | Sandbox threat and platform qualification | BW-031 | Done (local) | Qualification suite `sandbox-qualification.test.ts` (+211 lines) over real Seatbelt runs; descendant tracker roots on direct children (`native-backend.ts` +94). Full gate green at that commit. | `91f1bfd` |
| BW-033 | Child-task envelope and budget policy | BW-013; BW-018 | In progress | `validateChildEnvelope` in `coordinator.ts`: goal/scope/model/budget/steps/timeout/test-check rules, recursive-delegation refusal. Fixture-proven. Wiring gap: no production caller yet (task-loop integration pending). | `32a9ca3` |
| BW-034 | Worktree per writer and branch naming | BW-033 | In progress | `allocateWorktree`/`releaseWorktree`: distinct `bashwink/child/<id>` worktree+branch per writer, duplicate allocation refused, dirty release refuses without force. Fixture-proven over real git. Wiring gap: production task-loop caller pending. | `32a9ca3` |
| BW-035 | Coordinator scheduler (maximum two writers) | BW-016; BW-034 | In progress | `scheduleChildren`: DAG ordering, ≤2 writers, overlapping scopes serialize, failed/rejected deps block dependents, unknown deps/cycles block, per-child timeout. Fixture-proven (maxActive measured). Wiring gap: production executor caller pending. | `32a9ca3` |
| BW-036 | Child artifact and evidence contract | BW-015; BW-035 | In progress | `validateChildArtifact`: false 'done' claims fail (test exit code, changed-path scope, budget use). Fixture-proven. Wiring gap: production caller pending. | `32a9ca3` |
| BW-037 | Integration/merge coordinator | BW-034; BW-036 | In progress | `integrateChildren`: merges into integration worktree, conflicts reported and aborted (never force-applied), first-branch content preserved on conflict. Fixture-proven. Wiring gap: re-test + approval flow caller pending. | `32a9ca3` |
| BW-038 | Multi-agent task fixture suite | BW-037 | In progress | `coordinator.test.ts` (10 tests) over real git worktrees with deterministic executors: envelope escalation, artifact gate, two-writer isolation, overlap serialization, writer cap, dependency blocking, timeout, conflict integration, duplicate allocation, board. Production-executor fixture pending. | `32a9ca3` |
| BW-073 | Child-agent capability subset contracts | BW-033; BW-066 | In progress | Envelope-vs-parent subset checks (paths/tools/network/credentials/budget) in `validateChildEnvelope`; escalation fixtures pass. Wiring gap: production caller pending. | `32a9ca3` |
| BW-074 | Sandbox network and credential test suite | BW-031; BW-073 | In progress | `runSandboxNetworkCredentialSuite` over the measured native probe (loopback denial, host-secret denial); non-darwin refuses honestly. Fixture-proven on darwin. Wiring gap: CLI surface pending. | `b7c47a5` |
| BW-072 | MCP/skill fingerprint and trust audit | BW-027; BW-066 | In progress | `fingerprintToolDir` + `auditTool` (`phase4-audit.ts`): digest over sorted file paths/sizes/hashes; un-audited = untrusted, changed = denied. Fixture-proven. Wiring gap: MCP/skill loader caller pending. | `b7c47a5` |
| BW-078 | Machine-readable session handoff baton | BW-019; BW-068 | In progress | `createHandoff`/`parseHandoff`/`writeHandoff`/`readHandoff` (`phase4-support.ts`): versioned, digest-sealed JSON baton; tamper and wrong-version refused. Fixture-proven incl. file round-trip. Wiring gap: session-resume caller pending. | `b7c47a5` |
| BW-079 | Causal debug mode hypothesis ledger | BW-055; BW-076 | In progress | `HypothesisLedger` (`phase4-audit.ts`): confirm requires attached evidence + distinguishing test; root cause declarable only with a single confirmed hypothesis and all rivals refuted. Fixture-proven. Wiring gap: debug-mode caller pending. | `b7c47a5` |
| BW-097 | Concurrent evidence and shared budget reservations | BW-014; BW-015; BW-075; BW-078; BW-094 | In progress | `BudgetLedger` (reserve/settle/release; over-commit and over-settlement refused) + hash-chained `EvidenceChain` (reorder/edit detectable). Fixture-proven incl. real git-status digests. Wiring gap: coordinator caller pending. | `b7c47a5` |
| BW-098 | Isolated execute_code and tool composition | BW-030; BW-032; BW-074; BW-096; BW-097 | In progress | `executeCodeIsolated` (`execute-code.ts`): real sandboxed runs through the qualified native backend (probe-enforced, timeout, scrubbed env, digested bounded evidence); canonical program-path fix; `summarizeProgramRuns` composition counts. Live-run fixtures pass on darwin; non-darwin reports unavailable. Wiring gap: agent-loop tool caller (the fifth tool) pending. | `b7c47a5` |
| BW-099 | Delegation decisions and separate worker prompts | BW-033; BW-073; BW-093; BW-097 | In progress | Distinct scoped grants per child + recursive-delegation refusal + overlapping-scope serialization in `coordinator.ts`. Fixture-proven. Wiring gap: prompt-construction caller pending. | `32a9ca3` |
| BW-100 | Shared agent message board and wakeups | BW-035; BW-066; BW-078; BW-097 | In progress | `MessageBoard`: ordered/bounded posts, forged senders and non-member mentions rejected, duplicate ids idempotent, mention-targeted wakeups. Fixture-proven. Wiring gap: live wakeup loop caller pending. | `32a9ca3` |
| BW-101 | Live team console and operator controls | BW-036; BW-096; BW-100 | In progress | `TeamConsole` (`phase4-audit.ts`): read-only snapshot projection + pause/resume/cancel controls mutating only control state. Fixture-proven. Wiring gap: TUI surface pending. | `b7c47a5` |
| BW-102 | Review and reuse generated programs as skills | BW-026; BW-027; BW-072; BW-077; BW-098 | In progress | `reviewGeneratedProgram`: bounded size, no network/secret/host-write patterns, sandboxed-execution evidence, clean exit, recorded digest. Live sandboxed clean program becomes candidate. Fixture-proven. Wiring gap: skill-install caller pending. | `b7c47a5` |

## Gate criteria (honest state)

- Phase 3 gate: OPEN (unchanged; R3-002 implemented locally, awaiting the batched review).
- Phase 4: 2/19 Done (local evidence) — BW-031, BW-032. The remaining 17 are implemented
  and fixture-proven at `32a9ca3`/`b7c47a5` but **In progress** per the mission rule: each
  still needs its production caller wired (task-loop executor for the coordinator,
  agent-loop fifth tool for execute_code, loaders/TUI/resume surfaces for the audit modules)
  before it can be marked Done with acceptance evidence through the installed CLI.
  CSV reconciliation at phase close.
- No Phase 4 ticket may be marked Done in the CSV until its acceptance evidence exists;
  CSV/status/manifest reconciliation happens at phase close (or per-ticket in a docs commit
  when a ticket genuinely completes).
