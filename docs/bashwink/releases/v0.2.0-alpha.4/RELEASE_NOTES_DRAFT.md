# v0.2.0-alpha.4 — release notes (DRAFT)

> **Status: DRAFT — not released.** This file records what changed for the
> standalone `0.2.0-alpha.4` candidate (`fed1911`) and what was verified on the
> build host. It is not a release announcement. The T24 matrix still rates
> general release **BLOCKED** (sign-off on other platforms in #121 and #140, a live
> provider session in #122, the Windows full CLI suite in #135, a fresh external
> security review, seven Phase 3 BW rows `In progress`). Nothing here authorizes
> publication, signing-key use or a remote release.

- Candidate: `fed1911` (standalone package version `0.2.0-alpha.4`). It replaces `97ca728`
  (sha256 `c1c8ff9e…`), which predates the fixes of 29 to 31 December.
- Artifact: `bashwink-0.2.0-alpha.4.tgz`, sha256
  `61e0a4902b2ded5b4f630b2fa17f639f2ec193241cff64b85ca2a0bc261598a6`
  (74 TS sources compiled with Node 22.13.0, 0 runtime npm dependencies)
- Host: macOS arm64 · Node 22.13.0, 22.23.2 and 24.19.0 · evidence:
  `docs/bashwink/reports/T24_RELEASE_CANDIDATE_MATRIX.md`,
  `docs/bashwink/TEST_EVIDENCE.md`

## Changes since the previous candidate (`97ca728`)

Behaviour you may notice:

- **`verified` is stricter.** It needs a test that was seen passing, a manual review, or the exact
  command of an approved contract criterion. Lint and type checks are labelled as such and no longer
  count as tests. A change checked only by a file of bare assertions is now `done_unverified`.
- **More test runners are read.** Go, Cargo and Mocha summaries are parsed. A test command that exits 0
  without a readable summary is `not parsed`: neither passed nor failed.
- **Auto mode asks more often.** It still runs edits, read-only commands and the project's own tests on an
  unchanged tree. Other known commands, and tests after a change, go to Guardian, which now sees what the
  run changed. Unknown programs and workspace scripts always ask.
- **Smart mode asks less often.** Low-risk commands such as `ls` and `git log` run without a prompt.
- **Credentials are harder to reach.** Command arguments are resolved, links included, before they are
  judged. Credential folders are refused, and a path outside the workspace asks every time.
- **`.env` files ask before they are read** by `read_file` or by a command that names them, in every mode.
  `search_code` and generated programs skip them. A recursive command such as `grep -r x .` does not ask;
  its output is only masked.
- **More secrets are hidden** before text reaches the model or the evidence log: more key formats,
  passwords in URLs and settings named like a secret. An edit that would write `[REDACTED]` over a hidden
  value is refused.
- **A contract allows a program, not a file name.** A workspace script called `npm` no longer passes as `npm`.
- **The evidence log refuses to grow after it was cut short** while a recorder had it open.

Fixes:

- A slow `git status` no longer fakes or hides file changes, and `list_files` keeps tracked files.
- Programs started through links work, including `cargo` under rustup and Python virtual environments.
- Each provider address gets 1 s to connect instead of 250 ms.
- Windows: the keyboard stays alive between prompts, and the run ledger waits for a reader.
- macOS: a sandboxed command's descendants are stopped sooner after a timeout.
- A command typed in full runs itself instead of the first fuzzy match. The cancel notice clears, and the
  SQLite warning on Node 22.13 is gone.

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
- **R12 release qualification** — T24 matrix refreshed for each candidate; skill
  rollback drill automated; third-party notices verified against packaged
  bytes; historical data-format matrix test added.

Also included: Windows lock contention (`EPERM`/`EACCES`/`EBUSY` from
`open(O_CREAT|O_EXCL)`) treated as contention in the file lock and session
lock, which turned the hosted Windows node-24 standalone job green.

## Verification summary

On the build host (macOS arm64), for this archive or its source:

- standalone: 803 tests, 799 passed, 0 failed, 4 skipped, on Node 22.13.0, 22.23.2 and 24.19.0. The four
  skipped tests need native Windows or `/proc`.
- evidence 94/94, run once with Bun
- original checks 9/9 and follow-up checks 20/20 (source and installed package) on all three Node versions
- on Node 22.13.0: verifier audit 13/13, terminal end-to-end 14/14, and install, upgrade, uninstall,
  rollback, notices and independence all pass

On GitHub's machines, for the same commit but not this exact archive:

- `verify` run `52913078519`: every gate passed on Linux x64, macOS arm64 and Windows x64. The full CLI suite
  on Windows failed. It is informational (#135).

## Known limitations / not done

- This archive has not been signed off on Linux, Windows or Intel Macs (#121, #140). Linux ARM64 and
  Intel Macs last passed on GitHub's machines on 29 December, on the tree of `d0d859b`, before later fixes. They need a
  rerun.
- No live provider session has been run with this archive (#122).
- Per-host endpoint capability measurement was not performed (no loopback
  OpenAI-compatible endpoint on the build host; needs a user-supplied endpoint
  and consent).
- No live/held-out model corpus was evaluated (mock-only scorer; cost-bearing
  runs need separate authorization).
- No fresh external security review/red-team pass on this candidate.
- The legacy npm/OpenCode bundle notices are outside this standalone alpha and
  remain open; segments-v2 recorder format is deferred.
