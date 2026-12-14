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
| BW-032 | Sandbox threat and platform qualification | BW-031 | Not started | — | — |
| BW-033 | Child-task envelope and budget policy | BW-013; BW-018 | Not started | — | — |
| BW-034 | Worktree per writer and branch naming | BW-033 | Not started | — | — |
| BW-035 | Coordinator scheduler (maximum two writers) | BW-016; BW-034 | Not started | — | — |
| BW-036 | Child artifact and evidence contract | BW-015; BW-035 | Not started | — | — |
| BW-037 | Integration/merge coordinator | BW-034; BW-036 | Not started | — | — |
| BW-038 | Multi-agent task fixture suite | BW-037 | Not started | — | — |
| BW-073 | Child-agent capability subset contracts | BW-033; BW-066 | Not started | — | — |
| BW-074 | Sandbox network and credential test suite | BW-031; BW-073 | Not started | — | — |
| BW-072 | MCP/skill fingerprint and trust audit | BW-027; BW-066 | Not started | — | — |
| BW-078 | Machine-readable session handoff baton | BW-019; BW-068 | Not started | — | — |
| BW-079 | Causal debug mode hypothesis ledger | BW-055; BW-076 | Not started | — | — |
| BW-097 | Concurrent evidence and shared budget reservations | BW-014; BW-015; BW-075; BW-078; BW-094 | Not started | — | — |
| BW-098 | Isolated execute_code and tool composition | BW-030; BW-032; BW-074; BW-096; BW-097 | Not started | — | — |
| BW-099 | Delegation decisions and separate worker prompts | BW-033; BW-073; BW-093; BW-097 | Not started | — | — |
| BW-100 | Shared agent message board and wakeups | BW-035; BW-066; BW-078; BW-097 | Not started | — | — |
| BW-101 | Live team console and operator controls | BW-036; BW-096; BW-100 | Not started | — | — |
| BW-102 | Review and reuse generated programs as skills | BW-026; BW-027; BW-072; BW-077; BW-098 | Not started | — | — |

## Gate criteria (honest state)

- Phase 3 gate: OPEN (unchanged; R3-002 implemented locally, awaiting the batched review).
- Phase 4: 1/19 Done (local evidence; CSV reconciliation at phase close).
- No Phase 4 ticket may be marked Done in the CSV until its acceptance evidence exists;
  CSV/status/manifest reconciliation happens at phase close (or per-ticket in a docs commit
  when a ticket genuinely completes).
