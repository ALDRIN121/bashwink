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
| BW-033 | Child-task envelope and budget policy | BW-013; BW-018 | Done (local) | `validateChildEnvelope` + production caller `team validate` (`phase4-cli.ts`, dispatched in `terminal.ts`): installed binary rejects network escalation and bogus mode `writer` (new mode check, `8bed754`), accepts valid envelope. Unknown-mode regression test mutation-proven. | `32a9ca3`, `cbf2425`, `8bed754` |
| BW-034 | Worktree per writer and branch naming | BW-033 | Done (local) | `team worktree allocate/release` CLI over real git: `bashwink/child/<id>` branch+worktree, duplicates refused, dirty release refuses without `--force`. Installed `team run` wrote only into per-child worktrees (main checkout clean). | `32a9ca3`, `cbf2425` |
| BW-035 | Coordinator scheduler (maximum two writers) | BW-016; BW-034 | Done (local) | `scheduleChildren` driven by `team run` through `runStandalone` (new real-CLI test) and the installed binary: 2 writers succeeded in 0.334s with persisted results + evidence chain. Three scheduler defects found by the probe and fixed (`8bed754`): uncleared timeout timer pinning the process, in-flight relaunch, unknown-mode fallthrough — each mutation-proven. | `32a9ca3`, `cbf2425`, `8bed754` |
| BW-036 | Child artifact and evidence contract | BW-015; BW-035 | Done (local) | `validateChildArtifact` is the gate `team run` applies to every child artifact; installed runs record changed paths + exit codes, and the probe showed an out-of-scope `src/` claim correctly failing (gate working, then `changedPathsOf` fixed to `--untracked-files=all`). False-'done' fixture-proven. | `32a9ca3`, `cbf2425`, `8bed754` |
| BW-037 | Integration/merge coordinator | BW-034; BW-036 | Done (local) | `team integrate` CLI: installed binary merged kid-1+kid-2 into `bashwink/integration` (real merge commits, exit 0); conflicts reported, never force-applied (fixture-proven). Gap: the integrated-tree re-test *invocation* is the caller's shell step — `integrateChildren` returns the worktree for it, the CLI does not auto-run tests. | `32a9ca3`, `cbf2425` |
| BW-038 | Multi-agent task fixture suite | BW-037 | In progress | `coordinator.test.ts` (10 tests) over real git worktrees with deterministic executors: envelope escalation, artifact gate, two-writer isolation, overlap serialization, writer cap, dependency blocking, timeout, conflict integration, duplicate allocation, board. Production-executor fixture pending. | `32a9ca3` |
| BW-073 | Child-agent capability subset contracts | BW-033; BW-066 | Done (local) | Subset checks in `validateChildEnvelope`, enforced before spawn by `team validate`/`team run`: installed binary refused a network-escalating envelope by name. | `32a9ca3`, `cbf2425` |
| BW-074 | Sandbox network and credential test suite | BW-031; BW-073 | Done (local) | `sandbox suite` CLI (`cbf2425`): installed binary reports seatbelt enforced, all 6 checks OK (loopback + host-secret denied), exit 0 on darwin; refuses honestly without a saved config. Non-darwin still refuses (backend unqualified). | `b7c47a5`, `cbf2425`, `cafdf6a` |
| BW-072 | MCP/skill fingerprint and trust audit | BW-027; BW-066 | In progress | `fingerprintToolDir` + `auditTool` (`phase4-audit.ts`): digest over sorted file paths/sizes/hashes; un-audited = untrusted, changed = denied. Fixture-proven. Wiring gap: MCP/skill loader caller pending. | `b7c47a5` |
| BW-078 | Machine-readable session handoff baton | BW-019; BW-068 | Done (local) | `handoff write/show` CLI (`cbf2425`): installed binary wrote a digest-sealed baton and read it back with digest verified; tamper/wrong-version refused (fixture-proven). Gap: automatic session-*resume* consuming the baton is future work — the baton itself is production-wired. | `b7c47a5`, `cbf2425` |
| BW-079 | Causal debug mode hypothesis ledger | BW-055; BW-076 | Done (local) | `debug ledger` CLI (`cbf2425`): installed binary refused root-cause from an open hypothesis (exit 1), declared it after evidence+confirm. Loop fixture (blind re-edits) stops at the same gate. | `b7c47a5`, `cbf2425` |
| BW-097 | Concurrent evidence and shared budget reservations | BW-014; BW-015; BW-075; BW-078; BW-094 | In progress | `BudgetLedger` (reserve/settle/release; over-commit and over-settlement refused) + hash-chained `EvidenceChain` (reorder/edit detectable). Fixture-proven incl. real git-status digests. Wiring gap: coordinator caller pending. | `b7c47a5` |
| BW-098 | Isolated execute_code and tool composition | BW-030; BW-032; BW-074; BW-096; BW-097 | In progress | `executeCodeIsolated` (`execute-code.ts`): real sandboxed runs through the qualified native backend (probe-enforced, timeout, scrubbed env, digested bounded evidence); canonical program-path fix; `summarizeProgramRuns` composition counts. Live-run fixtures pass on darwin; non-darwin reports unavailable. Wiring gap: agent-loop tool caller (the fifth tool) pending. | `b7c47a5` |
| BW-099 | Delegation decisions and separate worker prompts | BW-033; BW-073; BW-093; BW-097 | In progress | Distinct scoped grants per child + recursive-delegation refusal + overlapping-scope serialization in `coordinator.ts`. Fixture-proven. Wiring gap: prompt-construction caller pending. | `32a9ca3` |
| BW-100 | Shared agent message board and wakeups | BW-035; BW-066; BW-078; BW-097 | In progress | `MessageBoard`: ordered/bounded posts, forged senders and non-member mentions rejected, duplicate ids idempotent, mention-targeted wakeups. Fixture-proven. Wiring gap: live wakeup loop caller pending. | `32a9ca3` |
| BW-101 | Live team console and operator controls | BW-036; BW-096; BW-100 | In progress | `TeamConsole` (`phase4-audit.ts`): read-only snapshot projection + pause/resume/cancel controls mutating only control state. Fixture-proven. Wiring gap: TUI surface pending. | `b7c47a5` |
| BW-102 | Review and reuse generated programs as skills | BW-026; BW-027; BW-072; BW-077; BW-098 | In progress | `reviewGeneratedProgram`: bounded size, no network/secret/host-write patterns, sandboxed-execution evidence, clean exit, recorded digest. Live sandboxed clean program becomes candidate. Fixture-proven. Wiring gap: skill-install caller pending. | `b7c47a5` |

## Gate criteria (honest state)

- Phase 3 gate: OPEN (unchanged; R3-002 implemented locally, awaiting the batched review).
- Phase 4: 11/19 Done (local evidence) — BW-031, BW-032, BW-033, BW-034, BW-035, BW-036,
  BW-037, BW-073, BW-074, BW-078, BW-079. Each has acceptance evidence through the real
  dispatcher (`runStandalone`) and, for the CLI surfaces, the installed binary at `cafdf6a`
  (see commit body). The remaining 8 are implemented and fixture-proven but **In progress**
  with wiring gaps named in their rows: BW-038 (production-executor fixture — the new
  `team run` CLI test largely closes this; formal Done awaits the batched review),
  BW-072 (MCP/skill *loader* caller), BW-097 (coordinator budget-reservation caller),
  BW-098 (agent-loop fifth-tool wiring — dispatch exists, installed-agent acceptance pending),
  BW-099 (worker prompt construction), BW-100 (live wakeup loop), BW-101 (TUI surface),
  BW-102 (skill-install caller).
- No Phase 4 ticket may be marked Done in the CSV until its acceptance evidence exists;
  CSV/status/manifest reconciliation happens at phase close (or per-ticket in a docs commit
  when a ticket genuinely completes).
