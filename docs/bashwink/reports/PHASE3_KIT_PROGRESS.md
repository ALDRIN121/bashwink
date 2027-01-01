# Phase 3 corrective work - Bashwink_Agent_Kit progress ledger

Resume point for another coding agent. Plan: `Bashwink_Agent_Kit/Bashwink_Implementation_Plan.md` (untracked kit left in place, not edited).

## Candidate and baseline

- Base revision: 5b7195f36a647d8dae6069c32317eedcb2a190e0 (main == origin/main), clean except untracked Bashwink_Agent_Kit/.
- Host: macOS arm64; Node v22.13.0, v22.23.2, v24.19.0 (no 24.24.0); Bun 1.4.4; npm 12.0.2; python 3.13.1.
- compare_checkout.py: 5985/5985 tracked paths match. Docs audits pass. test_local_engine.py FAIL (4 vendor files; T22 track, untouched).

| Baseline check | Result |
|---|---|
| Section 8 checks v22.13.0 / v22.23.2 | 4 passed, 5 failed (checks 2,5,6,8,9 fail) |
| Section 8 checks v24.19.0 | 3 passed, 6 failed (adds check 3) |
| Standalone suite v22.13.0 | 552 pass, 0 fail |
| Standalone suite v24.19.0 | 520 pass, 32 fail |

Helper: ~/.hermes/cache/scratch/bashwink-work/reg.sh <node-version> reruns the section-8 checks.

## Task ledger

| Task | Status | Notes |
|---|---|---|
| T00 | done (local) | baseline captured above |
| T01 | done (uncommitted) | test-results.ts unified parser (TAP + Node spec summary + ANSI/CRLF, case identities, coherent-summary validation, cancelled -> non-affirmative); parseObservedTestOutput rich API + parseObservedTestResult adapter; verification-plan caseIdentities/assertionIdentityOf delegate & spec branch; terminal.ts generated check command pins --test-reporter=tap. Tests: T/runner-matrix.test.ts (15). Node 22 + Node 24 suite 567/567; check 3 now passes on 24. |
| T02 | done (uncommitted) | claim-evaluator.ts (evaluateClaims / validateClaimEvaluations / TEST_PASS_CLAIM_PATTERN / filter flags); types.ts ClaimEvaluationRecord + ProofPackManifest.claimEvaluations; proof.ts builds evaluations, adds unverified reasons, emits claimEvaluations, verifyProofPack revalidates; task-loop passes prompt. Tests: T/claim-scope.test.ts (8). |
| T03 | done (uncommitted) | context-window.ts compactContextWindow: shrinks old payloads, evicts whole assistant+tool groups oldest-first, pins the last user request, never synthesises user messages; task-loop delegates in place. Tests: T/context-window.test.ts (7). |
| T04 | done (uncommitted) | task-loop recordCompletionUsage clamps total >= input+output (never undercharges known components); an empty tool_calls finish is a visible failure. Tests: T/usage-accounting.test.ts (4). |
| T05 | done (uncommitted) | provider.ts testProviderConnection: insufficient deadline time -> untested (not supported); follow-up must be non-empty and error-free. Tests: T/provider-capabilities.test.ts (3). |
| T12 | partial (uncommitted) | memory-search.ts createMemoryContextProvider passes the reviewed+fresh eligible subset into searchMemories before the limit; each keyword/semantic candidate is re-checked with memorySourceFresh right before presentation (source edited during semantic ranking is dropped). Tests: T/recall-order.test.ts (2). Remaining T12 scope not done. |
| T06 | partial (uncommitted) | profile-transition.ts (destination identity + comparison incl. key ref, model, protocol, headers; session payload summary; sanitized transition event; choice parser); terminal.ts confirmDestinationTransition used by model picker, setup wizard and credential-repair paths: Enter=fresh (new empty session), only explicit 'transfer' shares history, cancel keeps previous destination + session, no prompt without history. Tests: T/profile-transition.test.ts (14). Remaining: session generation cancellation, resume/retry wiring, transition event not persisted, Esc handling relies on io.ask null. |
| T07 | partial (uncommitted) | New trusted workspaces now default to manual (emptyWorkspacePermissions); explicit stored modes preserved; legacy implicit accept-edits entries (empty updatedAt) migrate to manual on load; /mode wording no longer calls accept-edits default. Tests: T/first-trust.test.ts (5); config-trust expectations updated; two PTY tests now set accept-edits explicitly. Remaining T07: single decision function for preview/dispatch/audit, single-use approval binding, sandbox-vs-host approval distinction, untrusted read-only policy, mode coverage fixtures. |
| T08 | partial (uncommitted) | workspace-digest.ts: versioned scan policies fast-v1 (20k entries / 64 MiB / 5 s) and large-v1 (200k / 256 MiB / 60 s); every observation carries its policy id ("custom" when overridden); refusals never emit a digest; digest preimage binds policy id and effective bounds; enumeration is deterministic relative-path order (sorted directory children, globally sorted pending entries before hashing/limits/refusals); file content is streamed in 1 MiB chunks with identity rechecked after read (deadline checked per chunk). Tests: T/digest-policy.test.ts (7). Pre-binding persisted digests fail verification as explicit drift (conservative). Remaining: callers still use fast by default; entry metadata list still held in memory for the whole tree; untracked/new-source scope policy; manifest-scoped certification; revalidate at sign-off. |
| T09 | partial (uncommitted) | check-plan.ts registerGeneratedCheck now: refuses criteria not present as a declared plan.missing gap; refuses unsafe/absolute/non-normalized paths; refuses malformed or empty caseIds; accepts optional treeDir and refuses when authored bytes differ from the tree. terminal.ts `proof check-plan --generated` passes cwd. Tests: T/generated-check-binding.test.ts (4). Remaining T09: bind runner version/cwd/argv fingerprint and fixture/helper/runner-config hashes; check overlay bytes on both trees before/after; uncertain-vocabulary fixtures for absent/flaky/setup-error. |
| T13 | partial (uncommitted) | memory-review.ts updateQueue acquires the shared bw-evidence file lock, re-reads, mutates, atomic-replaces; wired memory-search completion, task-loop failure enqueue, memory-cli edit/reject/delete and, for accept, queue removal under the same lock that removes only accepted ids (concurrent queue changes preserved). Tests: T/review-writers.test.ts (2). Remaining: accept's store write and queue removal are still two separate replacements (needs journal/stable lock order). |
| T11 | partial (uncommitted) | impact-map.ts builds reverse adjacency once (dependency -> sorted direct dependents) and traverses linear in vertices+edges per changed file; the clean-scan note no longer claims complete coverage — impacted-test lists are always stated as lower bounds with path aliases/generated entry points named as invisible. Tests: T/impact-traversal.test.ts (4: diamond, cycle, note, 300-chain). Remaining T11: carry comparison classifications/case refs through runIndependentVerification; re-derive risk tier in governVerification for online/offline/manual paths; review-pack claim-to-evidence links with disagreement display; explicit scan limits and incompatible-language-type records. |
| T14 | partial (uncommitted) | verified-failure candidate identity stable per project+subject+check digest (vf- + 16 hex); recordVerifiedFailure upserts by id (newest evidence replaces earlier observation); retireVerifiedFailures(store, identity, subject, now) marks live same-project records superseded and returns superseded audit events; task-loop retires matching same-check queued candidates + committed records after a fresh passing check, appends retirement audit events to memory-audit.jsonl. Tests: T/failure-dedupe.test.ts (5). Also T14 skill promotion: evaluation reports carry a fixtureDigest over exact tasks (id/kind/description/outcome/evidence), and promoteSkillIfEvaluated refuses a missing or malformed fixture digest (store promote runs it after content-digest binding); tests in T/skill-evaluation.test.ts (2 new). Remaining: freshness re-check at approval and recall; permissions/capability consent model for expanded permissions; prior approved revision binding; callers must re-evaluate old stored reports (no fixtureDigest) before promotion. |
| T22 | done (uncommitted) | Recorded the four deliberate vendor test-fixture patches (split fake secret literals; same runtime values) via scripts/record_engine_patch.py into vendor/engine/INVENTORY.json with reviewed reason; python3 scripts/test_local_engine.py prints PROVENANCE: PASS (5383 files, 13 deliberate patches); upstream cross-check skipped without checkout. |
| T10, T16 | pending | see plan section 4 |
| T20 | partial (uncommitted) | memory-semantic.ts createSemanticRankerCache: key = query + eligible memory signatures (id/updatedAt/content); bounded entries (1024) and bytes (8 MiB) with insertion-order eviction; identical concurrent requests share one in-flight call; hits served before misses; wired into createMemoryContextProvider after T12 eligibility. Tests: T/semantic-cache.test.ts (4). Follow-up: release/npm/semantic/embed.mjs internal cache replaced 256-entry count with 32 MiB/4096-entry byte-budget eviction keyed by preprocessing version + model/tokenizer artifact revision (path:size:mtime) + text; identical concurrent embeds share one in-flight promise; node --check ok; focused memory-semantic/memory-privacy/semantic-cache 10/10. Remaining: batched embedding (runtime supports single input); persistent content-addressed cache under privacy rules; RRF ranking experiment. |
| T18 | partial (uncommitted) | New code-search.ts searchWorkspaceCode: literal-only query (max 1024 bytes), workspace-relative root validated by checkWorkspaceReadPath, optional include substrings, maxMatches (1-200), opaque v1 cursor bound to request digest + workspace tree identity (path/size/mtime), bounded read (32 KiB result cap, 500 KiB/file, 4 MiB scan budget, 2k files, 1.5 s deadline), skips binary files, excerpts/redaction via sanitizeSecretText, sorted deterministic traversal via ignore-aware collectWorkspaceFilesBFS. Registered search_code in tools.ts and dispatched read-only in task-loop; included in read-only tool filters (ask/untrusted); action-policy treats it as read; guest broker allowlist unchanged. Follow-up: search_code added to terminal repo parent-grant tools (trusted and read-only) and phase4 default parent tools; guest broker allowlist still unchanged. Tests: T/code-search.test.ts (5), provider tool-list expectation updated. Registry header comment updated to 6 tools. Follow-up: cursor now v1:<treeId>:<offset>:<requestId>; stale cursor refused on request or tree change (T/code-search.test.ts now 6). README.md + release/npm/docs/KNOWN_LIMITATIONS.md updated to six tools incl. search_code (source docs; packaged tarball not rebuilt). Remaining T18: ten-question with/without feature evaluation (needs mock provider turns/answers), installed tests coverage. |
| T17 | partial (uncommitted) | New stream-preview.ts renderStreamingPreview: holds known credential prefixes/tokens (sk-, gh*, github_pat_, AKIA, xox*, Bearer) and unclosed private-key blocks from the last BEGIN until END, withholds longest suffix matching an active secret prefix, strips trailing lone high surrogate; sanitizeSecretText before display; task-loop onDelta preview uses it with a 16 KiB preview buffer. Tests: T/stream-boundaries.test.ts (6). Also task-finalization.ts createFinalizationGuard wraps finishAndPersist so double finalization settles once; T/task-finalization.test.ts (2). New T/task-traces.test.ts (7): normalized lifecycle traces for successful edit, refused edit, stale-edit tool error, budget stop after edit, malformed tool arguments, cancellation between response and dispatch, and resumed history; asserts ordering, side effects, outcome, token charges and evidence refs (runTask entry point). Remaining T17: finishAndPersist extraction and outcome model, handler extraction, paint coalescing/cancellation latency, measured preview metrics. |
| T21 | partial (qualification evidence, no code change) | Re-ran the 10 listed Phase 4 tests on macOS Node 22.13.0: 57/57 pass, 0 skipped (real sandbox-exec backend controls including symlink escape and unlisted binary denial). Node 24.19.0 parallel-suite check: r4-native R4-007 cancellation failed under load (652/653). Fixed by passing a unique BW_R4_RUN_MARKER env value through scrubbedChildEnv (security.ts explicit coordinator key) and scanning `ps eww` at retirement to adopt marker-bearing descendants even after the root timeout kill orphans them. Node 24 full parallel suite now 654/654; r4-native 6/6 standalone Node 24. Residual: a deliberately evasive workload could strip the marker env before spawning; periodic ancestry sampling remains primary. Remaining: installed-package qualification, Linux/Windows unsupported-host evidence, authority/budget/cancellation/recovery fixtures mapped to Phase 4 checklist, broker/worker checks on installed build. |
| T23 | partial (uncommitted) | New scripts/standalone/evaluate.mjs offline mock harness: fixed 30 placeholder pilot IDs (6 categories x 5), 3 paired trials x 2 agents x 1 mock model = 180 runs, validates pairing/fixture isolation, computes solved/eligible and solved/attempted, setup coverage, false-verified rate, refusals, wall median/p95, tokens per accepted fix, interventions, review minutes, retention, startup, unavailable costs; paired task-level wins/ties/losses. Live runs refused without separate authorization. Tests: T/evaluation-scorer.test.ts (2). Follow-up: deterministic paired task-level bootstrap (2000 resamples, ci95 over per-task mean deltas, trials grouped) added and test asserts structure/order bound/determinism. Remaining: real pilot task fixtures/rubrics, pinned baseline comparison, live authorization, held-out blinded review, cost source. |
| T24 | partial (qualification checks only; not a release decision) | On macOS Node 22.13.0 from this uncommitted worktree: build.mjs --json produced bashwink-0.2.0-alpha.4.tgz sha256 535002a6e30528512129bb64a027562cec12593847d94f242f42018604f6584d (68 compiled files, 90 staged); test-install PASS (space-containing prefix, upgrade preserved profile, corrupt tarball safe, uninstall clean); test-independence PASS (install + unit tests + red-green without vendor/node_modules/build/OpenCode/Hermes/Pi/Bun). Rollback drill PASS in disposable prefix: install alpha.4 -> seed standalone.json/opencode.json/data dir -> downgrade install alpha.3 (version reports 0.2.0-alpha.3; doctor rc 0 reads rollback-model profile; profile/data SHA256 unchanged) -> forward alpha.4 (doctor rc 0; preserved); alpha.3 with standalone.json version 99 fails clearly (doctor rc 1: unsupported standalone config version 99 expected 1, fix suggestion; --version still rc 0). Acceptance matrix published at docs/bashwink/reports/T24_RELEASE_CANDIDATE_MATRIX.md: release recommendation BLOCKED; per-item pass/open/blocked for identity/checksums/build audit, support matrix, lifecycle+rollback, control suites, T19, notices, docs, optional attestation. Remaining T24: immutable candidate from clean committed revision, full every-path digest/notices verification, Linux/Windows and installed Phase 4 matrix, T19 decision, fresh security review, no release claim from dirty tree. |
| T19 | partial (measurement only) | Added scripts/standalone/bench-evidence.mjs and docs/bashwink/reports/T19_RECORDER_BENCHMARK.md: macOS Node 22.13.0 legacy EvidenceRecorder append median 5.04/8.48/10.97/17.97 ms at 0/975/4975/9975 prior entries, p95 6.10/9.07/11.11/18.24, cold open 5.76/37.43/49.2/100.61 ms; confirms O(history) re-hash cost. Second run also measured uncontended lock acquire/release ~4.25-5.25 ms and complete verify() 1.07/20.51/53.53/96.36 ms at 25/1k/5k/10k entries (all ok). Remaining T19: segments.ts bounded segments/descriptors/rotation/recovery, profile lock wait/seal/export/verify separately, integrity-preserving mode decision, concurrent-writer/same-size corruption/export tests and head-to-head benchmark. |

## Current evidence (2026-12-16)

- Section 8 review checks: 9 passed, 0 failed on Node 22.13.0 and Node 24.19.0 (baseline 4/9 and 3/9).
- Standalone suite: 661/661 pass on Node 22.13.0 and Node 24.19.0 (7 T17 trace fixtures). Node 24 previously hit 652/653 under parallel load on r4-native R4-007; passes 6/6 standalone after the env-marker retirement fix.
- bun run typecheck: exit 0.
- Docs/task-register reconciliation (BW CSV, TEST_EVIDENCE, status snapshot, docs manifest) not yet updated for T03-T12.

## Next step

T06 (consent before session-data transfer). Then T07-T11, T13-T16 in dependency order.

## Second corrective pass (Bashwink_Followup_Kit, 2026-12-17)

Base revision `b810dd68eca5ccae682f71bb8599e3170bb16882` (main). Host:
macOS arm64; Node v22.13.0 / v22.23.2 / v24.19.0; Bun 1.4.4.

Baseline (unmodified tree): original 9 checks 9/9 on all three Nodes;
new 20 checks 5/20 (exit 1) on all three. After this pass: orig-9 9/9,
new-20 20/20 from source AND from the installed package (Node 22.13.0),
standalone suite 666/666 on Node 22.13.0 and 666/666 on Node 24.19.0,
typecheck/lint/format exit 0, secret scan clean (positive control fires),
successor audit 13/13 incl. measured enforcement on this host,
install/e2e (13/13 PTY)/independence exit 0, evidence suite 89/89.

| Repair | Disposition | Evidence |
|---|---|---|
| R00 | done (local) | lint x2 fixed (`stripVTControlCharacters`, spread fallback); synthetic secrets assembled at runtime (no scanner weakening); root `test` = cli+evidence only; `bun fmt` clean; `git diff --check` clean |
| R01 | done (local) | frozen prompt/contract scope; sealed argv+cases; complete-summary-only TAP; suite rows excluded; caseIds through comparisons; offline re-derivation (C01–C05, C13, C14, C19) |
| R02 | done (local) | picker/wizard stage drafts; commit only after destination consent; cancel leaves disk byte-identical (C07, C15, C20) |
| R03 | done (local) | stable check identity (no ordinal retirement); post-rank revalidation; subject+scope cache key; skill fixture re-derivation. Journaled queue+store+audit transaction (`memory-transaction.ts`) with crash replay + torn-audit rewind; stale approvals rejected (`--expect` / expectedRevision); `memory prune` preview then `--apply`; second-session recall test; skill rollback drill PASS on staged + installed build (2026-12-17) |
| R04 | done (local) | v2 in-file cursor; one effective tool registry for prompt+wire (C06, C18); search cancellation (lossless cursor), binary/attempted-read byte charging, skipped-input reporting; five-mode x trust tool matrix test |
| R05 | partial (context builder extracted) | stable task messageId pinning; synthetic notices unprotected/evictable (C11); result assembly extracted (`composeTaskResult`); incremental streaming preview (linear work, bounded tail, no raw key blocks); context builder extracted to `task-context.ts` (`initialTaskMessages`, `contextTokenCap`, `fitContextToCap`; 6 direct tests; trace/context-window suites, E2E 13/13 and follow-up 20/20 green). NOT extracted (T17 remainder): tool dispatcher, terminal commands |
| R06 | partial | o-series `max_completion_tokens`; `UsageAttemptLedger` (reserve-before-send, settle-once, uncertain charge retained/reconciled, anomaly at component sum, restart reconciliation) wired through dispatch/catch/guardian; explicit `providerCapabilityProfile`; capability matrix in SUPPORTED_PROVIDERS.md; wire-body snapshot tests for chat-completions and anthropic-messages (local compatible endpoint, text-only no-tools, o-series/gpt-5 vs legacy vs unknown model names); missing usage stays undefined while zero usage is zeros; stream usage is never requested from endpoints whose support is unknown (conservative). Endpoint capability not measured per host; transport matrix beyond two wire families untested |
| R07 | done (local) | `resolveDigestPolicy` (explicit > env > fast); refusal explanations; shared scan buffer |
| R08 | done (local) | successor split selection/refusal/qualification; measured pass on darwin-arm64; `aggregateReviewRows` (tree-bound rows, stale rejected, dissent preserved, no low→high upgrade); process-tracker no longer retains env-bearing ps output; r4-native 6/6 on this host. Linux/Windows positive controls handed to device owners in #140 |
| R09 | done (darwin-arm64) | UUID reservation ids (C17); Windows path diagnosis/fixes and runner evidence handed to device owners in #140 |
| R10 | measured + decision | five-run host benchmark (T19 report): median append p50 18.56 ms, open 95.8 ms, verify 89.8 ms, 10,025 verified every run; segments-v2 explicitly deferred with revisit triggers documented |
| R11 | done (local, mock-only) | exact tuple validation; failure-inclusive efficiency; rates in [0,1] (C12); `bootstrapPairedDeltaCI` task-level resampling with recorded seed; declared-manifest scoring (`DEFAULT_MANIFEST`) with per-model strata and NO pooled rate for a two-model corpus; acceptance tests for two-model corpus, extra/missing/duplicate rows, zero denominators, unknown cost vs zero, failure-inclusive efficiency; 180-row `--mock` exercise still passes. No real held-out corpus and no live model comparison (needs separate authorization; no capability ranking published) |
| R12 | partial (local candidate qualified; release blocked) | this ledger + TEST_EVIDENCE addendum + T24 matrix refreshed; register rows unchanged (see below); current candidate is `fed1911`, sha256 61e0a490… (2027-01-02, see the T24 matrix); before it, clean-commit candidate built at commit 97ca728, archive sha256 c1c8ff9e52e59dceb9716a5f549e75bfa510ddc6eea015917dc0ddfdcf733232 (72 TS sources; supersedes e87f975 / 5d95f3d1…), macOS verified (standalone 727/727 on 22.13 + 24.19, evidence 89/89, orig-9 9/9, follow-up 20/20 source + installed, successor 13/13, rollback + notices + independence + E2E 13/13 PASS); hosted run 50063606554 (97ca728) completed/success (23 gate jobs green; only informational Windows full CLI red, non-gate → #140). Linux/Windows lifecycle qualification delegated to #140; fresh security review remains open; historical data-format matrix added (historical-data-formats.test.ts 6/6; SQLite v1/v3 in memory-foundation) |

Recorder benchmark (dkit script, Node 22.13.0, darwin-arm64, this pass):
append p50 4.91 / 5.95 / 11.34 / 18.70 ms at 0 / 1k / 5k / 10k events
(review baseline: 0.17 / 2.15 / 10.27 / 22.01 ms on Linux x64). Same
history-linear shape; verify counts 25 / 1025 / 5025 / 10025. No format
change: a rolling hash cannot detect closed-prefix edits, so full
validation stays until a protected backing store exists (T19 open).

Register honesty: BW-062 stays In progress (qualified-host evidence is
darwin-arm64 only here; Linux/Windows positives tracked for device owners
in #140). BW-063/064/065/071/077/095 stay In progress — this pass satisfies
their named checks (C08/C14/successor) and adds a BW-064 proof-level
acceptance test (auth-change change: unverified without independent evidence
and user confirmation; forged sealed governor evidence refused) and a PASS
result for the skill rollback drill on the installed build, but the register
rows await reviewer acceptance and are not flipped here.
Phase 3 gate remains OPEN. Release recommendation: still BLOCKED for
general release (cross-host qualification + rollback/depth items above);
supervised alpha use on this host is supported by the evidence above.

Cross-platform qualification (Linux x64, Windows x64, macOS Intel) is not
performed on this host and is delegated to device owners in
https://github.com/ALDRIN121/bashwink/issues/140 (child of the #121
device-owner track; #135 covers the informational Windows CLI red).
2026-12-17 second continuation: R03/R04/R05/R06/R07/R08/R10/R11 landed in
a2b43a3; CI hygiene fixes in dc66585/fe04d74/dc9d6ed; Windows lock-contention fix
in db16e54; final candidate db16e54 (artifact sha256 eb9a3e04…).
Hosted run 49922063088 (db16e54): completed/success — 23 jobs success
(ubuntu/windows/macos standalone ×3 each, cli, evidence, runtime health,
fixtures, secret scan, lint, docs); only the informational Windows full
CLI job failed (non-gate, #140/#135). Local standalone 708/708 on Node
22.13; installed follow-up 20/20, rollback drill PASS, successor 13/13.

2026-12-17 third step (test+tooling commits 76a1049, e87f975): BW-064
proof-level acceptance test, notices verification script, R11 declared-manifest
two-model strata, R06 wire-body snapshots. Rebuilt candidate at clean e87f975:
archive sha256 5d95f3d185ee25ac20855834051fe97dd1483e691222f11ea11a57a473a7b168.
Local: standalone 715/715 (Node 22.13.0 and 24.19.0), evidence 89/89,
orig-9 9/9, follow-up 20/20 (source + fresh installed prefix), successor 13/13,
rollback PASS, notices PASS, E2E 13/13, independence PASS. Hosted runs
49926585716 (76a1049) and 49928859311 (e87f975): completed/success (23 gate
jobs; informational Windows CLI red; two standalone flakes passed on rerun).
