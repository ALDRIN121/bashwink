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
| BW-031 | Native sandbox adapter | BW-030 | In progress (round-1/2 reopened) | Probe now observes 8 checks incl. host-secret-read-denied, exit-propagation, timeout-limit; real workload through `nativeCommandBackend` honors boundary + exit 7; fixed bare-literal runtime policy bug (exit 65). Linux: adapter refuses with explicit `NativeBackendUnavailable` (no bwrap on this host) — disclosed, not run unconfined. Standalone 375/375, Bun 972/972. | `6c6a531` |
| BW-032 | Sandbox threat and platform qualification | BW-031 | In progress (round-1/2 reopened) | Qualification suite `sandbox-qualification.test.ts` (+211 lines) over real Seatbelt runs; descendant tracker roots on direct children (`native-backend.ts` +94). Full gate green at that commit. | `91f1bfd` |
| BW-033 | Child-task envelope and budget policy | BW-013; BW-018 | In progress (round-1/2 reopened) | `validateChildEnvelope` + production caller `team validate` (`phase4-cli.ts`, dispatched in `terminal.ts`): installed binary rejects network escalation and bogus mode `writer` (new mode check, `8bed754`), accepts valid envelope. Unknown-mode regression test mutation-proven. | `32a9ca3`, `cbf2425`, `8bed754` |
| BW-034 | Worktree per writer and branch naming | BW-033 | In progress (round-1/2 reopened) | `team worktree allocate/release` CLI over real git: `bashwink/child/<id>` branch+worktree, duplicates refused, dirty release refuses without `--force`. Installed `team run` wrote only into per-child worktrees (main checkout clean). | `32a9ca3`, `cbf2425` |
| BW-035 | Coordinator scheduler (maximum two writers) | BW-016; BW-034 | In progress (round-1/2 reopened) | `scheduleChildren` driven by `team run` through `runStandalone` (new real-CLI test) and the installed binary: 2 writers succeeded in 0.334s with persisted results + evidence chain. Three scheduler defects found by the probe and fixed (`8bed754`): uncleared timeout timer pinning the process, in-flight relaunch, unknown-mode fallthrough — each mutation-proven. | `32a9ca3`, `cbf2425`, `8bed754` |
| BW-036 | Child artifact and evidence contract | BW-015; BW-035 | In progress (round-1/2 reopened) | `validateChildArtifact` is the gate `team run` applies to every child artifact; installed runs record changed paths + exit codes, and the probe showed an out-of-scope `src/` claim correctly failing (gate working, then `changedPathsOf` fixed to `--untracked-files=all`). False-'done' fixture-proven. | `32a9ca3`, `cbf2425`, `8bed754` |
| BW-037 | Integration/merge coordinator | BW-034; BW-036 | In progress (round-1/2 reopened) | `team integrate` CLI: installed binary merged kid-1+kid-2 into `bashwink/integration` (real merge commits, exit 0); conflicts reported, never force-applied (fixture-proven). Gap: the integrated-tree re-test *invocation* is the caller's shell step — `integrateChildren` returns the worktree for it, the CLI does not auto-run tests. | `32a9ca3`, `cbf2425` |
| BW-038 | Multi-agent task fixture suite | BW-037 | In progress (round-1/2 reopened) | Five-scenario suite (`fixture-suite.test.ts`, 6 tests): independent-file writers in distinct worktrees; same-file writers serialize in order; over-budget child times out failed + dependent blocked; ledger exhaustion refuses undispatched; one-child failure blocks only its dependent. Integration merge proven; no remotes — nothing pushes. | `b3ecc5a` |
| BW-073 | Child-agent capability subset contracts | BW-033; BW-066 | In progress (round-1/2 reopened) | Subset checks in `validateChildEnvelope`, enforced before spawn by `team validate`/`team run`: installed binary refused a network-escalating envelope by name. | `32a9ca3`, `cbf2425` |
| BW-074 | Sandbox network and credential test suite | BW-031; BW-073 | In progress (round-1/2 reopened) | `sandbox suite` CLI (`cbf2425`): installed binary reports seatbelt enforced, all 6 checks OK (loopback + host-secret denied), exit 0 on darwin; refuses honestly without a saved config. Non-darwin still refuses (backend unqualified). | `b7c47a5`, `cbf2425`, `cafdf6a` |
| BW-072 | MCP/skill fingerprint and trust audit | BW-027; BW-066 | In progress (round-1/2 reopened) | `ToolTrustStore` (`tool-trust.ts`): explicit approval pins a fingerprint; `check-load` refuses changed/untrusted tools and prompt-injection indicators at load time; CLI `skills approve|check-load` + `skills audit` (exit 1 when not allowed). | `81eda6f` |
| BW-078 | Machine-readable session handoff baton | BW-019; BW-068 | In progress (round-1/2 reopened) | `handoff write/show` CLI (`cbf2425`): installed binary wrote a digest-sealed baton and read it back with digest verified; tamper/wrong-version refused (fixture-proven). Gap: automatic session-*resume* consuming the baton is future work — the baton itself is production-wired. | `b7c47a5`, `cbf2425` |
| BW-079 | Causal debug mode hypothesis ledger | BW-055; BW-076 | In progress (round-1/2 reopened) | `debug ledger` CLI (`cbf2425`): installed binary refused root-cause from an open hypothesis (exit 1), declared it after evidence+confirm. Loop fixture (blind re-edits) stops at the same gate. | `b7c47a5`, `cbf2425` |
| BW-097 | Concurrent evidence and shared budget reservations | BW-014; BW-015; BW-075; BW-078; BW-094 | In progress (round-1/2 reopened) | `RunLedger` (`run-ledger.ts`): coordinator-owned transactional index, per-actor hash-chained evidence with run-bound session identity (substituted chains refused even with copied heads), durable reserve-before-dispatch, idempotent settle, uncertain holds survive crash-resume. Scheduler reserves/settles; `team budget`/`team run` share one ledger. 6 ledger + 3 scheduler tests, cross-process race and mutation-proven. | `9d36089` |
| BW-098 | Isolated execute_code and tool composition | BW-030; BW-032; BW-074; BW-096; BW-097 | In progress (round-1/2 reopened) | `ProgramBroker` (`program-broker.ts`): guest tools grant-checked, Guardian-assessed per nested call, operator-confirmed on ask/review, ledger-reserved; nested execute_code/session-spawning hard-forbidden. T098-01 sandboxed analyzer: 200 responses / 10 files → exactly 3 inconsistencies, corpus byte-identical. Runner honors caller workDir; bounded output returned with digest. | `03e7e59` |
| BW-099 | Delegation decisions and separate worker prompts | BW-033; BW-073; BW-093; BW-097 | In progress (round-1/2 reopened) | `delegation.ts`: `planDelegation` (single vs parallel, isolated briefs, overlap serialization, widened/recursive rejection) + `runDelegated` production caller; `team delegate` CLI prints briefs and executes with ledger+board+console wired. | `490e4b8` |
| BW-100 | Shared agent message board and wakeups | BW-035; BW-066; BW-078; BW-097 | In progress (round-1/2 reopened) | Event-driven wakeups: `MessageBoard.onPost` notifies synchronously; scheduler aborts a waiting child on mention (no polling). Persisted board.json round-trips through `team board`/`team run`; duplicates idempotent, forged senders refused. | `eb134f0` |
| BW-101 | Live team console and operator controls | BW-036; BW-096; BW-100 | In progress (round-1/2 reopened) | `TeamConsole.onControl` listeners; scheduler holds launches while paused and aborts in-flight on cancel (immediately, event-driven). `/agents` (projection + pause|resume|cancel) and `/board` slash commands in the Team category; `team run`/`delegate` load persisted console.json. | `c83d000` |
| BW-102 | Review and reuse generated programs as skills | BW-026; BW-027; BW-072; BW-077; BW-098 | In progress (round-1/2 reopened) | `SkillCandidateStore`: reviewed-program retention (`skills propose --apply` gate), no-overwrite proposals, evidence-bearing acceptance, BW-077 evaluation gate, digest-bound fail-closed load, revoke/delete rollback. Review digest + program sha256 recorded; changed content loses approval. | `0b7d64d + 81eda6f` |

## Round-1 review remediation (2026-12-15, commits e0b941d..HEAD)

Batched Codex round 1 (CHANGES_REQUIRED, 23 tasks R4-001..R4-023) remediated
in commit batches on this branch: board canonicalization + cross-process
wake (R4-014), pinned-base/per-check artifacts + recorded-content
integration (R4-010/011), shared step/deadline ceilings (R4-005), persisted
expected actors + actor-addressed evidence (R4-004), live control watcher +
cancel precedence + baton consumption (R4-013/003), transactional board
appends (R4-014 remainder), barrier readiness acks (R4-002 remainder),
per-run policy-copy binding (R4-006/007 remainder), confined-or-refused
nested commands + qualified registry + durable broker ledger (R4-008/009
remainder), delegation plan parity (R4-015 remainder), mandatory skills
trust + affirmative adversarial gate + delete purge (R4-016/017 remainder),
strict probe resolution (R4-019 remainder), assertion-identity comparator
(R4-020 remainder).

Full standalone gate at HEAD: 551/552 (one timing-sensitive BW-032
descendant-retirement control can fail under full-suite load when the
25ms sampler misses the pre-exec marker window; the isolated
r4-native descendant controls pass). Phase 4 gate remains OPEN pending
round-2 re-review; BW-031/032/074 clean-host qualification evidence is
still outstanding. Rows below predate round 1 and overclaim Done for
BW-033/034/035/036/072/073; the CSV register is the canonical count
(6 Done / 13 In progress) until round 2 closes.

## Gate criteria (honest state)

- Phase 3 gate: OPEN (unchanged; R3-002 implemented locally, awaiting the batched review).
- Phase 4: 19/19 implemented locally; the register was reconciled against the
  batched Codex round-0 report (R4-021): 18 tickets reopened to In progress where
  acceptance evidence was thinner than the Done claim (platform qualification
  BW-031/032/074, integration retest BW-037, resume consumption BW-078, installed
  T098 controls BW-098, comparator BW-095, debug-ledger wiring BW-079, plus their
  transitive dependents). Phase 4 gate remains OPEN pending round-1 review.
  Implementation evidence through `b2e99af`/`215634d`: focused slices above,
  installed-binary proof rebuilt at HEAD (team run succeeded, widened parent
  refused, sandbox suite enforced), e2e 13/13.
- (superseded) 11/19 was the state before the eight-ticket completion pass. — BW-031, BW-032, BW-033, BW-034, BW-035, BW-036,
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

## Round-2 review remediation (2026-12-15, `7da0a86`..HEAD)

Batched Codex round 2 (`CHANGES_REQUIRED`, 24 tasks R4-001…R4-024) remediated
in commit batches on this branch: canonicalDir walk repair + create-only
ancestor grants + declared-scope reads (R4-001), exact-pid descendant
retirement (R4-007), scheduler signal propagation + claim-after-allocation
(R4-013/R4-022), recoverable ledger open + full schema + atomic lock
recovery (R4-002/R4-003), mandatory session links + full-effect digests
(R4-004), run-bound mandatory broker ledger + prepared approvals +
remaining-token bounds (R4-008), registry qualification cache (R4-009),
untracked-bytes identity + read verifier (R4-010), repo-bound integration
(R4-011), concurrent step reservation (R4-005), durable verified
allocations (R4-012), worker board identity (R4-014), brief env survival
(R4-015), skills trust-subject binding + resolving evaluation + exact-
version promotion + corroborated retention (R4-016/017/018), triggering-
hypothesis diagnosis gate + recorded observations (R4-019), comparator
assertion diagnostics + skip stability (R4-020), register vocabulary +
manifest regeneration (R4-021), guest-channel framing/setup/finally-drain
(R4-023), canonical run/actor ID safety (R4-024).

Full standalone gate at `e86493c`: **552/552**. Phase 4 gate remains OPEN
pending round-3 re-review; BW-031/032/074 clean-host qualification
evidence is still outstanding. CSV register: 19 P4 rows, 0 Done (all
`In progress`); docs audit PASS.

## Round-3 review remediation (2026-12-15, `91b5fea`..HEAD)

Round 3 (`CHANGES_REQUIRED`, 24 tasks) remediated: probe measures the
exact dispatch policy with zero caller-tree writes (R4-001/R4-006
round-3 regressions repaired); guest framing single-model + exact
sequencing (R4-023); ownership-safe lock recovery in ledger/board/
evidence recorder (R4-002); board token delivery as explicit
coordinator env keys + provisioning on first touch (R4-014);
executor drain-before-finalize with timeout/cancel distinction
(R4-013); reconcile exposes all uncertain holds (R4-003); per-check
drift re-observation (R4-010); failed children book reserved steps
(R4-005); integration merges frozen verified commits (R4-011);
debug CLI scoped + `--test` confirm (R4-019); skill evidence and
retention corroboration parse stored outcomes (R4-017/R4-018);
canonical run-id guard across handoff/TUI (R4-024); status surfaces
reconciled (R4-021); per-case assertion identities + preexisting
coverage (R4-020); symlink identity binds the link itself (R4-016);
delegate read verifier (R4-015); live broker policy context
(R4-008); actor evidence ownership validation (R4-004).

Full gate at `c49c8a3`: **552/552**. Gate remains OPEN pending round 4;
clean-host qualification outstanding.

## Round-4 review remediation (2026-12-15, `9310a57`..HEAD)

Round 4 (`CHANGES_REQUIRED`, 0/24 closed) remediated across twelve
commits: `9310a57` (ps parsing, raw-byte guest framing, succeeded-only
evidence, abort-armed drain, program-only argv reads) · `f77d9ec`
(shared ownership-safe lock primitive, exact actor evidence,
lifecycle-keyed charges, pre-claim preparation) · `9af71bb` (fixture
grants) · `5d63cf6` (bounded profile reads, freeze-or-refuse
integration, ledger-verified integration, NUL path collection) ·
`cca3bf6` (broker grant-bounded responses, live nested policy context,
run-bound ledger, probe cancellation, handoff bindings,
resume-preserving results) · `4c55966` (scheduler keeps the
checks/executor coupling at the production boundary).

Full gate at `4c55966`: **552/552**. Gate remains OPEN pending round 5;
clean-host qualification (BW-031/032/074) still outstanding.
