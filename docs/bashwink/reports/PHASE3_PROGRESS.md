# Phase 3 — macOS Apple Silicon progress ledger

> **2026-12-14 update (branch `phase3-audit-fixes-2026-12-14`, HEAD at time of writing `cb475fb`).**
> The register now records 15 Done / 9 In progress of 24 Phase 3 tasks. The table below is the
> preserved 2026-12-13 ledger (6/19 at `ef265d9`); it is history, not current state. Current
> evidence: `TEST_EVIDENCE.md` 2026-12-14 entries. Open: BW-026/027 (skill generation/loading
> production paths), BW-062/063/064/065/071/095 (test generation + final-tree verification
> integration), BW-077 (evaluation harness wiring). Gate remains OPEN.


**Gate status: OPEN.** 6 of 19 tickets complete (`BW-021`, `BW-022`, `BW-023`, `BW-024`, `BW-030`, `BW-062`). Phase 3 is not finished; this ledger
records what is verified and what is not, so nothing below is read as a pass it did not earn.

| Field | Value |
| --- | --- |
| Starting revision | `ef265d9` (`v0.2.0-alpha.3`, tag object `00c9b6e`) |
| Branch | `codex/macos-phase-3` (worktree `~/Developer/temp_cli/bashwink-phase3`) |
| Package version | `0.2.0-alpha.3` |
| Host | macOS `27.0.1`, `arm64` (Apple Silicon) |
| Runtimes | Node `v26.7.0`, bun `1.4.4`, npm `11.19.0` |
| Scope | macOS Apple Silicon only. Linux, Windows and Intel Mac deferred. |

## Baseline at `ef265d9` (before feature work)

A fresh comparable run controls the verdict for this revision.

| Command | Exit | Result |
| --- | --- | --- |
| `bun test ./packages/bw-cli ./packages/bw-evidence` | 0 | 686 pass, 0 fail, 50 files |
| `npm run typecheck` | 0 | both workspaces |
| `npm run lint` | 0 | `oxlint --deny-warnings` |
| `npm run format` | 0 | 124 files formatted |
| `npm run test:standalone` | 0 | 89/89 |
| `npm run test:standalone:install` | 0 | lifecycle |
| `npm run test:standalone:independence` | 0 | no vendor/runtime deps |
| `npm run test:standalone:e2e` | 0 | 12/12 real PTY |
| `npm run verify:docs` | 0 | Audit: PASS |
| `python3 scripts/generate_status_summary.py --check` | 0 | block matches the CSV |

**Unscoped `bun test` (repo root, no path) is not a gate and is recorded separately.** It collects
`vendor/engine/**` suites and does not terminate; the observed run produced ~633k characters
including `ERR_UNSUPPORTED_ESM_URL_SCHEME` for `bun:` imports. The scoped command above is the
first-party gate.

## Ticket ledger

| ID | Deps | Acceptance (short) | Status | Verification | Evidence | Commit |
| --- | --- | --- | --- | --- | --- | --- |
| BW-021 | BW-012 | Duplicate repos, renames, conflicting facts and migration are covered by tests | **Done** | `node --test …/memory.test.ts` 11/11; `bun test …/memory.test.ts` 11/11; typecheck 0; lint 0; format 0 | `packages/bw-cli/src/standalone/memory.ts`, `packages/bw-cli/test/standalone/memory.test.ts` | `ca0ffe2` |
| BW-022 | BW-014; BW-021 | Extraction never commits durable entries directly; all candidates have sources and types | **Done** | `node --test …/memory-candidates.test.ts` 10/10; `bun test …` 10/10; typecheck 0; lint 0; format 0 | `packages/bw-cli/src/standalone/memory-candidates.ts`, `packages/bw-cli/test/standalone/memory-candidates.test.ts` | `64fcb85` |
| BW-023 | BW-022 | Rejected/deleted absent from retrieval; editing and batch review covered | **Done** | `memory-review.test.ts` 7/7, `memory-cli.test.ts` 5/5 (node and bun); typecheck 0; lint 0; format 0 | `memory-review.ts`, `memory-cli.ts`, `terminal.ts` (`bashwink memory …`) | `08a2507` |
| BW-024 | BW-021; BW-023 | SQLite FTS5 recall and injection budget | **Done** | Node search 3/3; task loop 21/21; Bun focused 24/24; standalone 131/131; typecheck, lint, format, install, independence and E2E exited 0 | `memory-search.ts`, `memory-search.test.ts`, `task-loop.test.ts` | working tree |
| BW-025 | BW-024 | Contradiction, expiry and source drift | Not started | — | — | — |
| BW-026 | BW-022; BW-023 | Skills proposal engine and diff review | Not started | — | — | — |
| BW-027 | BW-018; BW-026 | Skill trust and execution protections | Not started | — | — | — |
| BW-028 | BW-024; BW-025 | Second-session memory benchmark | Not started | — | — | — |
| BW-029 | BW-023 | Memory privacy/deletion/export audit | Not started | — | — | — |
| BW-030 | BW-014; BW-018 | Mock backend runs and can be terminated; policy check precedes backend execution | **Done** | `execution-backend.test.ts` 5/5 (terminate + reap); new denial test in `task-loop.test.ts` (20/20 under node and bun) proves a declined command never writes its marker while an approved one does, recorded `denied`/`not_run` | `packages/bw-cli/src/execution-backend.ts`, `packages/bw-cli/test/standalone/task-loop.test.ts` | `def9749` |
| BW-062 | BW-030; BW-060 | Verifier report tagged independent; cannot edit author evidence or test baseline | **Done** | `verifier.test.ts` 4/4 (node and bun); typecheck 0; lint 0; format 0 | `packages/bw-cli/src/standalone/verifier.ts` | `f8b64e3` |
| BW-063 | BW-057; BW-062 | Baseline versus candidate verifier | Not started | — | — | — |
| BW-064 | BW-055; BW-062 | Risk-based verification governor | Not started | — | — | — |
| BW-065 | BW-060; BW-063 | ReviewPack navigable change explanation | Not started | — | — | — |
| BW-068 | BW-021; BW-057 | Branch- and hash-aware context references | Not started | — | — | — |
| BW-069 | BW-068 | ImpactMap minimal dependency and test graph | Not started | — | — | — |
| BW-070 | BW-024; BW-068 | Memory freshness and conflict constraints | Not started | — | — | — |
| BW-071 | BW-023; BW-063 | Verified failure and regression memory | Not started | — | — | — |
| BW-077 | BW-026; BW-071 | Skill promotion evaluation gate | Not started | — | — | — |

## Phase 3 gate criteria — evidence state

| Criterion | State |
| --- | --- |
| Branch/source change makes stale memory rejected or flagged | **Not met.** Provenance (branch, commit, file hashes) is recorded by BW-021, but nothing evaluates it yet; that is BW-025/BW-070. |
| Independent checker cannot alter author evidence or baseline | **Met.** BW-062 refuses writes into the evidence tree or onto the baseline at runtime and re-reads both digests after writing its report. |
| Baseline-versus-candidate separates pre-existing failures from regressions | **Not met.** BW-063 not started. |
| Unverified memory and skills cannot gain trust automatically | **Partially met.** BW-021 enforces it for memory records (`setMemoryTrust` refuses `trusted` without evidence; parsed stores default to `unverified`). Skills are untouched — BW-027. |
| ImpactMap reports uncovered dependencies and uncertainty | **Not met.** BW-069 not started. |

## Requested semantic memory follow-up

A bundled, locally executed MiniLM model now augments FTS retrieval for reviewed
project notes. The implementation, package license notices, Mac tests, and
five-case exploratory comparison are recorded in `TEST_EVIDENCE.md` and
`DECISIONS.md`. BW-052 is In progress because its opt-in requirement and
independent benchmark remain open. Node 22.13's SQLite lacks FTS5 on this Mac,
so that environment uses a bounded local keyword fallback.

## Carried-forward Phase 2 items (still open)

- Cross-platform qualification: `linux-x64`, `linux-arm64`, `darwin-x64`, `win32-x64`.
- Windows-only CI failures observed at `675df01` (`…reported as exploratory`, `approval requests
  include the proposed action's purpose`) — not reproducible on this host.
- Live-provider coding and review workflows (only a connection probe has ever been recorded).
- Application-controlled transcript viewport.
- Native Node spec-reporter support in the results card (users on Node 26 get raw output).
