# v0.2.0-alpha.4 — release notes (DRAFT)

> **Status: DRAFT — not released.** This file records what changed for the
> standalone `0.2.0-alpha.4` candidate (`97ca728`) and what was verified on the
> build host. It is not a release announcement. The T24 matrix still rates
> general release **BLOCKED** (cross-host qualification in #140, fresh external
> security review, seven Phase 3 BW rows `In progress`). Nothing here authorizes
> publication, signing-key use or a remote release.

- Candidate: `97ca728` (standalone package version `0.2.0-alpha.4`)
- Artifact: `bashwink-0.2.0-alpha.4.tgz`, sha256
  `c1c8ff9e52e59dceb9716a5f549e75bfa510ddc6eea015917dc0ddfdcf733232`
  (72 TS sources compiled with Node 22.13.0, 0 runtime npm dependencies)
- Host: macOS arm64 · Node 22.13.0 and 24.19.0 · evidence:
  `docs/bashwink/reports/T24_RELEASE_CANDIDATE_MATRIX.md`,
  `docs/bashwink/TEST_EVIDENCE.md`

## Changes since the reviewed baseline (`b810dd6`)

Corrective follow-up R00–R12 (see `docs/bashwink/reports/PHASE3_KIT_PROGRESS.md`
for the full ledger):

- **R00 test hygiene** — root `test` script runs the CLI and evidence suites;
  TAP/spec result parsing fails closed on incomplete output; secret-scan-safe
  fixtures are assembled at runtime.
- **R01 claim evaluation** — verdicts derive from one pure evaluator with a
  frozen requested-test-file scope; installed-package and exported-bundle
  evidence paths covered.
- **R02 first-run pickers/wizard** — drafts persist only up to the destination
  consent step; cancelling leaves disk byte-identical.
- **R03 memory integrity** — stable check identity for verified failures,
  post-rank eligibility revalidation, cache digest covers subject and scope,
  journaled memory transaction with crash replay.
- **R04 code search** — versioned pagination cursor, single effective tool
  registry per mode, per-file read-authority gate before opening results.
- **R05 retry intent + extraction** — the true task is pinned by stable identity
  (`task:<runId>`); synthetic retry notices are unprotected and evictable;
  result assembly (`composeTaskResult`), incremental streaming preview and the
  context builder (`task-context.ts`) are extracted from `runTask`.
- **R06 provider capabilities + usage accounting** — model-specific output-limit
  field (`max_completion_tokens` for o-series/gpt-5, `max_tokens` otherwise and
  for Anthropic), explicit `providerCapabilityProfile`, attempt ledger that
  reserves before send, settles once, keeps uncertain charges and reconciles
  after restart; missing usage stays unknown, distinct from zero.
- **R07 digest policy** — explicit > environment > bounded default; refusal
  messages name the lever; cross-policy tree comparison is refused instead of
  silently comparing.
- **R08 verification governor** — successor audit split into refusal discipline
  vs measured positive enforcement (exit 3 when the host cannot enforce);
  tree-bound reviewer risk aggregation; the process tracker no longer retains
  env-bearing `ps` output.
- **R09 reservation ids** — UUID per logical reservation; explicit `--call`
  remains the idempotency key.
- **R10 recorder benchmark** — five-run measurement recorded (median append p50
  18.56 ms @10k events, verify 89.8 ms, 10,025 verified entries); segment format
  v2 deferred with revisit triggers.
- **R11 evaluation scorer** — exact expected-tuple validation, declared-manifest
  per-model strata for two-model corpora (no pooled rates), failure-inclusive
  efficiency, task-level bootstrap CI; mock-only, no capability ranking.
- **R12 release qualification** — T24 matrix refreshed for `97ca728`; skill
  rollback drill automated; third-party notices verified against packaged
  bytes; historical data-format matrix test added.

Also included: Windows lock contention (`EPERM`/`EACCES`/`EBUSY` from
`open(O_CREAT|O_EXCL)`) treated as contention in the file lock and session
lock, which turned the hosted Windows node-24 standalone job green.

## Verification summary (candidate build, local host)

- standalone 727/727 (Node 22.13.0 and 24.19.0); evidence 89/89; orig-9 9/9
- installed follow-up checks 20/20 (fresh temp prefix); source follow-up 20/20
- successor audit 13/13; skill rollback drill PASS; notices PASS
- real PTY E2E 13/13; independence PASS; install/upgrade/uninstall PASS
- hosted verify workflow run `50063606554` (head `97ca728`):
  completed / success — 23 gate jobs green; only the informational Windows
  full-CLI job is red (non-gate, tracked in #140/#135)

## Known limitations / not done

- **Do not distribute the archive above.** Candidate `97ca728` was built before the review of
  2026-12-29. The fixes that followed (#142 to #146) are on `main` only, so alpha.4 needs a new build,
  new digests and a new verification summary.
- A slow `git status` can make a run miss a real file change or report one that did not happen
  (fix in #141, not merged when this was written).
- The evidence log cannot show that entries were removed from its end after a run, and it is never
  rotated, so each entry takes longer to write as the log grows.
- Report security problems as [SECURITY.md](../../../../SECURITY.md) describes.
- Linux x64, Windows x64 and macOS Intel qualification is not performed on this
  host and is delegated to device owners in issue #140.
- Per-host endpoint capability measurement was not performed (no loopback
  OpenAI-compatible endpoint on the build host; needs a user-supplied endpoint
  and consent).
- No live/held-out model corpus was evaluated (mock-only scorer; cost-bearing
  runs need separate authorization).
- No fresh external security review/red-team pass on this candidate.
- The legacy npm/OpenCode bundle notices are outside this standalone alpha and
  remain open; segments-v2 recorder format is deferred.
