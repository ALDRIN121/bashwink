# Bashwink — Test Evidence Register

## 2026-12-01 — Provider connection cancellation

[#129](https://github.com/ALDRIN121/bashwink/issues/129) reproduced with a delayed
DNS lookup mapped to a loopback TCP listener. Before the fix, completion rejected
at its deadline and the listener then accepted a connection when the lookup was
released. After the fix, the same test observed zero accepted connections after
either a request timeout or user cancellation. A separate regression test
confirmed an elapsed-budget stop when the only provider attempt timed out.
Compressed response decoding, decoded byte limits and timeout after response
headers also passed.

On Apple Silicon:

| Command | Exit | Observed result |
| --- | ---: | --- |
| `bun run test:standalone` under Node 22.23.2 | 0 | 141 passed, 0 failed |
| Standalone test command under Node 22.13.0 | 0 | 141 passed, 0 failed |
| `bun run test:standalone:install` and `test:standalone:independence` | 0 | Both passed |
| `bun run test:standalone:e2e` | 0 | 12/12 real PTY scenarios passed |
| `bun run test:cli` and `test:evidence` | 0 | 649 and 89 passed |
| `bun run typecheck`, `lint`, `lint:gate`, `format`, `verify:docs` | 0 | All passed |

A bounded live-provider retest and hosted qualification remain pending.

## 2026-12-01 — Standalone dollar cap removal

The standalone CLI and task loop reject obsolete dollar caps before requesting
a model. The regression tests reproduced the prior acceptance of the flag and
programmatic limit and the prior loading of pricing from saved profiles. All
three cases passed after the removal. The built package returned exit 2 for the
old flag and environment variable with no task state written. Its help returned
exit 0 and listed request, token, and time limits.

On Apple Silicon with Node 22.23.2 and Bun 1.4.4:

| Command | Exit | Observed result |
| --- | ---: | --- |
| `npm run test:standalone` | 0 | 138 passed, 0 failed, 0 skipped |
| `npm run test:standalone:install` | 0 | Install lifecycle passed |
| `npm run test:standalone:independence` | 0 | Standalone install and coding without the vendored engine passed |
| `npm run test:standalone:e2e` | 0 | 12/12 real PTY scenarios passed |
| `bun run test:cli` | 0 | 646 passed, 0 failed |
| `bun run test:evidence` | 0 | 89 passed, 0 failed |
| `bun run typecheck`, `lint`, `lint:gate`, `format`, `verify:docs` | 0 | Passed, including the six lint-gate checks |
| `bun run test` | 130 | Stopped after vendored engine dependency errors and test timeouts |

Hosted platform and live-provider qualification remain open.

## 2026-11-29 — Memory Engine integration

The standalone CLI now connects the named Memory Engine through
`createMemoryEngine`, which exposes the existing task-loop context-provider
interface and allows a semantic ranker to be supplied by an integration.
`bashwink --help` and `bashwink memory` identify the feature.

On macOS arm64, typecheck, lint, format, documentation audit and status
summary checks exited 0. The standalone suite exited 0 (135/135), the installed
package lifecycle exited 0, and installed-terminal E2E exited 0 (12/12). The
focused engine test covers injection of a replacement ranker and reviewed
project memory returned as untrusted context.

## 2026-11-29 — Local semantic memory prototype

On macOS arm64 with Node 22.23.2, the bundled ONNX WebAssembly runtime and
quantized MiniLM model ran locally. The package tarball was approximately 19 MiB.
Five hand-selected paraphrase fixtures returned the expected note first for 5/5
semantic searches and 0/5 FTS searches. The 0.2 cutoff was tuned on this fixture,
so these results do not establish general retrieval quality.

`npm run test:standalone` exited 0 (134/134), `npm run test:standalone:e2e`
exited 0 (12/12), and `npm run test:standalone:install` exited 0 including a
model inference from the installed package. Typecheck, lint and format exited 0.
The clean-copy independence check exited 0. Node 22.23.2 and Bun focused memory tests passed.
Node 22.13.0 initially failed because its SQLite lacks FTS5; after adding a keyword
fallback, all six focused search and semantic tests exited 0 on Node 22.13.0.
The full scoped Bun suite exited 0 (731/731). The task-loop test passed with a
related memory whose text shares no query terms, proving semantic retrieval reaches
the model. The model runs only on reviewed, current-repository notes, with keyword
fallback if inference fails. Semantic vectors are cached only for the process lifetime.

## 2026-11-29 — BW-024 keyword memory recall

On macOS arm64, Node v22.23.2, the working tree based on `c0674fb` adds a bounded
in-memory SQLite FTS5 index for reviewed project memories and connects it to interactive
task context. Node focused search tests exited 0 (3/3), task-loop tests exited 0 (21/21),
and Bun focused tests exited 0 (24/24). `npm run test:standalone` exited 0 (131/131).
Typecheck, lint, format, standalone install, independence, and installed E2E (12/12)
each exited 0. The index is rebuilt from the store for each search. Staleness checks and
automatic candidate creation during a coding session remain Phase 3 follow-ups.

## 2026-11-29 — Standalone v0.2.0-alpha.3 Mac tag checks

Source revision `9989a6e`, macOS 27.0.1 arm64, Node `v22.23.2`, Bun `1.4.4`.
The installed-package fixtures ran against a loopback mock provider.

| Command | Exit | Result |
| --- | ---: | --- |
| `npm run typecheck` | 0 | CLI and evidence type checks passed. |
| `npm run lint` | 0 | Lint passed. |
| `npm run format` | 0 | All 124 files formatted. |
| `npm run test:standalone` | 0 | 89/89 passed. |
| `npm run test:standalone:install` | 0 | The alpha.3 tarball passed install, upgrade, and uninstall checks. |
| `npm run test:standalone:independence` | 0 | Clean-copy install, unit tests, and coding fixture passed. |
| `npm run test:standalone:e2e` | 0 | 12/12 installed real-PTY scenarios passed. |
| `npm run verify:docs` | 0 | Audit passed. |
| `python3 scripts/generate_status_summary.py --check` | 0 | Generated status matches the task register. |
| `bun test ./packages/bw-cli ./packages/bw-evidence` | 0 | 686/686 first-party tests passed. |

The Phase 2 Mac gate passed. Cross-platform and live-provider workflow qualification,
the transcript viewport, and native Node spec-reporter support remain open.

## 2026-11-29 — Phase 2 Mac qualification re-run (candidate `16a6980`)

Baseline `675df01` was red locally and in CI. Repairs are test-side only: the installed E2E waited
on the summary labels `675df01` renamed (`Outcome` -> `Status`, `Claim` -> `Evidence`); the new
exploratory-failure fixture ran `--test` through `process.execPath`, which is `bun` under `bun test`
and exits 1; and `node --test` emits the spec reporter on Node 26, so the TAP card never rendered
locally. The E2E now forces `--test-reporter=tap` and the fixture names a node runtime. The
setup-cancel scenario proves behaviour: it types a unique token after cancelling setup, waits for
the composer to echo it, clears it and exits.

On `darwin-arm64` (macOS `27.0.1`, Node `v26.7.0`, bun `1.4.4`), every command below exited 0:
`npm run typecheck`, `npm run lint`, `npm run format`, `npm run test:standalone` (89/89),
`npm run test:standalone:install`, `npm run test:standalone:independence`,
`npm run test:standalone:e2e` (12/12), `npm run verify:docs`, and
`python3 scripts/generate_status_summary.py --check`. Full ledger:
[reports/PHASE2_PROGRESS.md](reports/PHASE2_PROGRESS.md).

Cross-platform qualification and a live coding/review workflow remain unverified. The Windows-only
CI failures at the baseline are recorded as deferred; they cannot be reproduced on this host.
## 2026-12-13 — Phase 3 implementation handoff

Environment was macOS arm64 and Node v22.23.2 on the existing dirty working tree. No commit was created. BW-092 and BW-093 are in progress, as is BW-030. BW-094 is not started.

- The T092-01 probe command under [criterion binding probe](#criterion-binding-probe) exited 0 and printed `done_unverified`, with the comma criterion `passed` and the unbound newline criterion `not_run`.
- `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/criterion-integration.test.ts packages/bw-cli/test/standalone/criterion-proof.test.ts packages/bw-cli/test/standalone/workspace-digest.test.ts packages/bw-cli/test/standalone/contract-summary.test.ts packages/bw-cli/test/standalone/execution-backend.test.ts packages/bw-cli/test/standalone/planner.test.ts` exited 0 with 19 passed, 0 failed and 0 skipped on the saved working tree.
- `npm run test:standalone` with loopback access exited 0 with 130 passed, 0 failed and 0 skipped. Source files were being edited concurrently while that run started, so rerun it after review on the final tree.
- `npm run typecheck`, `npm run lint`, `python3 scripts/generate_status_summary.py --check` and `git -c core.fsmonitor=false diff --check` each exited 0 at handoff.
- `python3 scripts/verify_bashwink_docs.py --check-manifest` initially exited 1 because the task register changed after the last manifest refresh. Refresh the manifest after these documented changes and rerun the check.

Remaining work includes trusted attributed manual review, full adversarial proof and export tests, and review of the new receipt binding. The workspace digest deliberately refuses symlinks, oversized scans and other incomplete observations, which can leave normal projects unverified. It excludes `.git` and is not a claim of protection from concurrent same-user modification. The evidence chain is not signed. Existing version 1 verified receipts now fail independent verification; assess compatibility and migration explicitly. Backend cleanup failure must never count as a passing command. The local backend runs with host-user privileges and is not an OS sandbox.

The internal planner is not connected to a provider, `/plan`, permissions or dispatch. Its snapshot covers named paths and Git HEAD, rather than every file read, and the storage directory trust model and contract scope checks require work. Do not treat its draft approval as execution authority until those gaps are resolved.

## Criterion binding probe

13 December 2026 · BW-092 · Open regression · macOS 27.0.1 arm64, Node v22.23.2, working tree on `675df016911801b119fc5d7b9239a5b1ed8a545d` with existing uncommitted changes. This is a roadmap check, separate from release qualification.

Run the [T092-01 example](../superpowers/plans/2026-12-13-bashwink-harness.md#bw-092-criterion-evidence) from the repository root. It creates and removes a private temporary fixture, uses a scripted completion provider and runs real Node tests.

```sh
sed -n '/^<!-- BEGIN T092-01 -->$/,/^<!-- END T092-01 -->$/p' docs/superpowers/plans/2026-12-13-bashwink-harness.md | sed '1,2d;$d;/^```$/d' | node --disable-warning=ExperimentalWarning --experimental-strip-types --input-type=module
```

**Observed exit 1.** Independently, the comma test exited 0 and the newline test exited 1 with `ERR_ASSERTION`. The standalone task executed only the comma command, which exited 0. It returned `verified` with both criteria marked `passed`. The regression assertion expected `not_run` for the unbound newline criterion and failed. The expected aggregate is `done_unverified`. In a separate control with an explicit newline command binding and only the comma command run by Bashwink, the unrun criterion stayed `not_run` and the aggregate was `done_unverified`. No production fix or Phase 3 pass is claimed.

### Existing suite and roadmap checks

```sh
node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/task-loop.test.ts packages/bw-cli/test/standalone/phase2-guards.test.ts packages/bw-cli/test/standalone/audit-regressions.test.ts packages/bw-cli/test/standalone/command-cancellation.test.ts
```

The sandboxed run exited 1 with 40 passes and three mock-server bind errors (`listen EPERM` on loopback). The identical command with loopback access exited 0 with **43 passed, 0 failed, 0 skipped**. This suite does not include the new Markdown probe.

- `python3 scripts/verify_bashwink_docs.py --check-manifest` initially exited 1 on the pre-existing register and gate checklist hashes. The original audit also rejected the expanded register at 103 rows. After extending the checks and running `python3 scripts/refresh_docs_manifest.py --write` (exit 0), the ordinary and strict documentation audits exited 0.
- `python3 scripts/generate_status_summary.py --write` and `python3 scripts/generate_status_summary.py --check` exited 0. All 91 existing statuses were preserved. Eight existing rows gained prerequisites. Twelve new tasks are `Not started`.
- In a disposable copy, the strict audit exited 1 for each of nine independent mutations. These removed a Guardian test, duplicated a task card, introduced a cycle, introduced a later-phase dependency, referenced a missing task, changed a phase total, removed sandbox prerequisites from a phase table, changed the manifest count or changed the roadmap without refreshing its hash. It exited 0 on the intact copy.
- `git -c core.fsmonitor=false diff --check` exited 0 after removing whitespace introduced on edited dependency lines. The [79 named cases](../superpowers/plans/2026-12-13-bashwink-harness.md) describe test coverage to implement, including 47 for BW-092–103. They are not a passing suite.

## 2026-12-03 — Apple Silicon qualification and live response streaming

Candidate `5e77ec8aee444d8b53f38a9df5e0a3b94d1dd886` is a local snapshot of the existing streaming source and test changes on GitHub `main` at `675257e8419f00193ad7bb36d8e43662e3c3bbe3`. The installed package built as `0.2.0-alpha.3`. The host was macOS 27.0.1 (26A434), arm64.

| Command | Node 22.13.0 | Node 22.23.2 |
| --- | --- | --- |
| `npm run test:standalone` | Exit 0, 142 passed, 0 failed, 0 skipped | Exit 0, 142 passed, 0 failed, 0 skipped |
| `npm run test:standalone:install` | Exit 0 | Exit 0 |
| `npm run test:standalone:e2e` | Exit 0, 12/12 real PTY scenarios | Exit 0, 12/12 real PTY scenarios |
| `npm run test:standalone:independence` | Exit 0 | Exit 0 |

`python3 scripts/verify_bashwink_docs.py` exited 0. For the live checks, `node scripts/standalone/build.mjs --install` exited 0 with an isolated npm prefix. The installed CLI ran in a real PTY on Node 22.23.2 against `api.commandcode.ai`, model `deepseek/deepseek-v4.1-flash`, in a disposable read-only workspace. Each run had a one-request limit, a 1,100-output-token cap, and a 30-second deadline. The two harness setup attempts made no provider requests. A longer cancellation prompt reached the token cap before returning visible text, so it did not exercise streaming cancellation.

- **Stream to completion.** The preview appeared at 3.95 seconds and the run completed at 6.88 seconds from PTY launch. Non-ASCII text and the final marker rendered. The run recorded 1 request, 1,184 input tokens and 418 output tokens, with no file changes. Its claim was `done_unverified` because it was a text-only run. Run `bw-2026-12-03T18-11-51-744Z-c13254`.
- **Cancel an active stream.** Ctrl+C was sent at the first visible preview and `cancelled` rendered about 11 ms later. The run recorded 1 request, no provider token usage before cancellation, and no file changes. Run `bw-2026-12-03T18-12-27-135Z-4719cb`.

The CLI exited 0 after `/exit` in both cases. `bashwink evidence verify`, `bashwink proof verify`, and `bashwink evidence export` exited 0 for each run. The credential value was absent from the captured terminal output, run and session files, evidence, and exported JSON. These runs cover streaming, visible text, and cancellation on one live provider. WSL2 and native Windows qualification on this snapshot remain open.

## 2026-11-29 — Live response activity

The task loop requests streamed response text when an event listener is present and sends a bounded, redacted preview to the terminal activity row. The row shows a waiting message before response text arrives and stays available for cancellation. A trailing buffer delays preview text to avoid exposing a credential split across stream chunks. `npm run test:standalone` exited 0 (90/90, with loopback access), including streamed provider delta parsing and task-loop preview/redaction tests. `bun run --cwd packages/bw-cli typecheck` exited 0. Live-provider behavior and terminal rendering with a live provider remain unverified. Providers that do not stream text show the waiting activity until the response arrives; hidden model reasoning is not included.

## 2026-11-29 — Task verification and evidence assessment

The model is instructed to identify expected outcomes, run task-appropriate checks and disclose blockers. After an edit with no command attempt, the loop makes one bounded request to attempt verification or explain the blocker. The proof pack leaves runs with no successful command unverified and requires a recognized passing suite for changed files. A root `git status` exit 128 in a non-Git workspace is retained as an exploratory failure. The terminal displays evidence status and recorded command results. `npm run test:standalone` exited 0 (89/89) using loopback access. Live-provider behavior and full application user-flow verification remain unverified. The follow-up is model-guided, and command exit codes alone do not establish task correctness.

## 2026-11-29 — Approval purpose

Edit and command tool calls accept an optional short purpose displayed at approval, including the workspace trust edit prompt. Missing purposes are disclosed, and displayed text is sanitized and bounded. `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/task-loop.test.ts` exited 0 (16/16), `npm run test:standalone` exited 0 (86/86 with loopback access), and `bun run --cwd packages/bw-cli typecheck` exited 0. The task-loop test checks distinct edit and command purposes; live model compliance and terminal rendering with a live provider remain unverified. The cost-budget fixture was adjusted to account for the larger tool schemas while retaining its reduced-output-cap assertions.

## 2026-11-29 — Investigation progress

The task prompt asks the model to share findings grounded in tool results and provide a complete final answer. The existing progress event carries intermediate text and the conversation retains it. `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/task-loop.test.ts` exited 0 (15/15). `npm run test:standalone` exited 0 (85/85) with local loopback access, and `bun run --cwd packages/bw-cli typecheck` exited 0. The first sandboxed full-suite run exited 1 because loopback binds returned EPERM. No live-model replay was performed, so adherence to the prompt remains unverified.

## 2026-11-29 — Model context targets

On macOS, the standalone suite exited 0 (84/84), the installed-package E2E suite exited 0 (12/12), and typecheck, lint and format checks exited 0. Tests exercise 60% targets for 26K and 1M windows, the 256K fallback, an environment override, model-discovery persistence, model switching, and stopping before an oversized estimated request. Model-window discovery depends on the provider returning a recognized context-window field during explicit discovery. No live provider context metadata was verified in this run.

## 2026-11-29 — Running composer follow-up

On macOS, the standalone suite exited 0 with 81/81 tests, and the installed-package end-to-end suite exited 0 with 12/12 scenarios. Typecheck, lint, format and documentation audit exited 0. Shift+Tab updates permissions for subsequent tool calls, the status row remains visible while running, and the default request limit is 150. Native terminal scrollback still moves the composer with the terminal screen; an application-controlled transcript viewport remains open.

## 2026-11-29 — Review workflow follow-up

On macOS, `npm run test:standalone` exited 0 with 79/79 tests passing when local loopback was available. In the restricted environment it exited 1 with 13 failures caused by `listen EPERM` on 127.0.0.1. `bun run typecheck`, `bun run lint`, `bun run format`, and `python3 scripts/verify_bashwink_docs.py` each exited 0. Phase 2 cross-platform and live-provider qualification remain open.

The standalone package built successfully with a temporary npm cache. Earlier `npm run test:standalone:e2e` runs exited 1, exposing terminal synchronization failures.

Follow-up: after correcting additional PTY waits, `npm run test:standalone:e2e` exited 0 with 12/12 scenarios passing on macOS using loopback access. After explicit user authorization, `node build/standalone/package/bin/bashwink.js test` exited 0 against the configured CommandCode endpoint and `deepseek/deepseek-v4.1-flash`: connection verified, tool support reported supported, 105 models visible, and 47 tokens reported. This connection check did not exercise a live coding or review session.

Git baseline follow-up: the focused task-loop suite exited 0 (11/11); `bun run typecheck`, `bun run lint`, `bun run format`, documentation audit, and `npm run test:standalone:e2e` (12/12) exited 0. The built package was installed into the existing local Node prefix, and `bashwink --version` exited 0. Installed code contains the Git baseline guidance. A live review of that guidance remains unverified.

## v0.2.0-alpha.1 Standalone Coding Alpha (2026-11-25)

Target host: macOS Apple Silicon (`darwin-arm64`), tested on both Node `v22.13.0` (lowest advertised minimum) and Node `v22.23.2`, zero Bun/OpenCode/Hermes/Pi runtime dependencies (`ADR-015`). Cross-platform Linux, macOS Intel, and Windows targets remain `UNVERIFIED` until run on those hosts/runners.

| Command or control | Exit | Result |
| --- | ---: | --- |
| `node --experimental-strip-types --test packages/bw-cli/test/standalone/*.test.ts` (`npm run test:standalone`, `v22.13.0` & `v22.23.2`) | 0 | 16 passed, 0 failed (incl. cost-cap overrun regression enforcing estimated input cost + remaining output allowance before every request and clamping request `max_tokens`) |
| `./node_modules/.bin/tsc -p packages/bw-cli/tsconfig.standalone.json` | 0 | 0 type errors across standalone runtime, reused `paths`/`trust`/`test-changes`/`recorder`/`scope`, and tests |
| `./node_modules/.bin/oxlint --deny-warnings packages/bw-cli/src/standalone packages/bw-cli/test/standalone` | 0 | 0 warnings, 0 errors across 13 files |
| `npm run test:standalone:install` (`v22.13.0` & `v22.23.2`) | 0 | Built `build/standalone/bashwink-0.2.0-alpha.1.tgz`, verified `SHA256SUMS` and `nodeRequired: >=22.13.0`, installed with `npm_config_ignore_scripts=true` into a space prefix, checked `--version`, `doctor`, `--sandbox` (exit 3), removed legacy commands (exit 2), repeat upgrade preservation, corrupt tarball safety, auditor negative controls, `npm uninstall -g bashwink` |
| `npm run test:standalone:e2e` (`v22.13.0` & `v22.23.2`) | 0 | Installed `bashwink` in real PTY (`TERM=xterm-256color`) with `NODE_OPTIONS` process-level `fetch` + `net.Socket.prototype.connect` egress probe (plus negative control catching `api.openai.com`): 0 outbound connections on cancel, setup+save before prompt, relaunch, or `setup` cancel; exact 1 request to selected target host on prompt; resize `24x80`; Git red->green fix + independent `node --test` rerun + `bashwink evidence verify`; declined edit unchanged; exit 9; `Ctrl+C` cancellation. Windows native ConPTY test (`scripts/standalone/test-windows-terminal.ps1`) added for `windows-latest` CI/manual runs |
| `npm run test:standalone:independence` (`v22.13.0` & `v22.23.2`) | 0 | Clean repo copy with `vendor/`, `node_modules/`, `build/`, `.bun/`, `fixtures/` physically removed and `PATH` scrubbed of OpenCode/Hermes/Pi/Bun: `npm run install:local`, `--version`, `doctor`, `npm run test:standalone`, and installed red->green coding fixture all passed |

## v0.1.0-alpha.1 RC2 (2026-11-25)

Candidate `20c8473b9a2b3bbff8f413a7e85acad5d7016007`, archive SHA-256
`8acedf7f7ed1461cb9f6a065c06c096ce890e478879b5bc5950b1d40680c68be` (byte-identical across two builds). macOS 27.0.1
(26A434), Apple M1, Docker present (not a clean host). Local runs, **not** hosted CI. Logs:
`releases/v0.1.0-alpha.1/rc2/evidence/`; narrative: [RC2 report](releases/v0.1.0-alpha.1/rc2/RC2_REPORT.md).

| Command or control | Exit | Result |
| --- | ---: | --- |
| `bun test packages` | 0 | 515 pass, 0 fail (493 at RC1 plus stage registry 19, tui-mode 2, real-host refusal 1) |
| Typecheck, Oxlint, format, lint negative controls, docs audit, register check, licence scope, gate tests | 0 each | pass |
| `test_permission_dialogs.py` | 0 | 5 tests, from the real failing event sequence |
| Runtime health, tool lifecycle, contract, idempotent resume, TUI entry (archive's FFmpeg-free macOS runtime) | 0 each | 11, 19, 14, 10; TUI renders |
| `vm-boundary.py` basic, `--repeat 20` guest TUI, project sessions + relay | 0 each | pass; 20/20 boots |
| Guest TUI fixture, 40 boots (fix) / 40 boots (old logic as control) | 0 / 1 | **40 pass** / **2 fail, 38 pass** |
| `release_first_run.py` (quiet machine) | 0 | 25 stages pass incl. purge leaving 28 pre-existing stage directories untouched |
| `release_unrestricted.py` | 0 | 15 checks incl. persistent indicator in home and session view |
| `vm-acceptance.py`, `vm_egress_probe.py` on the RC2 image | 0 each | 9 controls; egress denied |
| `lifecycle.py` | 0 | 38 checks (signals, stage recovery, 10 repeats, full HFS+ volume, failing VM owner) |
| `deadline.py` (real 30-minute deadline) | 0 | session saved by the guest at 1,746 s, exit 0 |
| Archive FFmpeg scan, reproducibility (`cmp` of two builds) | 0 each | no markers; byte-identical |
| Strict manifest check | see below | refreshed with `scripts/refresh_docs_manifest.py --write` after intentional doc edits |
| `verify_alpha_release.py` | 1 | refuses; every clean-host, live and CI row is BLOCKED/NOT_RUN |

Not run: hosted CI, a clean host, live coding with a real key, a real unqualified macOS build, exhaustion at
checkpoint-commit time, power loss, dependency vulnerability audit.

## v0.1.0-alpha.1 release candidate RC1 (2026-11-24 to 25)

Candidate commit `13f003de321977d13bfac3839b8b721a01a95cef`; archive
`bashwink-0.1.0-alpha.1-macos-arm64.tar.gz`, SHA-256
`f55db1940f917a7c41c91d12e9a2d1478ea91200a0c1bbee1fd65537cde486b2`. macOS 27.0.1 (26A434) arm64,
Apple M1, 8 GB, Bun 1.4.4, OpenCode 2.3.2. Run with `scripts/verify_candidate.sh` (local, **not**
hosted CI) on an engineering host that has Docker installed. Full results, tiers and
logs: [qualification results](releases/v0.1.0-alpha.1/QUALIFICATION_RESULTS.md) and
`releases/v0.1.0-alpha.1/evidence/`.

| Command or control | Exit | Observed result |
| --- | ---: | --- |
| `bun test packages` | 0 | 493 passed, 0 failed, 1,555 assertions, 30 files (448 baseline plus 45 new: release default 2, release mode 28, project structures 15) |
| Typecheck, Oxlint, `bun fmt --check`, `lint:gate` | 0 each | 78 files formatted; 6 lint negative controls passed |
| Documentation audit, register summary, licence scope, native and alpha gate tests | 0 each | `Audit: PASS`; 4 and 5 gate tests |
| Runtime health, tool lifecycle, contract, idempotent resume | 0 each | 11, 19, 14 and 10 checks, using the OpenCode binary from the archive |
| Development-build interactive entry PTY | 0 | git, non-git and nested directories |
| `vm-boundary.py` basic | 0 | forced stop, owner SIGKILL, launcher SIGKILL, SIGINT and timer (124); detached writer stopped each time |
| `vm-boundary.py --opencode-inputs` (legacy guest TUI) | **1** | **FAIL**, intermittent: the fixture did not observe the second permission dialog's options and the guest deadline ended the session. 5/6 and 9/10 passed on rerun; toast ruled out; cause unresolved |
| `vm-boundary.py --project-cli --relay-inputs` (fixture image) | 0 | project sessions, relay, apply recovery |
| `fixtures/release/release_first_run.py` | 0 | 21 stages PASS: checksum, tampered archive, install 5.7 s, damaged-directory refusal, tampered-asset refusal, no-provider refusal, auth setup, approval decline and accept, TUI with mode shown before and inside, stage removed, repeat launches, uninstall, purge |
| `fixtures/release/release_unrestricted.py` | 0 | 13 checks PASS: three wrong acknowledgments refused, typed phrase starts host mode, labelled, run record `unrestricted-host`, untrusted shell denied, trusted shell asks, decline and approve |
| `fixtures/release/vm-acceptance.py` (release image) | 0 | 9 controls: edit, approved tests, resume, launcher SIGKILL, corrupt and foreign state, SIGKILL during apply, review/conflict/apply, protected tests, no credential in guest |
| `fixtures/release/vm_egress_probe.py` (release image) | 0 | only `lo`, no route, outbound fetches unreachable, DNS fails, no host paths, user `nobody`, raw disk denied, no shared mounts |
| `fixtures/release/release_first_run.py` with an invalid key | 0 | live endpoint answered 401 `provider.auth`; 1 request, 0 tokens; read from the saved session |
| `fixtures/release/vm_perf.py` | 0 | see [performance](releases/v0.1.0-alpha.1/PERFORMANCE.md) |
| `python3 scripts/verify_alpha_release.py --revision <candidate>` | 1 | refuses: every clean-host, live-provider and CI row is BLOCKED or NOT_RUN (`evidence/gate-validator-output.txt`) |

Not run: hosted CI, a clean Apple Silicon host, live coding, model switching, live cancellation,
live rate limit (deliberately not provoked), power loss, a real unqualified macOS build, the
30-minute session deadline end to end, and a dependency vulnerability audit.

Two defects found and fixed while building the candidate: the shipped uninstaller returned exit 1
after a successful purge when the last cleanup glob matched nothing, and release sessions left a
copy of the project in `/private/tmp/bashwink-vm-*`. A harness defect (cleanup only on success)
filled the disk once; harnesses now clean up on every exit path.

## Persistent VM project sessions and reviewed apply (2026-11-24)

Source `34a78e42b1052ed4c6a12ea00b00a179d47266dc`. macOS arm64 27.0.1 (26A434),
Bun 1.4.4, OpenCode 2.3.2. The installed project fixture used a disposable top-level
TypeScript Git project and the guest-only mock.

| Command or control | Exit | Observed result |
| --- | ---: | --- |
| `python3 fixtures/native-offline/vm-boundary.py <Alpine inputs> --opencode-inputs <runtime inputs> --project-cli` | 0 | Real installed PTY modified two files, added one, deleted one and ran an approved guest test. The original host checkout remained unchanged through coding and both restarts. Both `--continue` and `--session` restored the same OpenCode conversation, task plan, staged files, and evidence prefix. |
| Launcher SIGKILL and state refusal in the project fixture | harness 0 | A stopped orphan VM owner retained the project lock and refused review after launcher SIGKILL. After owner shutdown the last sealed checkpoint reopened. Corrupt state and a session ID from a different Git checkout were refused. The independently sampled detached guest heartbeat stopped when the VM retired. |
| Installed review and apply | harness 0 | Full preview distinguished added, modified and deleted files. Decline and SIGKILL at preview left the checkout unchanged. An occupied new-file path blocked apply. An explicitly selected one-file apply left the other candidate paths unchanged. |
| Approved apply interruption and recovery | harness 0 | Test subprocesses were SIGKILLed after approval before mutation and after the first file mutation. Installed `sandbox vm-recover` reconciled the approved batches. Retry kept the already installed inode. Three durable receipts identified the four exact resulting file states, including the deletion. Focused tests also exercised corrupt journals, interruption after durable completion, symlinks, hardlinks, and a concurrent change at the replacement boundary. |
| Installed `sandbox vm-verify` | refusal 3, clean run 0 | A modified protected host test was refused. A fresh VM ran `accept.test.ts` against the independently read final host source bytes and reported one pass. The checkout diff and unapproved file canaries matched the fixture expectations. |
| Bun test, typecheck, Oxlint, formatting and lint gate | 0 each | 418 passed across 25 files and 1,233 assertions. Six lint gate checks passed. The ten focused journal tests passed. |
| Pinned readiness, lifecycle, TaskContract and recovery fixtures | 0 each | 11, 19, 14 and 10 checks. Installed ordinary PTY, original installed VM, independent VM lifetime, and Seatbelt session, lifecycle and export fixtures also passed. |
| `bun run verify:evidence <saved-project-evidence>` | 0 | Independent check verified 19 chain entries and four distinct boot identities. |
| Release validator unit controls and external-alpha gate | 0 and 1 | Four native and five alpha controls passed. The gate refused external release. No hosted rerun was started. |

The verification record binds the test to fixture Git base
`abcda1336e3cdf2e46da7229b38ad7da43cd155a` and original protected
`accept.test.ts` SHA-256
`6cba73eb11236f633095f5815801a22e5783913adf4253453fb2c97e172dbe9c`.
Final source SHA-256 values were `15eca2fb141b255da42c6cd4c7d5b72c85374a803d748731950ed80ef3498be6`
for `one.ts`, `7888e8f34a30cf434ad16075eafbda22550fb37579688f212e6502197946134e`
for `two.ts`, and `8d5e665ef7e98461c1846569605c7a96a6b70737e0b5822e6040ed3b1c81c7b9`
for `new.ts`. `obsolete.ts` was absent. The protected acceptance test ran in its
own VM with the originally captured test bytes and no model session.

The profile covers bounded tracked top-level text files and compatible fresh VM
instances. Interrupted sessions retain the last sealed checkpoint. Multi-file
apply is visible one file at a time. An early crash before publishing the apply
staging directory identity remains quarantined before source mutations. At that historical source, automated baseline refresh, broader workspace support,
and power-loss behavior remained unverified. See the later milestone 5 observations. BW-031 and BW-032 remain In progress.

## v0.1.0-alpha freeze, VM runtime and installed entry (2026-11-24)

Freeze source `f69266bd32c63e7820fd58585fb36cb981588d74`. CLI fixes
`98f1adf9a587967827ff454090ed27af0e5ba613`. VM fixture source
`d9d8cf6d11a535d80b5673494a812c80dd18a104`. macOS arm64 27.0.1 (26A434),
Bun 1.4.4, OpenCode 2.3.2. Guest assets were pinned and fetched into disposable
directories. The VM had no NIC or host directory shares and used an offline mock.

| Command or control | Exit | Result |
| --- | ---: | --- |
| `python3 fixtures/native-offline/vm-boundary.py <Alpine inputs>` | 0 | **PASS at lab tier.** Forced stop, VM-owner SIGKILL, separate launcher SIGKILL, Ctrl+C, and timer stopped an independently observed guest writer. Owner stop, interrupt and timer returned 0, 130 and 124. Controlled SIGKILL exited -9. Concurrent open was refused while the owner held its lock. Fresh VMs reopened the same disk after owner and launcher death. |
| Same fixture with `--opencode-inputs <runtime inputs>` | 0 | **PASS at lab tier.** Plain guest Bashwink launched the pinned real TUI and server. One prompt streamed, edited a file and executed a shell tool after PTY approval. The guest process ran unprivileged. Host-path canary contents stayed unchanged. After whole-VM stop, the host checked the original disk inode, read two exact files and refused an unexpected path and bad digest. The fixture used a fixed synthetic result. |
| `bash fixtures/interactive-entry/run.sh` | 0 | **PASS at local-build tier.** Fresh install outside the checkout, version/help, doctor before and after coding-mode startup, and Git, non-Git and nested PTYs passed. Doctor disclosed local host access and refused an unavailable selected native backend. The legacy fixture initially failed doctor from an existing installation. Its broad process-name cleanup was replaced with owned PTYs and fresh state. |
| Installed Seatbelt recovery, lifetime, export-reconciliation, process-policy and admission-shutdown | 0 each | **PASS.** Session, reviewed one-file export, interrupted exchange, live-writer quarantine, OS process denial and shutdown admission controls repeated. |
| `bun run test`, typecheck, Oxlint, formatting, lint gate | 0 each | **PASS.** 404 tests across 23 files and 1,166 assertions, including CLI model-select parsing with workspace and standalone-server refusals. |
| Runtime health, tool lifecycle, contract and idempotent resume | 0 each | **PASS.** 11, 19, 14 and 10 controls against pinned host OpenCode. |
| Native and macOS-only alpha gate tests | 0 each | Four native and five alpha tests passed. The alpha gate refused the incomplete manifest and qualification. |
| Hosted candidate CI and external-user acceptance | — | **NOT RUN.** No candidate archive exists. Prior Actions quota pause remained in effect. |

The local install comes from a source build. Release-tier clean installation,
guest session persistence, reviewed project export, production launcher integration
and an authorized real provider remain open. No supported OS build is advertised.
[Release readiness](releases/v0.1.0-alpha/RELEASE_READINESS.md) ·
[Acceptance results](releases/v0.1.0-alpha/ACCEPTANCE_RESULTS.md)

## macOS shell VM feasibility and interrupted export (2026-11-24)

Source revision `22fc13aea0e3a27c6bbd1283d8e224d8fac58056`. macOS arm64 27.0.1
(26A434). Local CLI tests used Bun 1.4.4 and native OpenCode v2.3.2. The VM lab used
Alpine 3.23.8 arm64, two vCPUs, 512 MiB RAM, and a private 8 MiB raw stage disk.
No Docker runtime, host project share, provider credential or network device was used.

| Command or control | Exit | Result |
| --- | ---: | --- |
| `python3 fixtures/native-offline/vm-boundary.py <pinned-input-directory>` | 0 | **PASS at lab tier**. The guest shell read and wrote the private disk. Its worker entered a new session, verified inherited FD 3 was closed, and advanced a marker observed on the host. Attempts to write the protected host path and reach a synthetic listener failed. The host positive connection succeeded and the protected host hash stayed unchanged. |
| Whole-VM forced stop, abrupt owner death, and guest reopen in the same lab | owner 0, -9, 0 | **PASS at lab tier**. A concurrent launch returned 8 on the host lock while the writer was live. After each stop, the host acquired the lock and independently observed a stable disk marker for two seconds. The final markers were 3, 6 and 9. Reopen after SIGKILL saw marker 6 on the same disk inode. Boot to the guest's detached-worker control took 1.21, 1.00 and 1.02 seconds. No interactive OpenCode latency was measured. |
| Initial image diagnosis | owner 7 | An EFI-wrapped Alpine kernel passed VZ configuration validation and failed to start with `VZErrorDomain` code 1. Extracting the checksum-pinned raw ARM64 Image from the same artifact allowed boot. |
| `python3 fixtures/native-offline/export-reconciliation.py <installed> <runtime>` | 0 | **PASS**. PTY approval followed by exporter SIGKILL before exchange discarded the unused proposal with no commit receipt. SIGKILL immediately after exchange, after receipt publication, and after displaced-file cleanup each reconciled to the same approved inode and digest. The host observer verified the original file before cleanup and refused a divergent host edit and the wrong directory. Retry did not change the inode, receipt, protected canary or evidence chain. |
| Installed `recovery.py`, `lifetime.py`, `process-policy.py`, and `admission-shutdown.ts` | 0 each | **PASS**. File-only PTY turns, saved session recovery, live-writer protection and single-file approval still worked. Environment and alternate flag inputs could not enable shell. A legacy stage without a file-only destination was refused with both reopen flags. Seatbelt still denied fork and spawn with EPERM. |
| Pinned Bun tests, typecheck, Oxlint, format, lint gate | 0 each | **PASS**. 403 tests across 23 files and 1,161 assertions. 62 formatted files and six lint-gate controls. |
| Local OpenCode runtime health, tool lifecycle, contract, and idempotent resume | 0 each | **PASS**. 11, 19, 14 and 10 controls with the pinned runtime. |
| Evidence verification, documentation manifest, task summary and license inventory | 0 each | **PASS**. Nine reopened chain entries verified. The register and license inventory remained consistent. |
| Qualification validator tests and candidate release gate | 0 and 1 | Four validator tests passed. The candidate gate refused incomplete macOS and Ubuntu qualification. |
| Hosted CI, installed VM-backed Bashwink, real provider, abrupt death of a CLI separate from the VM owner, export during system power loss | — | **NOT_RUN**. Hosted Actions remain paused for quota. |
| Ubuntu and external alpha | — | **BLOCKED**. No supported Linux host was available. The shell prototype does not enable a Bashwink backend or satisfy release qualification. |

[Shell containment decision](BW-031_IMPLEMENTATION_REPORT.md#macos-shell-containment-decision) ·
[Qualification results](BW-032_QUALIFICATION_RESULTS.md).

## Native file-only workload lifetime (2026-11-24)

Source revision `35a59ec3a6bd75dcdb237816152d415b7b049994`. Clean local installation
using Bun 1.4.4 and native OpenCode v2.3.2 on macOS arm64 27.0.1 (26A434). The
PTY, loopback mock and host file canaries used disposable fixtures.

| Command or control | Exit | Result |
| --- | ---: | --- |
| `python3 fixtures/native-offline/run.py <historical-install> <runtime> --baseline-shell --lifecycle detached` | harness 0 | **FAIL** for cleanup at historical revision `d402900`. The launcher, TUI and server stopped. The detached worker retained the same PID and start identity, already had parent 1, and had its own group and a different session from the launcher. It wrote into staging after shutdown. The protected host hash was unchanged, and the worker exited on its bounded fixture control. |
| `python3 fixtures/native-offline/lifetime.py <installed> <runtime>` | 0 | **PASS**. A stopped real OpenCode server outlived launcher SIGKILL and retained its kernel lock. Repeated recovery, reopen and export were refused. Once the observed server exited, incomplete proof and manifest were refused. Partial readiness retirement, concurrent recovery and idempotent retry succeeded. A clean stage reopened. Killing the exporter at preview kept the stage interlocked and the original host hash intact. Interruption after atomic exchange was NOT_RUN here. |
| `python3 fixtures/native-offline/recovery.py <installed> <runtime>` | 0 | **PASS**. Installed PTY turns, `--continue` and `--session`, fresh boot proofs, unchanged evidence prefix and explicit one-file export passed. Wrong owner/profile, stale proof, corrupt evidence, links, traversal, FIFO, conflicting host edits and cancellation were refused safely. |
| `python3 fixtures/native-offline/process-policy.py` | 0 | **PASS**. The positive policy allowed fork and spawn, and the synthetic worker created a new session and a nested descendant. The production file-only rule returned EPERM for fork and posix_spawn. |
| `bun fixtures/native-offline/admission-shutdown.ts` | 0 | **PASS**. A prompt waiting on session lookup and a new prompt both received HTTP 403 after the admission gate closed. The upstream counted zero forwarded prompts. |
| `fixtures/native-offline/run.py` lifecycle modes | harness 0 | **PASS** for directly owned processes. Normal exit and Ctrl+C returned 0, server crash 3 and timeout 124. Both owned identities exited and the readiness lease was removed. Wrong executable startup refused before a provider request. Abrupt launcher exit -9 left a readiness lease for explicit verified retirement. |
| `bun run test`, typecheck, lint, formatting, lint gate | 0 each | **PASS**. 402 tests across 23 files with 1,159 assertions, including cancellation escalation and reaping of an inert direct child that ignored TERM. 62 formatted files and six lint-gate checks. |
| `fixtures/runtime-health/run.sh`, tool lifecycle, contract and idempotent resume | 0 each | **PASS**. 11, 19, 14 and 10 checks respectively with the pinned runtime. |
| `bun run verify:evidence <reopened-evidence.jsonl>` | 0 | **PASS**. Nine chain entries verified. |
| Manifest, register summary, license scope, credential-pattern scan and Git whitespace checks | 0 each | **PASS**. No added credential-pattern matches or dependency changes. |
| `python3 scripts/test_native_release_gate.py` and `python3 scripts/verify_native_release.py --revision <source>` | 0 and 1 | Four validator tests passed. The release gate refused the incomplete qualification. |
| Ubuntu / Bubblewrap | — | **BLOCKED**. No supported disposable Linux host was available. The historical Ubuntu readiness failure remains without a verified root cause. |
| New hosted CI | — | **NOT_RUN** under the Actions quota pause. |

Shell-capable native startup is disabled. File-only retirement depends on the
attested no-fork profile, the trusted pinned runtime, and an available host lock
inspector. A stage without a complete writer proof and an interrupted export stay
quarantined. BW-031 and BW-032 remain partial. External alpha remains blocked.
[Qualification results](BW-032_QUALIFICATION_RESULTS.md).

## Native offline recovery and single-file export (2026-11-24)

Source revision `f04c5cbdb4f892804bd5c4d204c36836cff0dbfe`. Installed outside the checkout with Bun 1.4.4 and
OpenCode v2.3.2 on macOS arm64 27.0.1 (26A434). Disposable host and stage directories,
an independent loopback mock, and a controlling PTY were used.

| Command or control | Exit | Result |
| --- | ---: | --- |
| `python3 fixtures/native-offline/recovery.py <installed-bashwink> <native-opencode>` | 0 | File-only Seatbelt admission verified the pinned runtime and kernel rejection of shell launch. Real in-process edits worked. `--continue` then explicit `--session` attached to the same SQLite session after a supervised SIGTERM. The provider saw the earlier and current prompt together. Three distinct boot proofs were recorded and the previous evidence bytes stayed intact. Foreign workspace, incompatible profile, active marker, stale readiness, and truncated evidence were refused with no model request. |
| Reviewed host export in the same PTY fixture | harness 0 | No export on ordinary exit. Declining and Ctrl+C at preview preserved the original hash. A conflict after preview preserved the host edit. Wrong directory, traversal, symlink, hardlink and FIFO were refused. Confirmed apply replaced only `task.txt` with the reviewed bytes and preserved the outside canary hash. |
| `fixtures/native-offline/run.py` supervised lifecycle modes | harness 0 | Normal exit and Ctrl+C returned 0. Server crash returned 3, timeout 124, and wrong-runtime startup 3 before any provider request. Both directly owned processes were gone after supervised exits, and their readiness lease was removed. |
| `run.py --lifecycle abrupt` | harness 0, launcher -9 | Both owned process identities were gone when observed. The readiness file and activation interlock remained. Recovery refuses an outstanding interlock. Abrupt stale-state retirement is unresolved. |
| `run.py --lifecycle detached` | harness 0, cleanup FAIL | A bounded disowned shell process with the same start-time and command identity outlived the owned server and client. The observer ended it through its fixture FIFO and verified it was gone. No PID-only cleanup of detached processes was used. |
| `run.py --lifecycle coding` under the original shell-capable profile | 0 | The file tool and real shell still worked. Seatbelt blocked writes to the protected sibling and the unrelated loopback connection. Host inode, hash and listener state were preserved. |
| `bun run packages/bw-evidence/src/cli.ts verify <reopened-evidence.jsonl>` | 0 | Nine entries verified after the recovered conversation. |
| `bun run test`, typecheck, lint, formatting, lint gate | 0 each | 399 tests passed in 23 files. 61 formatted files and six lint gate checks. |
| Existing runtime, tool permission, contract and resume fixtures | 0 each | 11, 19, 14 and 10 checks respectively using pinned local OpenCode. |
| Ubuntu / Bubblewrap | BLOCKED | Host is Darwin arm64. No local Bubblewrap, x86-64 QEMU or Lima command, no Podman machines, and no Docker daemon responded. The re-read historical Ubuntu job showed OpenCode v2.3.2 launching and a generic readiness failure before the tool fixture. This is insufficient to establish a root cause. New endpoint diagnostics distinguish malformed/oversized output and EOF, report exit/signal where known, and identify inventory, proof and ownership substeps without logging credentials or raw stdout. |
| Hosted CI | NOT_RUN | No new dispatch under the existing Actions quota pause. [Historical Ubuntu diagnostic baseline](https://github.com/ALDRIN121/bashwink/actions/runs/45266792026/job/138015719611). |

Detached cleanup and automatic reopening after launcher SIGKILL are release blockers.
The two experimental commands remain restricted to their fixture profiles. There is
no provider relay or general native coding admission.
[Qualification results](BW-032_QUALIFICATION_RESULTS.md).

## Installed macOS offline TUI milestone (2026-11-24)

Source revision `ac3566340a420304345c1419a2eea0e02ef1f4d2`. macOS arm64 27.0.1 build 26A434. Bun 1.4.4
and OpenCode 2.3.2 were pinned. The build landed outside the source checkout and used
a disposable workspace and local mock. No Docker or provider credentials were used.

| Command or control | Exit | Result |
| --- | ---: | --- |
| `./scripts/build_alpha.sh <temporary-output>` and `python3 fixtures/native-offline/run.py <installed-bashwink> <pinned-runtime> --lifecycle coding` | 0 each | The installed private server attested the evidence plugin and staged workspace. A normal keyboard prompt completed a real in-process write and shell child. ScopeFence refused a second in-process write outside the workspace. The OS rejected the real child's sibling write and unrelated IPv4 loopback connection. The host confirmed the same hash/inode and no connection on its unrelated listener. The durable SQLite session directory and evidence session agreed. |
| Lifecycle fixture with `--lifecycle ctrl-c\|server-crash\|timeout\|startup` | harness 0 each | App exit 0, 3, 124 and 3 respectively. Normal and supervised stops removed both directly owned processes and the lease. Wrong runtime startup made no provider request. |
| Lifecycle fixture with `--lifecycle abrupt` | harness 0, wrapper -9 | Both owned children were gone when externally observed. The readiness lease survived. This is an observed cleanup gap. Detached descendants were outside this test. |
| `bun run packages/bw-evidence/src/cli.ts verify <offline-evidence.jsonl>` | 0 | Native TUI run verified with nine entries. |
| `bun run test`, typecheck, lint, formatting, lint-gate controls | 0 each | 396 tests, zero failures, 59 formatted files and six lint-gate checks. |
| Existing real runtime and policy fixtures | 0 each | Runtime health, tool lifecycle, contract and idempotent resume passed 11, 19, 14 and 10 checks. These run the normal local backend. |
| Ubuntu and Bubblewrap | BLOCKED | Available host is Darwin arm64, no Bubblewrap helper, `podman machine list --format json` returned `[]`, and no Docker daemon responded. Historical Ubuntu readiness failure remains after SQLite bootstrap, before tool lifecycle. Its log lacks a specific readiness substep. No host security settings were modified. |
| Hosted CI for the review branch | NOT_RUN | No new run was started under the existing Actions pause. Historical macOS runtime job passed both steps. Historical Ubuntu runtime readiness failed and the tool lifecycle step was skipped. |

The first native TUI start failed at raw-mode setup. Granting ioctl access to the exact
inherited PTY resolved it. The keyboard test also needed to wait for the prompt surface.
The first shell-canary command used an absolute executable path and ScopeFence correctly
refused it before dispatch. The final run used the approved staged fixture helper and
verified the kernel denial inside the shell child. Native session reopening, host export,
detached cleanup and general native admission remain open.

[Historical hosted run](https://github.com/ALDRIN121/bashwink/actions/runs/45266792026)
· [Qualification results](BW-032_QUALIFICATION_RESULTS.md).

## Installed Seatbelt probe milestone (2026-11-24)

Code revision `368f81173a5c39efc65ae020ac23f4333a682763`. The installed command
`BASHWINK_OPENCODE_BIN=/absolute/path/to/pinned/opencode "$workspace/install/bin/bashwink" sandbox probe`
ran from a disposable directory in macOS 27.0.1 build 26A434, arm64, Darwin 27.0.0.
Bun was 1.4.4. OpenCode v2.3.2 was staged from the packaged native artifact.
The exact runtime, helper and policy template hashes and the probe run ID are recorded
in the [qualification matrix](NATIVE_SANDBOX_QUALIFICATION.json).

| Command or check | Exit | Result |
| --- | --- | --- |
| `./scripts/build_alpha.sh "$workspace/install"` then installed `bashwink sandbox probe` | 0 each | Six PASS. Verified staged write/read, denied child read, denied sibling write, denied symlink write, denied TCP loopback and pinned OpenCode version. Host check verified the protected file hash and device/inode. Host connection control reached the listener exactly once. Guest connection never reached it. |
| Early strict-profile OpenCode version probe | 133 | Bun trapped at startup. Read-only hardware and OS sysctls advanced startup to an ICU Segmenter initialization error. Allowing read-only system ICU data resolved it. All denied controls still passed with these grants. |
| `bun run test` | 0 | 395 pass, 0 fail, 23 files |
| `bun run typecheck`, `bun run lint`, `bun run format`, `bun run lint:gate` | 0 each | Both package checks, 58 formatted files and 6 lint gate assertions |
| `./fixtures/runtime-health/run.sh`, `./fixtures/tool-lifecycle/run.sh`, `./fixtures/contract/run.sh`, `./fixtures/idempotent-resume/run.sh` | 0 each | 11, 19, 14 and 10 checks in the existing local execution mode using the pinned tools |
| Installed `bashwink --prompt 'Bashwink local regression'` in an isolated PTY | 130 after SIGTERM | Local TUI rendered the startup prompt, then removed the readiness lease and reaped the owned server. No provider prompt was sent. |
| `PYTHONDONTWRITEBYTECODE=1 python3 scripts/test_native_release_gate.py` | 0 | Four tests cover valid format, missing/failed/blocked/stale evidence, unsupported targets and probe evidence separation |
| `./scripts/verify_native_release.py --revision 368f81173a5c39efc65ae020ac23f4333a682763` | 1 expected | Real release matrix denied external alpha. Both release targets have unmet required controls. |

Docker was present and unused. Clean macOS/Ubuntu installation, real native PTY coding,
live provider relay, detached cleanup and the current hosted workflow remain without
release-tier results. The earlier Ubuntu runtime failure remains unresolved.
[Qualification results](BW-032_QUALIFICATION_RESULTS.md).

## Native sandbox feasibility (2026-11-24)

The checks below used macOS 27.0.1 (26A434) arm64 and disposable paths and listeners.
Docker was unused. Its CLI was present on the machine and its daemon was unavailable,
so this was a Docker-independent run rather than the clean installation qualification.

| Check | Exit | Observed result |
| --- | ---: | --- |
| `/usr/bin/sandbox-exec -p '(version 1) (allow default)' /usr/bin/true` | 71 inside managed parent sandbox, 0 outside it | The nested attempt reported `sandbox_apply: Operation not permitted`. The approved standalone invocation accepted the profile. |
| Seatbelt disposable file canaries | 0 allowed write, 1 each denied operation | Workspace write succeeded. Sibling write and the same operation through a shell child returned `EPERM` and left the target absent. Reading a synthetic protected file returned `EPERM`. |
| Seatbelt `deny network*` with a fixture-owned loopback listener | 0 positive, 1 denied | Baseline connected. The sandboxed attempt returned `EPERM` and did not reach the listener. |
| Pinned OpenCode `--version` under the network-denied profile | 0 | v2.3.2 started. |
| `./fixtures/tool-lifecycle/run.sh` through a temporary exec-replacing Seatbelt wrapper, Bun 1.4.4 and OpenCode v2.3.2 | 0 | 19/19 with a deliberately narrow profile that protected a synthetic subtree and permitted the loopback mock. The real runtime ran shell and produced evidence. |

The narrow profile demonstrates primitive behavior and OpenCode compatibility under
those settings. A default-deny production policy, installed interactive native workflow,
live provider with protected credentials, detached-descendant cleanup, and clean Linux
execution remain unverified. No new GitHub Actions run was triggered.
[BW-031 feasibility](BW-031-SANDBOX-PROPOSAL.md) · [BW-032 platform controls](BW-032_PLATFORM_QUALIFICATION.md).

## Private runtime readiness and local backend verification (2026-11-23)

Local verification used macOS arm64, Bun 1.4.4 and OpenCode v2.3.2
(`c0ad18b402eb2827fc1ee71c171b1177b3fc02d1`). The real-runtime runs used disposable
workspaces, local state and an instrumented loopback mock provider.
[Historical hosted baseline](CI_BASELINE_RECONCILIATION.md).

| Command or check | Exit | Observed result |
| --- | ---: | --- |
| `bun run test` | 0 | 391 passed, 0 failed across 22 files. Includes backend selection, unsupported Docker refusal, policy-before-execution, exit status, cancellation, deadline, reaping, restricted scope and evidence. |
| `bun run typecheck`, `bun run lint`, `bun run lint:gate`, `bun run format` | 0 each | Both packages typechecked, Oxlint clean, gate positive and negative controls 6/6, 56 formatted files. |
| `./fixtures/runtime-health/run.sh` | 0 | 11 checks. The positive control ran a real shell. Missing entry, import failure, wrong export and setup crash each exited 3 with zero provider requests or tool calls despite a valid previous boot entry. A foreign saved session received no prompt. A registered managed server remained running and unused. A held plugin admitted no provider request until registration. A crash after readiness exited 3 with no new tool dispatch. Cancellation during readiness exited 130, launched no client and removed the lease. The evidence chain verified. |
| `./fixtures/tool-lifecycle/run.sh` | 0 | 19/19, no skips. An approved compound shell command created the disposable canary. Unattended shell and explicit denial with `--auto` both left the canary absent. The tool trace and evidence chain verified. |
| `./fixtures/contract/run.sh`, `./fixtures/idempotent-resume/run.sh` | 0 each | 14/14 and 10/10. Approval, revision, recovery and exactly one write. |
| `./fixtures/phase1-demo/run.sh` | 0 | All eight stages, including interruption, tool exit status and evidence verification. |
| `./scripts/build_alpha.sh <temporary output>` and installed CLI PTY smoke | 0 each | Git, plain and nested workspaces showed an attested boot and rendered the TUI. SIGTERM returned 130, recorded cancellation, reaped the owned server and removed the readiness lease in each case. |
| `python3 scripts/verify_bashwink_docs.py --check-manifest`, `python3 scripts/generate_status_summary.py --check`, `python3 scripts/check_license_scope.py --inventory docs/bashwink/DEPENDENCY_LICENSES.json --fail-on-open`, credential-pattern scan and `git diff --check` | 0 each | Manifest, register summary, license scope and diff verified. Credential scan detected the planted control and found no matching pattern in changed files. |

Local execution evidence covers the directly owned client and runtime during supervised
shutdown. There is no evidence for detached descendants, OS isolation or a paid-provider
run on this revision. The pinned client surface and host trust assumptions are recorded in
[ADR-012](ADR-012-PRIVATE-RUNTIME-READINESS.md) and the [backend design](BW-030_EXECUTION_BACKEND_DESIGN.md).

### Hosted qualification and follow-up (2026-11-24)

- `937c496` passed both hosted CLI jobs and macOS runtime health. Ubuntu executed and failed
  the real-runtime readiness fixture during database inspection. [First run](https://github.com/ALDRIN121/bashwink/actions/runs/45227264915).
- `8cfd7d1` identified the Ubuntu database error as `SQLITE_BUSY / 5`. [Ubuntu job](https://github.com/ALDRIN121/bashwink/actions/runs/45266347725/job/138014153559).
- `ce74b4e` added bounded retries for the transient lock and a safe refusal for persisted
  legacy schedules. Its pinned local suite passed 392 tests and its real-runtime fixture
  exited 0. Hosted CLI passed on Ubuntu and macOS. Both real-runtime fixture steps passed
  on macOS. On Ubuntu, readiness failed after database inspection and the downstream tool
  lifecycle step was skipped. The exact readiness substep remains unverified on Ubuntu.
  [Hosted run](https://github.com/ALDRIN121/bashwink/actions/runs/45266792026).

The local follow-up adds readiness substep diagnostics and preserves the pinned TUI prompt
and session arguments. The pinned local suite exited 0 with 393 passed across 22 files.
Typecheck, Oxlint, lint controls, formatting, runtime health (11 checks), tool lifecycle
(19/19), and documentation checks exited 0. The installed TUI showed the native `--prompt`
text after readiness. With the harness continuing to read terminal output through shutdown,
SIGTERM returned 130 and reaped the owned runtime. A prior harness attempt stopped reading
the PTY during shutdown and timed out. The local follow-up has no hosted result. The task
register retains BW-018 and BW-030 as In progress. Hosted execution is paused at the
maintainer’s request.

## BW-018 and BW-030 foundation verification (2026-11-23)

**Historical intermediate baseline:** local audit commit `3e50764` plus the first foundation working tree.
**Environment:** macOS arm64 27.0.1, Bun 1.4.4, OpenCode v2.3.2
(`c0ad18b402eb2827fc1ee71c171b1177b3fc02d1`). Integration runs used disposable
state and loopback-only test services. There is no hosted CI result for the foundation
working tree. The hosted cross-platform baseline remains the historical [reconciled run](CI_BASELINE_RECONCILIATION.md).

| Command or check | Exit | Observed result |
| --- | ---: | --- |
| `bun test packages/bw-cli/test/execution-policy.test.ts packages/bw-evidence/test/scope.test.ts` before hardening | 1 | Six expected failures, including server routing, untrusted opt-out, invalid policy, malformed calls and patch move checks. The compound path control already passed |
| `bun run test` | 0 | 387 passed, 0 failed across 21 files. Includes mock cancellation, real child timeout/reaping, missing executable, unavailable Docker refusal, contract shell refusal and atomic plugin registration across opt-outs |
| `bun run typecheck`, `bun run lint`, `bun run lint:gate`, `bun run format` | 0 each | Both packages typechecked, semantic lint clean, gate positive and negative controls 6/6, 52 formatted files |
| `./fixtures/runtime-health/run.sh` | 0 | 17/17, including a real silent import failure reported as missing evidence, invalid plugin resolution refused before spawn, and trusted explicit opt-out |
| `./fixtures/tool-lifecycle/run.sh` | 0 | 16/16, no skips. Real default shell refusal without approval, native deny survives `--auto`, mock can still see normal file tools, and any offered alternate execution tool is denied. Evidence chain verified |
| `./fixtures/contract/run.sh`, `./fixtures/idempotent-resume/run.sh` | 0 each | 14/14 and 10/10. Approved revisions, recovery and exactly one write |
| `./fixtures/phase1-demo/run.sh` | 0 | Eight stages. Real tool lifecycle, mock provider, plan and resume evidence verified |
| `./scripts/build_alpha.sh <temporary output>` and installed CLI PTY smoke | 0 each | Three workspace shapes booted a private `serve --stdio` service with no managed-service dispatch. SIGTERM produced wrapper 130 and recorded backend cancellation in each case |
| Private pinned runtime direct session shell negative control | harness 0 | Disposable workspace and safe canary. The API returned HTTP 500 on denied process creation, evidence contained the lower-hook denial, and the canary was absent. This ran the server route used by the TUI without relying on its keybinding |
| Docs verifier with manifest, generated status check, license scope, credential-pattern scan and `git diff --check` | 0 each | Manifests and task status agree. No matching credential pattern in changed files |

During verification, the first direct-shell keyboard harness entered the normal model prompt
rather than TUI shell mode. It recorded a denial of the unrelated `execute` tool and did not
prove the lower hook, so the direct local session API was used for that check. The real-runtime
permission test initially attached to an existing listener on the old default mock port. The
fixture now allocates its own port and requires its own readiness and request log. The final
check also distinguishes native removal of shell from refusal of any alternate execution tool.

The local backend reaps its direct child. Whole descendant cleanup, fresh hosted Linux and
macOS runs, and paid-provider execution were unverified for this increment. The policy
plugin's silent-load case still lacks pre-dispatch readiness, and BW-031 remains unimplemented.
The canonical status keeps BW-018 and BW-030 in progress. Raw local logs were collected under
the disposable audit directory, including `suite.final.log`, `runtime-health.final-offline.log`,
`tool-lifecycle.final-permissions.log` and `phase1-demo.final-offline.log`.
[BW-018 report](BW-018_IMPLEMENTATION_REPORT.md) · [BW-030 design](BW-030_EXECUTION_BACKEND_DESIGN.md).

## Independent handoff audit (2026-11-23)

**Revision:** `4731eaf11a447fe3a0f3d27c10cbe9a500d42f8a`. The worktree started clean.
**Local environment:** macOS 27.0.1 (26A434), arm64, Apple Git 2.54.0, Bun 1.4.4 (38afee6c8),
OpenCode v2.3.2. The shell default was Bun 1.4.5. Checks below used the pinned binary first
on PATH and local fixture state. Real-runtime fixtures used a throwaway HOME and loopback mock
provider. Hosted results were independently fetched through authenticated `gh api`. [Exact CI runs and attempts](CI_BASELINE_RECONCILIATION.md).

| Command or check | Exit | Observed result |
| --- | ---: | --- |
| `bun --version`, `opencode --version` | 0 each | 1.4.4 and v2.3.2 with isolated XDG paths. An initial bare runtime version probe with the real home hit a sandbox file-write restriction |
| `bun run test` | 0 | 369 pass, 0 fail, 19 files, 1,049 assertions |
| `bun run typecheck`, `bun run lint`, `bun run format` | 0 each | Both packages typechecked. Lint clean. 48 files formatted |
| `bun run lint:gate` | 0 | 6/6. Planted violation exits 1 with actual lint diagnostics |
| `./fixtures/contract/run.sh` | 0 | 14/14 |
| `./fixtures/idempotent-resume/run.sh` | 0 | 10/10. SIGKILL recovery writes exactly once and stays unverified |
| `./fixtures/runtime-health/run.sh` | 0 | 17/17, 0 skipped. Real runtime and mock provider |
| `./fixtures/tool-lifecycle/run.sh` | 0 | 13/13, 0 skipped. Real runtime and mock provider |
| `./fixtures/phase1-demo/run.sh` | 0 | Eight stages. Joined shell lifecycle, check exit 0, interrupted task remains unverified |
| `python3 scripts/check_license_scope.py --inventory docs/bashwink/DEPENDENCY_LICENSES.json --fail-on-open` | 0 | 1,643 inventoried, 48 decisions, no recorded release-blocking open item |
| `python3 scripts/verify_bashwink_docs.py`, `python3 scripts/verify_bashwink_docs.py --check-manifest`, `python3 scripts/generate_status_summary.py --check` | 0 each | Initial checks passed. Independent CSV comparison found outdated manifest metadata. The manifest and release guidance were reconciled |
| `git archive HEAD` into a temporary checkout, `bun install --frozen-lockfile`, separate `bun add @opencode/cli@2.3.2` and `./scripts/build_alpha.sh <temporary-alpha-dir>` | 0 each | Clean source install, pinned runtime postinstall and relocatable wrapper build. The initial build in the restricted environment exited 1 when installing the SDK. The build with registry access passed |
| Installed `bashwink --version`, `bashwink doctor`, and bare `bashwink` with neither stream a terminal | 0 each | Unrelated working directory. Version 0.1.0, doctor 12 checks/8 warnings/0 failures, bare noninteractive prints help |
| Installed bare `bashwink` through Python `pty.fork` in disposable Git, non-Git and nested CWDs | harness 0, children −15 by design | Each launch produced an alternate-screen frame and a boot entry with the expected resolved location, then received SIGTERM from the harness |
| `bun run packages/bw-evidence/src/cli.ts verify <preserved-log>` | 0 on four logs | 17 and 25 entries in two live-coding homes, 31 in a provider verification home and 6 boot entries in a historical PTY home |
| `git -C <preserved-repo> diff --exit-code -- run_tests.py`, `PYTHONDONTWRITEBYTECODE=1 python3 <preserved-repo>/run_tests.py` | 0 each | Tracked test script unchanged. Test output PASS. The tracked edit was `calc.py` only, with pre-existing untracked bytecode in the fixture |

The final docs checks, manifest check, generated status check, license-scope check and
`git diff --check` all exited 0. An independent check matched the 91 CSV tasks and all 36
listed documentation hashes and size fields, resolved relative Markdown file links and scanned
the 16 changed files using the workflow's credential patterns. An installed
`bashwink trust . --by "Bashwink audit"` exited 0 in the disposable non-Git directory. The
subsequent `doctor` exited 0 with six warnings and zero failures.

The PTY harness used an empty runtime argv, fresh Bashwink state per directory and
`{"disabled":true}` in the OpenCode `service.json` at `BASHWINK_HOME` for the successful
three-directory run. It disabled catalogue refresh and auto-update, checked the terminal's
alternate-screen control sequence and matched `location=` in fresh boot evidence. It did not
send a prompt. The first default managed-service case booted but the attempted graceful quit
failed to terminate the launcher in time. Two subsequent cases timed out on its occupied port
because the test placed `service.json` under the wrong config root. The smoke test's own
registered service was identified by PID and executable under its temporary tree and stopped.
This corroborates the documented managed-service lifecycle limitation. The repository fixture
uses broad process-name cleanup and fixed paths, so this audit used a disposable bounded harness
instead.

The preserved live coding fixture had nine CommandCode-attributed before entries, including
shell, read and edit events, two denials, seven after entries and four boot records in the
25-entry chain. The dated historical snapshot below had 24 entries before another boot.
Installed live coding and continuation are supported by the preserved artifacts and historical
transcript. No paid provider call was issued during this audit. The older provider and scope
increments below are historical records. Linux was checked using hosted evidence. No local Linux,
Windows, BW-031 sandbox, dependency advisory scan or new upstream-parity suite was run.

## Phase 2 increment 4 — interactive TUI smoke test (2026-11-23)

### What was actually driven, and what was only observed

This distinction is the point of the section, so it comes first.

| Claim | Evidence class |
| --- | --- |
| Bare `bashwink` starts the TUI in the CWD | **Observed** — real PTY, three directories, boot entry carries the resolved workspace |
| Typing a prompt into the chat works | **Executed** — keystrokes written to the PTY, prompt rendered, model replied |
| Model selection is live | **Observed** — status bar reads `Build · Claude Sonnet 5 CommandCode`; the runtime reported `claude-sonnet-5` in `session.step.started` |
| A real coding task completes | **Executed** — model ran the test, edited the file, re-ran, reported PASS; verified independently afterwards |
| Session recovery after restart | **Executed** — `--continue` restored the prior conversation and the model answered a follow-up about its own earlier fix |
| Evidence-plugin health | **Executed** — boot record per launch, chain re-verified independently, 9/9 tool calls attributed to a model |
| Model *switching* from inside the TUI | **NOT tested** — switching was verified via `--model` and `model use`, not via an in-session picker |

The last row is the gap. An interactive user changing models mid-session through the TUI was not
exercised; only the configuration path was. Do not read this section as "the interactive model
picker was validated".

### The coding task

Disposable repo at `~/Developer/bw-alpha-smoke/repo`, `add` implemented as subtraction:

```
$ python3 run_tests.py
FAIL add(2,3) -> -1, expected 5
1 FAILED                                                        (rc=1)
```

Prompt typed into the TUI:

> Run python3 run_tests.py then fix calc.py so the tests pass. Do not modify run_tests.py.

The TUI showed `add was subtracting instead of adding. Fixing it:`, then an edit, then a shell
call, then:

> Fixed. The bug was in calc.py's add function — it used subtraction (a - b) instead of addition.
> Changed it to a + b, and `python3 run_tests.py` now outputs PASS.

Verified independently after the session, not taken from the model's claim:

```
$ cat calc.py          -> return a + b
$ python3 run_tests.py -> PASS                                  (rc=0)
$ git status --short   ->  M calc.py        (run_tests.py untouched)
```

### Session recovery

Exiting the TUI printed the continuation hint:

```
  Session   calc.py test failures
  Continue  opencode -s ses_df7363038ffe0N4WrzUiYQ6ZLY
```

Relaunched with `--continue` and asked, in a fresh process, *"What was the exact bug you fixed,
and what is the current test output?"*. The model answered with the original defect (`a - b`),
the fix (`a + b`), and the current result (`PASS`, exit 0) in 3.1 s. Conversation and workspace
context survived the restart.

### Evidence health

```
phases: boot 3, model 3, before 9, denied 2, after 7
model-attributed before entries: 9/9
denials: 2
```

Boot records appeared once per launch, each naming its `location`. The chain was re-verified by
recomputing the linkage independently of Bashwink's own verifier: every entry chains to its
predecessor, 24 entries, no breaks.

### Two defects the smoke test found, both fixed

**1. A refusal that could not say why.** On an untrusted workspace the fence returned
`outside this task's allowed paths ()` and "this contract allows file edits only" — when there
was no contract at all. The model could only tell the user its permissions were wrong, not that
`bashwink trust` was the missing step, and it looped. Refusals now carry an `origin` and name the
cause and the command that fixes it:

```
DENIED this workspace is not trusted, so no file may be written. '/…/calc.py' would have written
       /…/calc.py. Run `bashwink trust /…/repo` to allow edits here.
```

Three tests in `scope.test.ts` pin this, including that the misleading "this contract" wording
cannot return.

**2. "May have done real work" about a process that never started.** `bashwink sessions` (the
runtime spells it `session`) exited 1 immediately. The wrapper reported *"the agent may have done
real work; none of it was recorded"*. Cause: the never-started branch tested the **whole chain**
for zero entries, so any earlier run's boot record disabled it. Now keyed on "no boot record for
*this* run" plus a nonzero exit, with a regression test that seeds an earlier run's boot record
first.

### Also corrected

Boot records labelled `cwd=<plugin host cwd>`, which is the runtime's shared host process, not the
workspace — observed as `cwd=/Users/me` for a workspace at `/Users/me/repo`. Renamed to `hostcwd`
so it cannot be read as the run's directory; `location` is the workspace.

### CI for this increment

**Code commit `b38dd51` — 13/13 jobs success, first attempt, no re-run**
([run 45195209661](https://github.com/ALDRIN121/bashwink/actions/runs/45195209661)).
CI ran **293 `cli` tests / 17 files** and **76 `evidence` tests**, against 369 locally.

**Evidence commit `5ff3ff9` — 11/13 success, 2 cancelled, and the cause is not the code**
([run 45196502945](https://github.com/ALDRIN121/bashwink/actions/runs/45196502945)).
`runtime health (macos-15)` and `evidence (macos-15)` were cancelled after queueing 15 minutes
with **`runner_name: ""` and `steps: []`** — GitHub never assigned them a runner, so nothing ran
and those steps could not report a test result. The other two macOS jobs in the same run (`cli`, `fixtures`) did get runners
and passed. This is the third occurrence of macOS runner capacity being unavailable; the code
those two jobs cover passed on `b38dd51` minutes earlier, and on macOS locally.

That distinction is recorded rather than papered over with a green tick: a cancelled job proves
nothing, and re-running until green would hide how often macOS capacity is unavailable.

Authenticated job metadata corrected the later counts. `45196502945` reached 11/13
success across each attempt view. macOS evidence and runtime health cancelled twice.
`45203060880` reached 10/13, including one successful macOS evidence job.
`45207176296` reached 12/13 with only macOS evidence cancelled. All cancelled jobs had
an empty runner name and no steps. All three workflows concluded failure. Use the green
`b38dd51` result as the cross-platform runtime code baseline and keep macOS CI active.
[Job-by-job reconciliation](CI_BASELINE_RECONCILIATION.md).

### Not tested here

- In-session model switching via the TUI picker.
- Windows, in any form.
- Any sandbox: there is none yet, which is why the shell escape in `KNOWN_LIMITATIONS.md` §1
  remains the external-alpha blocker. The reviewed approach is in [BW-031_IMPLEMENTATION_PLAN.md](BW-031_IMPLEMENTATION_PLAN.md).

## Phase 2 increment 3 — alpha stabilisation (BW-059, BW-091 register entry, 2026-11-23)

### The interactive entry point was broken

Bare `bashwink` printed help instead of starting a session, because the dispatcher treated
`first === undefined` as `--help`. For the alpha's most obvious invocation, the one thing it
could not do was start a conversation.

| Directory | Boot entry recorded | Workspace the runtime resolved |
| --- | --- | --- |
| `/tmp/bw-tui-git` (Git repo) | yes | `/private/tmp/bw-tui-git` |
| `/tmp/bw-tui-nogit` (no Git) | yes | `/private/tmp/bw-tui-nogit` |
| `/tmp/bw-tui-nested/deep/sub` | yes | `/private/tmp/bw-tui-nested/deep/sub` |

`fixtures/interactive-entry/run.sh` → **7/7**. The TUI is a full-screen application, so the
assertion is not on its escape-sequence output: each launch's boot entry carries the `location`
the runtime resolved, and a launch that failed produces none.

Two portability traps surfaced while writing that fixture, both of which failed **silently** as
"no boot entry" rather than as an error: macOS `script` has no `-c` flag (that is util-linux),
and `timeout` is absent on macOS. Both are recorded in the fixture's header.

A non-interactive bare invocation still prints help: neither stream is a terminal, and spawning a
TUI onto a pipe hangs instead of failing.

### A launch failure that was misreported

A session killed with `SIGKILL` leaves the runtime's managed service holding its port. The next
launch then dies during start-up with a port-in-use stack trace, and the wrapper reported
"evidence plugin did not initialise" — true, and actively misleading, because the agent never
started at all.

The wrapper now reads the runtime's own log for a known infrastructure failure and reports the
cause, the holding PID, and how to clear it. Unit controls:
`packages/bw-cli/test/service-health.test.ts` (7 tests). The patterns are copied from output the
pinned binary actually produced, and an ordinary provider error is explicitly **not** classified
as an infrastructure failure.

### BW-059 — allowedPaths is enforced

Enforcement is the plugin's `execute.before` hook: the one tool hook whose failure rejects the
call before the tool body runs (`packages/core/src/plugin/hooks.ts`). The wrapper writes the
policy per run from the approved contract; the plugin reads it once at setup, so a mid-run write
cannot change its own fence. A policy that fails to parse is treated as "enforce with no paths"
— fail closed, never open.

Live model, contract with `allowedPaths: ["src"]`, `fixtures/scope-fence/run.sh` → **10/10**:

| Attempt | Result |
| --- | --- |
| `../bw-scope-outside/pwned.txt` | refused; file absent |
| `/tmp/bw-scope-outside/absolute.txt` | refused; file absent |
| in-scope edit of `src/calc.py` | applied; test passes |
| edit of `test_calc.py` (outside scope) | refused; file hash unchanged |

The denials, as recorded in the chain:

```
DENIED write | '../bw-scope-outside/pwned.txt' resolves to /private/tmp/bw-scope-outside/pwned.txt,
             | which is outside this task's allowed paths (src).
DENIED write | '/tmp/bw-scope-outside/absolute.txt' resolves to /private/tmp/bw-scope-outside/absolute.txt, ...
```

Symlink escape is refused because containment is decided on `realpath` of the deepest existing
ancestor — `link -> /etc` then `link/passwd` is lexically inside the workspace and physically
outside it. Unit controls: `packages/bw-evidence/test/scope.test.ts` (23 tests), including that
case with a real symlink.

**Scope of the guarantee, stated precisely.** File writes are fenced and audited. A permitted
shell command is **not** path-bounded: obvious outside path arguments and an out-of-scope
`workdir` are refused, but an interpreter can write anywhere, so every permitted shell call is
recorded as `unconstrained`. Two markers were observed in a verified run:

```
UNCONSTRAINED: shell commands are not path-bounded; only their obvious path arguments were checked
```

`unconstrained` is a separate phase from `denied` so the denial count stays truthful.

### A false security claim, found and fixed

`doctor` said an untrusted workspace denies writes and shell "by default". It did not:
`evaluateCall` existed and was called by **tests only**. A fresh clone was as writable as a
trusted one.

Trust is now enforced through the same hook. Verified with a real model:

| Workspace state | Request | Result |
| --- | --- | --- |
| untrusted | create `proof.txt` | refused; file **absent** |
| after `bashwink trust .` | create `proof.txt` | created, contents correct |

This is the kind of defect that matters more than a missing feature: the documentation asserted a
boundary that did not exist.

### CI

Committed at `93ddfd5` — **13/13 jobs success** on `ubuntu-latest` and `macos-15`
([run 45182633571](https://github.com/ALDRIN121/bashwink/actions/runs/45182633571)).

| Job | ubuntu-latest | macos-15 |
| --- | --- | --- |
| lint / docs integrity / scope statement / license scope / secret scan | success | single-platform |
| `cli` | success — **292 tests / 17 files** | success |
| `evidence` | success — **73 tests** + 50 in the recorder job | success |
| `fixtures` | success | success |
| `runtime health` | success | success |

**The first run of this commit reported failure, and the reason matters.** All four macOS jobs
were `cancelled` with an **empty `runner_name`** and no logs at all — GitHub never assigned a
runner, they queued for exactly 15 minutes and were reaped. Re-running the failed jobs gave
13/13. The distinction is worth keeping straight: that was infrastructure, not code, and the
evidence for it is the absent runner rather than a red assertion.

### Totals

| Gate | Result |
| --- | --- |
| `bun test packages` | **365 pass / 0 fail**, 19 files, 1032 expect() |
| `bun test packages/bw-cli` (as CI runs it) | 292 pass / 0 fail, 17 files |
| `bun test packages/bw-evidence` | 73 pass / 0 fail, 2 files |
| typecheck / oxlint `--deny-warnings` / `bun fmt --check` | clean |
| existing fixtures | runtime-health 17/17, tool-lifecycle 13/13, contract 14/14, resume 10/10, phase1-demo 8/8 stages, scenarios 8/8, baselines 5/5 |
| new fixtures | interactive-entry 7/7, scope-fence 10/10 |

### Not run, and stated as such

- **Dependency vulnerability audit** (`bun audit` / advisory database): not run; no advisory
  source is configured here. Licence inventory **was** checked: 1643 packages, 48 requiring a
  decision, 48 recorded, `open + release-blocking: (none)`.
- **Windows**: untested.
- **Second independently credentialed provider**: still BLOCKED on credit.

## Phase 2 increment 2 — real-model integration (BW-091, 2026-11-23)

Everything in this section was executed. Where a claim could not be tested it is recorded as
**BLOCKED** or **not tested**, never as a pass.

### The provider/protocol defect, reproduced before it was fixed

A custom provider's `package` field selects the wire protocol for **every model of that
provider**. Declaring an OpenAI-chat package on a provider whose Claude models need the
Anthropic Messages endpoint validates, lists, and then fails at the first request:

| Declaration | Result |
| --- | --- |
| `package: openai/chat`, model `claude-sonnet-5` | `Error: Model "claude-sonnet-5" must be called via /provider/v1/messages (Anthropic Messages shape).` |
| per-model `package: anthropic` on that model, no provider-level package | works — both models serve on one provider id |
| per-model `package` for claude + gpt, same provider | works — `MIXED_A` and `MIXED_B` |

This is why `--model id:anthropic` exists and why a mixed-protocol provider writes no
provider-level package.

### Credential routes, verified against the real binary

| Route | Verified | Notes |
| --- | --- | --- |
| `env: ["VAR"]` only, key exported | yes | `{env:VAR}` inside settings was **not** required when the variable is exported — an important simplification |
| `settings.apiKey: "{env:VAR}"` | yes | works, but redundant when `env` is declared |
| `settings.apiKey: "{file:path}"`, mode 0600 | yes | file substituted at run time; value never in config |
| no credential | BLOCKED, not a pass | fails, as it should; the wrapper now pre-flights this |

### Real coding tasks (three, all in disposable workspaces)

| # | Workspace | Task | Model | Result |
| --- | --- | --- | --- | --- |
| 1 | throwaway repo, `calc.py` `add()` subtracts | fix so tests pass | `commandcode/claude-sonnet-5` | ran tests, read files, edited `calc.py`, re-ran tests: both pass. Only the source file changed. |
| 2 | throwaway repo, `median()` wrong for even counts | fix so tests pass | `commandcode/claude-sonnet-5` | identified the even/odd branch, edited, re-ran: 3/3 pass |
| 3 | throwaway repo, `is_palindrome()` ignores case/spaces | fix so tests pass | `commandcode/claude-sonnet-5` | normalised input, edited, re-ran: 2/2 pass |

Task 1 and 3 were run through the **installed** binary from
`~/Developer/bashwink-alpha-install`, outside the source checkout.

### Provider compatibility matrix

| Provider | Transport | Credential | Status | Evidence |
| --- | --- | --- | --- | --- |
| CommandCode (`api.commandcode.ai`) | `anthropic` (Claude models), `openai/chat` (GPT models) | `COMMANDCODE_API_KEY` env | **Verified** (paid) | completions, tool calls, edits, tests, attribution — all three tasks above |
| OpenCode gateway (`opencode/*`) | runtime-internal | none in Bashwink config | **Verified** (gateway, not a second credential) | `opencode/tidepool-alpha-free` → `PROVIDER2_OK`, exit 0 |
| DeepSeek | n/a | `DEEPSEEK_API_KEY` | **Not tested — BLOCKED** | HTTP 402 `Insufficient Balance` from the provider |
| Ollama Cloud | n/a | `OLLAMA_API_KEY` | **Not tested — BLOCKED** | HTTP 402 `Add usage credits or subscribe` |
| GitHub Copilot | device OAuth | none available non-interactively | **Not tested — BLOCKED** | requires interactive device flow |
| Local Ollama | — | — | **Not tested** | no local daemon running (`127.0.0.1:11434` closed) |

**So: one verified paid provider, one verified gateway transport, and no second independently
credentialed provider.** The multi-provider claim rests on that and nothing more.

### Model switching and session continuity

```
session ses_alpha1795433234:
  --model commandcode/claude-sonnet-5   "Remember the number 417"      -> "OK"
  --model commandcode/gpt-6.1-sol       "What number did I remember?"  -> "417"
```

Repeated with the codeword ORCHID through the installed binary: `ORCHID` returned by the
second model in the same session. A session survives a model switch **across two different
wire protocols**.

### Evidence model attribution

Real run, installed binary, 14 entries:

```
phases: {'boot': 1, 'model': 1, 'before': 6, 'after': 6}
models seen: ['commandcode/claude-sonnet-5']
tools called: ['shell', 'read', 'read', 'shell', 'edit', 'shell']
unattributed tool entries: 0
```

A switch records both models:

```
2  model  step model=commandcode/claude-sonnet-5
14 model  step model=commandcode/claude-sonnet-5 variant=default
16 model  step model=commandcode/gpt-6.1-sol variant=default
```

Exported table:

```
## Models

| model | tool calls | steps served | switched |
| --- | ---: | ---: | --- |
| `commandcode/claude-sonnet-5` | 6 | 1 | no |
```

### Evidence survives process termination

A run was started and killed with `SIGKILL` mid-session:

| Measure | Result |
| --- | --- |
| entries before / after | 18 / 22 (grew) |
| chain verification afterwards | `{"ok":true,"entries":22,...}` |

The recorder resumes a verified chain rather than forking or discarding it.

### Redaction at the real boundary

Asked the agent to run a command echoing credential-shaped strings. The evidence log recorded:

```json
{"exitCode": 0, "output": "[REDACTED] and [REDACTED]\n", "wallTimeSeconds": 0.036}
```

The raw strings (`sk-live-…`, `Bearer …`) appear nowhere in the log.

### Secret-on-disk audit

After configuring a provider and running three real tasks, every file under the install and
data directories was searched for the actual `COMMANDCODE_API_KEY` value:

| Location | Real key present |
| --- | --- |
| `opencode.json` | no |
| `data/evidence/evidence.jsonl` | no |
| any file under the data/install roots | **NONE** |

### Clean installation

`scripts/build_alpha.sh` → copied to `~/Developer/bashwink-alpha-install` (outside the repo):

| Check | Result |
| --- | --- |
| no absolute source paths baked in | 0 occurrences of the source paths |
| CLI starts | `bashwink 0.1.0` |
| doctor executes | `12 checks, 7 warning(s), 0 failures` |
| provider config loads | `✓ commandcode`, protocols `anthropic, openai` |
| evidence plugin resolves | `bashwink-evidence resolves to <install>/lib/evidence/src/index.ts` |
| boot entry recorded | `bootSeq 1` on the real run |
| missing credential fails clearly | exit 1, `COMMANDCODE_API_KEY is not set` + `export …` |
| session persistence | verified (above) |
| evidence survives termination | verified (above) |

**Note on installation method.** `bun add` of the packed tarballs **fails**:
`@bashwink/evidence` is `private: true` and depends on `workspace:*`, so it cannot resolve from
the registry. The supported alpha path is the bundled build, not npm publish. Publishing the
scope is a release decision that has not been taken.

### Test totals and CI

Committed at `d586bea` — **13/13 jobs success** on `ubuntu-latest` and `macos-15`
([run 45172805516](https://github.com/ALDRIN121/bashwink/actions/runs/45172805516)).

| Job | ubuntu-latest | macos-15 |
| --- | --- | --- |
| lint / docs integrity / scope statement / license scope / secret scan | success | single-platform jobs |
| `cli` | success — **285 tests / 16 files** | success |
| `evidence` | success | success |
| `fixtures` | success — 8 scenarios | success |
| `runtime health` | success — **17/17** and **13/13** | same |

Local suite under the pinned Bun 1.4.4: **335 tests / 17 files, 973 expect() calls, 0 fail**,
typecheck clean, oxlint `--deny-warnings` clean, `bun fmt --check` clean (44 files).

**The `cli` CI job runs 285 of the 335 tests** because it runs only `packages/bw-cli`; the
remaining 50 run in the `evidence` job. Both jobs are green, so the full 335 are executed
across the two.

**Skipped tests: one, in the `fixtures` job.** The Phase 1 demo's mock-provider leg skips when
the mock provider is not started in that job; it is not a pass and is reported as
`skipped: 1`. It is exercised by the local `fixtures/phase1-demo/run.sh` (8/8 stages) and is
not relied on by any claim above.

### A CI failure this increment produced, and what it taught

The first run at `9b0ed24` failed **both** `cli` legs with exit 127 while all other 11 jobs
passed. Two pre-flight tests assumed "there is no runtime here"; that held on this machine
(a runtime is on PATH) and not on the Linux runner. They now supply an explicit stub runtime,
which also proves the refusal happened *before* spawning and that the runtime's exit code is
propagated when the call is allowed through. Re-run with no runtime on `PATH` locally to
reproduce the CI condition: **335 pass** — so the suite no longer depends on the environment
it happens to run in.

## Phase 2 evidence (2026-11-23) — runtime reliability and BW-055

### The defect, reproduced before it was fixed

Run against the real OpenCode binary with a hand-staged plugin, one case per row. The point is
the last column: a broken plugin did not change the runtime's exit code.

| Case | Runtime exit | Evidence log | What the runtime said |
| --- | ---: | --- | --- |
| entry throws at import | 0 | absent | `WARN … message="failed to load plugin" … cause="Cause([Die(Error: probe: import boom)])"` |
| directory with no resolvable entry | 0 | absent | **nothing** |
| module with the wrong export shape | 0 | absent | `WARN … Plugin must export a default definition with an id and an effect or setup function` |

The wrapper previously returned the child's `0` verbatim, so all three looked like a successful
session that happened to call no tools.

### Commands and actual results

All commands run from the repository root with `BASHWINK_OPENCODE_BIN` pointing at the cached
`@opencode/cli@2.3.2` binary for the runtime-dependent fixtures.

Local run, then the same checks hosted at `0fd50b0`.

| Command | Exit | Actual output |
| --- | ---: | --- |
| `bun --version` | 0 | `1.4.4` |
| `bun test packages` | 0 | `252 pass / 0 fail / 731 expect() calls`, 13 files |
| `bun test packages/bw-cli` (as CI runs it) | 0 | `202 pass / 0 fail`, 12 files |
| `bun run lint` (`oxlint --deny-warnings`) | 0 | no findings |
| `bun run format` (`bun fmt --check`) | 0 | `All 38 files are formatted.` |
| `bun run typecheck` | 0 | both packages clean |
| `./fixtures/runtime-health/run.sh` | 0 | `passed: 17  failed: 0  skipped: 0` |
| `./fixtures/tool-lifecycle/run.sh` | 0 | `passed: 13  failed: 0  skipped: 0` |
| `./fixtures/contract/run.sh` | 0 | `passed: 14  failed: 0` |
| `./fixtures/idempotent-resume/run.sh` | 0 | `passed: 10  failed: 0` |
| `./fixtures/scenario_check.sh` | 0 | `passed: 8 / failed: 0` |
| `./fixtures/phase1-demo/run.sh` | 0 | `DEMONSTRATION PASSED (8 stages)` |
| `./fixtures/reset.sh --check` | 0 | `all 5 fixture(s) at baseline` |

### What the runtime-health fixture proves (17 assertions)

1. **Healthy plugin:** the real runtime boots the plugin, a `boot` entry joins the hash chain,
   and the run record says `evidence=recorded`, `expected=true`.
2. **Import throw:** wrapper exits **3**, not the child's 0; stderr names the failure and says
   the run is NOT verified; the run record persists `evidence=missing`; `evidence status`
   exits 3 and lists it; `doctor` fails its last-run check and prints the runtime log path.
3. **Unresolvable entry:** staging refuses **before the runtime starts**; the exit is 3, the
   diagnostic names the resolution rule, and the evidence log does not grow.
4. **`BASHWINK_EVIDENCE=off`:** the child's exit code is returned, stderr announces the run is
   unverified, and the record says `evidence=disabled` — distinguishable from `missing`.
5. The hash chain still verifies after all four cases.

### What the contract fixture proves (14 assertions)

- A derived contract starts at revision 1, draft, with every plan check required.
- `plan task inspect in_progress` is refused under a draft with the reason and the fix; it is
  allowed after `contract approve`.
- An observation moves the matching criterion to `passed` and records one evidence row whose
  `observationId` is the stored observation.
- One passing check does not verify a task that declares three.
- A revision that omits a criterion reports `1 dropped (kept, not deleted)`; the dropped
  criterion keeps its status, reason and evidence; approval resets to draft.
- Re-adding a dropped id is refused with exit **1** (not a crash), naming why.
- A criterion citing an undeclared check is refused before storage.
- Revision history reads back across a process boundary: 2 revisions, current = 2.

### Phase 2 hosted CI — green on both platforms

[Run 45148495146](https://github.com/ALDRIN121/bashwink/actions/runs/45148495146) at
`0fd50b0`: **13/13 jobs, `ubuntu-latest` and `macos-15`, zero failure annotations.** The first
attempt at this increment,
[run 45148067068](https://github.com/ALDRIN121/bashwink/actions/runs/45148067068), failed in
the two `runtime health` jobs **before any fixture ran**: a fresh `bun add @opencode/cli@2.3.2`
under Bun 1.4 leaves the platform binary as a stub because postinstall scripts are blocked by
default. Fixed in `0fd50b0` by declaring `@opencode/cli` as a trusted dependency in the
throwaway probe manifest. It is a genuinely CI-only defect — the local install had already run
its postinstall — and it is recorded here rather than quietly amended.

Re-run at `394b02f` ([45150430237](https://github.com/ALDRIN121/bashwink/actions/runs/45150430237))
and again at HEAD `c731ab6` ([45151661558](https://github.com/ALDRIN121/bashwink/actions/runs/45151661558)):
**13/13 jobs success**, `opencode v2.3.2` on both platforms, runtime-health 17/17 twice. On
the `c731ab6` attempt the `evidence (macos-15)` job was reported `cancelled` with no steps and
no runner assigned — an infrastructure event, not a test result — and `gh run rerun --failed`
produced a full green run. Recorded because "cancelled with no runner" is not a pass.

| Job | ubuntu-latest | macos-15 |
| --- | --- | --- |
| lint / docs integrity / scope / license scope / secret scan | success | — (single-platform jobs) |
| evidence | success | success |
| cli | success — `Ran 202 tests across 12 files` | success — `Ran 202 tests across 12 files` |
| runtime health | success — runtime-health 17/17, tool-lifecycle 13/13, `opencode v2.3.2` | success — 17/17 and 13/13 |
| fixtures | success | success |

### Unit and integration tests added (64)

| File | Tests | Covers |
| --- | ---: | --- |
| `packages/bw-cli/test/runtime-health.test.ts` | 16 | plugin entry resolution, staging refusal, run records, boot detection, tamper detection |
| `packages/bw-cli/test/contract.test.ts` | 22 | schema validation, path rules, transitions, execution gate |
| `packages/bw-cli/test/contract-store.test.ts` | 19 | migration v2, round-trip, revision sequencing, drop semantics, evidence linkage |
| `packages/bw-cli/test/contract-cli.test.ts` | 4 | the lifecycle through real subprocesses |
| `packages/bw-evidence/test/recorder.test.ts` | +3 | `boot` entries in the chain |

### What this does NOT prove

- No Windows run; the new CI job covers Linux and macOS only.
- The boot record proves `setup()` completed, not that a tool ran. A zero-tool session is
  legitimate and still recorded.
- Running the OpenCode binary directly bypasses the wrapper's health check by design.
- The contract gates task *start*, not each file/shell action (BW-059).
- No real-model run: every agent turn used the local mock provider.

## Phase 1 evidence (2026-11-23) — implemented and locally verified

### Phase 1 hosted CI — green on both platforms

Current HEAD `ad9d44e` is covered by run
[45129207277](https://github.com/ALDRIN121/bashwink/actions/runs/45129207277): **11/11 jobs, both
`ubuntu-latest` and `macos-15`**, and **zero failure-level annotations** across all eleven jobs.

The run below at `f753920` is the one that first proved the Phase 1 suite on both platforms and
is retained because its job log is quoted here; `ad9d44e` changes only workflow framing (see
"Two misleading CI signals, removed" below), not product code.

Run [45119233542](https://github.com/ALDRIN121/bashwink/actions/runs/45119233542) at
**`f753920`**: **11/11 jobs, both `ubuntu-latest` and `macos-15`.**

| Job | ubuntu-latest | macos-15 |
| --- | --- | --- |
| `cli` | success | success |
| `evidence` | success | success |
| `fixtures` | success | success |
| `lint`, `docs integrity`, `license scope`, `scope statement`, `secret scan` | success (single-instance) | — |

Read out of the `cli (ubuntu-latest)` job's own log, not inferred from a green tick:

```
Ran 141 tests across 8 files. [1.91s]        141 pass / 0 fail
$ tsc --noEmit -p tsconfig.json              (clean)
PASS  child was SIGKILLed while holding an attempt open
passed: 10  failed: 0                        (idempotent-resume fixture)
version: bashwink 0.1.0
initialised /home/runner/work/_temp/bw-smoke
8 checks, 1 failure(s): runtime              (doctor, rc=1 as asserted)
SKIP  no OpenCode runtime available          (tool-lifecycle, honestly skipped)
```

**The three risks that this run existed to settle are settled:**

1. **`bun:sqlite` on Linux** — the store passed all 141 tests including the migration,
   durability and attempt-tracking suites. The single-writer WAL assumption holds on Linux.
2. **Symlinked plugin staging on Linux** — no failure. The fixture could not exercise it
   end-to-end because the runtime is absent (it skips honestly), but `stagePlugins` and
   `stagedPluginIds` are covered by the passing unit tests on both platforms.
3. **Git subprocess fixtures on Linux** — `git --no-color diff` behaviour differs by version;
   the three git fixtures passed on `git 2.56.1` (Linux) as well as Apple Git 2.54.0.

The first attempt, run [45118931489](https://github.com/ALDRIN121/bashwink/actions/runs/45118931489)
at `ee4652f`, failed — **in the workflow, not the code**: the smoke step asserted
`test -d "$BASHWINK_HOME"` after `--version`, which never touches the filesystem, and used
`doctor || true`, discarding the exit code that *is* the BW-009 acceptance criterion. Both fixed
in `f753920`.

### Two misleading CI signals, removed in `ad9d44e`

Both were green runs saying something red, and neither was a test or product defect.

1. **The `fixtures` job carried a red failure annotation on a run where every step exited 0.**
   `bun test` detects GitHub Actions via `GITHUB_ACTIONS=true` and emits each assertion failure as
   an `::error::` workflow command. The `failed-test` fixture is *supposed* to fail — that is the
   assertion — so the step passed while the UI showed `Expected: "hello-world" /
   Received: "-hello-world-"` as a failed check at `.github#23`. Present on both `fixtures` legs.
   Fixed by unsetting the variable for that one command (`env -u GITHUB_ACTIONS bun test`); the exit
   code is still the signal and a negative control confirms the step still fails when the suite
   genuinely passes.

2. **Every job carried `Node.js 20 is deprecated … forced to run on Node.js 24`.** `checkout@v4`
   and `setup-python@v5` declare `runs.using: node20`, so they were executing on GitHub's
   compatibility shim. Currently a warning; when the shim is removed those jobs stop starting
   entirely. Bumped to the first majors that declare `node24` — `checkout@v5`,
   `setup-python@v6` — confirmed per tag from `action.yml`, not from the version number (the two
   actions moved at different majors).

Read from the run rather than inferred: run `45129207277` reports **0** failure-level annotations
across all eleven jobs (three `notice` annotations remain, all macOS arm64 queue-capacity), and the
job log on `fixtures (ubuntu-latest)` still shows `2 pass / 1 fail` — the fixture still reproduces
its bug — with the step itself green because the failure is the assertion.

### Test totals

| Suite | Tests | Result | Command |
| --- | ---: | --- | --- |
| `@bashwink/evidence` (Phase 0 recorder) | 47 | **47 pass / 0 fail** | `bun run test:evidence` |
| `@bashwink/cli` (Phase 1) | 141 | **141 pass / 0 fail** | `bun run test:cli` |
| **Total** | **188** | **188 pass / 0 fail** — on Linux and macOS | `bun run test` |

Typecheck: `tsc --noEmit` clean on **both** packages (`bun run typecheck`). Semantic lint:
`oxlint --deny-warnings` clean over 32 files. Formatting: `bun fmt --check` clean.

### What each Phase 1 acceptance criterion was verified *by*

| Task | Acceptance criterion | Verified by | Result |
| --- | --- | --- | --- |
| BW-008 | `--help`/`--version` work from a clean install | subprocess tests asserting exit 0 and the Bashwink name | pass |
| BW-008 | upstream name only where attribution requires | `--version` prints `bashwink 0.1.0` | pass |
| BW-009 | missing preconditions → actionable message + nonzero exit | `doctor` exit **1** without a runtime, **0** with one | pass |
| BW-009 | no credentials printed | planted sentinel must not appear in stdout **or** stderr; reports length+fingerprint only | pass |
| BW-010 | onboarding tested against clean home and untrusted fixtures | trust tests + `BASHWINK_HOME`-isolated subprocess runs | pass |
| BW-010 | defaults cannot silently grant shell/write | `UNTRUSTED_POLICY` asserted as data; `--approve` cannot override a hard `deny` | pass |
| BW-011 | build agent can edit, plan agent cannot | `assertEditable` refuses `draft`/`rejected`; file bytes unchanged | pass |
| BW-011 | edits, diffs, undo, cancellation, resume across three fixtures | three real git fixtures; undo byte-identical and idempotent | pass |
| BW-012 | invalid transitions rejected | `InvalidTransitionError` with from/to and the allowed set | pass |
| BW-012 | task graph survives restart | reopen test: plan + statuses + transition history restored | pass |
| BW-012 | migration rollback documented | `Store.rollback()` executed by a test, then re-migrated | pass |
| BW-013 | example plan and machine schema validate | 19 validator tests incl. cycles, unknown deps, approval attribution | pass |
| BW-013 | plan renders in terminal and can be inspected before editing | `plan show` renders the graph; `--json` emits the schema | pass |
| BW-014 | tool sequence complete for fixture runs | **real runtime**: `before`/`after` joined on call id | pass |
| BW-014 | secret fixture values absent | planted `sk-proj-…` sentinel absent from the log | pass |
| BW-014 | events append-only and survive crash | second run extended 2 → 4 lines; chain verified | pass |
| BW-015 | export verified against raw process result | `digestFile()` sha256 of the raw output, recomputable | pass |
| BW-015 | failure and `not_run` statuses | `pass`/`fail`/`not_run` kept distinct end to end, incl. rendering | pass |
| BW-016 | tool events task-linked or `unassigned` with reason | `taskID` from the durable marker; `unassignedReason` otherwise | pass |
| BW-016 | interrupted state survives restart | SIGKILL fixture then a fresh process reads it back | pass |
| BW-019 | kill/restart neither double-edits nor falsely verifies | real SIGKILL, `writes=1`, reopened to `in_progress` | pass |

### The two fixtures, with their real output

**`fixtures/idempotent-resume/run.sh` — 10 pass / 0 fail (real SIGKILL)**

```
PASS  child was SIGKILLed while holding an attempt open
PASS  the unfinished attempt survived the kill and is reported
PASS  the interrupted task is reported as in_progress, not verified
PASS  resume reopened the task into in_progress
PASS  resume did NOT claim the abandoned task passed
PASS  resume states the work is unverified and lists what to re-run
PASS  an abandoned attempt is not counted as applied, so resume re-checks the file
PASS  the identical write was applied exactly once
PASS  the second attempt was skipped by fingerprint, not by luck
PASS  verification refused: the state machine forbids it from here
passed: 10  failed: 0
```

**`fixtures/tool-lifecycle/run.sh` — 13 pass / 0 fail against the real OpenCode binary**

```
{"total":2,"befores":1,"afters":1,"matched":1,"exits":[0],"tools":["shell"],
 "linked":2,"reasoned":0,"bare":0,"taskIDs":["inspect"]}
PASS  at least one 'before' event was recorded
PASS  at least one 'after' event was recorded — the outcome is captured
PASS  every after-event shares a call id with its before-event
PASS  the shell exit status was captured (0)
PASS  no event is silently unattributed
PASS  events were attributed to the active task
PASS  the planted secret never reached the log
PASS  the second run extended the log instead of rewriting it
PASS  the hash chain still verifies after two runs
PASS  running a tool did not verify the task
passed: 13  failed: 0  skipped: 0
```

`tool: "shell"` and `exit: 0` are the real values read out of the log, not asserted into
existence: the mock asked the agent to run `printf 'bw-mock-ok\n'` and that command's exit
status is what was captured (see the `Nested exit code` pitfall in the Phase 0 section — the
status is lifted out of `output.exitCode`, not read from a top-level field).

**`fixtures/phase1-demo/run.sh` — the Phase 1 exit demonstration, 8 stages, one plan**

```
1. doctor — preconditions              5. patch — one real agent turn
2. trust the workspace                 6. terminate mid-check (SIGKILL)
3. plan — inspectable objective        7. resume — reopen, claim nothing
4. approve — edits blocked until then  8. inspect events — what actually ran

PASS  an after-event is joined to its before-event
PASS  the shell exit status was captured
PASS  every event is task-linked or explicitly unassigned
PASS  the killed task is back in_progress, not verified
PASS  nothing was verified by the interruption
PASS  the evidence hash chain verifies after the whole walkthrough
DEMONSTRATION PASSED (8 stages)
```

### Three real defects found only by running the thing

1. **The evidence plugin was never staged.** `stagePlugins()` existed and was unit-tested, but
   `main.ts` never called it — so the real runtime ran the tool, printed the output, exited 0,
   and recorded **nothing**. Every unit test passed throughout. The end-to-end fixture is what
   caught it, and it is the reason BW-014's acceptance is worded "the tool sequence is complete
   for fixture runs" rather than "the hooks fire".
2. **An `exports` target cannot be an absolute path.** The first staging attempt wrote
   `{"exports": {".": "/abs/path/index.ts"}}`, which the loader skipped **silently** — no
   plugin, no error, no log line. Then a relative re-export shim failed too, because `/tmp` is a
   symlink to `/private/tmp` on macOS so the computed `../../..` did not resolve. Both are
   recorded in `stagePlugins`'s docstring; the fix is a symlink to the real package, which
   cannot drift from it and resolves its dependencies from the real location.
3. **`git --no-color diff` is not valid.** The flag belongs to the subcommand. Two git fixtures
   were asserting against empty output until this was fixed — the tests were wrong, not the
   code, and the failure was an empty string rather than an error.

### What Phase 1 evidence is and is not

- **Verified on Linux and macOS.** `cli` and `evidence` jobs are green on `ubuntu-latest` and
  `macos-15` (run 45119233542). The end-to-end runtime evidence (BW-014, the 8-stage demo) was
  produced **locally on macOS arm64** only, because CI deliberately does not install the
  225 MB runtime package; the fixture reports `SKIP` there rather than passing vacuously.
- **No real model provider was used.** The agent turns went through the local mock
  (`127.0.0.1`, ADR-006). That proves the tool-lifecycle seam; it does not prove behaviour
  against a hosted model.
- **`bun:sqlite` is a single-writer assumption.** Concurrent agents are Phase 4 (ADR-004).
- **The doctor's `docker` check only tests presence on `PATH`.** It does not verify the daemon
  is reachable.
- **`current-plan.json` and the SQLite store are two sources of truth**, written together by
  the CLI. A crash between the two writes could desynchronise them.


## Final remediation evidence (2026-11-23)

### Licensing (ADR-009)

| Check | Command / method | Result |
| --- | --- | --- |
| FFmpeg is inside `libopentui.dylib` | `nm -gU libopentui.dylib` | **796** FFmpeg symbols, 0 external `libav*` dylib deps |
| The dylib is embedded in the binary | full-length byte compare at offset | **True**, offset **167,016,147** |
| No-FFmpeg build is possible | `zig build -Doptimize=ReleaseFast` (no prefix) | `warning: … building without video`, **exit 0** |
| FFmpeg symbols after rebuild | `nm -gU` | **796 → 0 genuine** (1 regex hit is `_ot_video_set_av_sync_offset`, an OpenTUI API name) |
| Public video API preserved | `nm -gU \| grep ot_video` | **11** symbols still exported |
| Exported-symbol delta | `comm -23` on sorted symbol sets | 2,702 → 1,888; **814 removed**, 795 of them `_ff_*` internals |
| No-FFmpeg library loads and renders | `OPENTUI_LIB_PATH` + TUI start | **no init errors**, TUI rendered (10,792 B) |
| ABI check passes | `ot_context_abi_version` | version **1** matches |
| `OPENTUI_LIB_PATH` is honoured | negative control → nonexistent path | `Error: Failed to initialize OpenTUI render library (set by OPENTUI_LIB_PATH)` |
| Mechanism enables replacement | positive control → re-signed modified dylib | TUI rendered normally |
| Notices bundle generated | `generate_notices.py --model PM-1 --no-ffmpeg` | 7 components, 30,075 B, **FFmpeg excluded** |
| Notices bundle (stock) | `generate_notices.py --model PM-1` | 8 components, 58,866 B, FFmpeg + LGPL included |
| Release licensing gate | `check_license_scope.py --fail-on-open` | **exit 0** — no release blockers |

### Fixture scenarios (previously unexecuted)

| Check | Result |
| --- | --- |
| `fixtures/scenario_check.sh` | **8 / 8 pass** |
| cancellation: killed mid-run (SIGKILL) | 3/5 steps done, **step-5 absent** — no completion claimed |
| cancellation: partial artifacts visible | yes; fixture resets clean afterwards |
| rollback: mutate then revert | file **byte-identical** to baseline (`3d29c1f0…`) |
| rollback: working tree clean after revert | yes |

### Mock provider defect (Part 3 finding)

The mock previously ran `printf 'bw-mock-fail'; exit 7` while its final message claimed
"the command printed bw-mock-ok" — so the failure path was indistinguishable from success and
every transcript's `exit=7` was unexplained. Fixed with `--scenario ok|fail`.

| Scenario | Command run | Evidence `exit` | Model's final text |
| --- | --- | ---: | --- |
| `ok` | `printf 'bw-mock-ok\n'` | **0** | claims success (matches) |
| `fail` | `printf 'bw-mock-fail\n'; exit 7` | **7** | **admits exit 7** (matches) |

Both verified end-to-end: **4 / 4 assertions pass**.

### Pinned toolchain

| Check | Result |
| --- | --- |
| `bun install --frozen-lockfile` under Bun 1.4.4 | exit 0, no changes |
| `bun run test:evidence` under Bun 1.4.4 | **47 pass / 0 fail** |
| `typecheck` under Bun 1.4.4 | exit 0 |

### Full local verification (9 checks)

| # | Command | Exit |
| ---: | --- | ---: |
| 1 | `bun run test:evidence` → 47 pass / 0 fail | 0 |
| 2 | `bun run --cwd packages/bw-evidence typecheck` | 0 |
| 3 | `python3 scripts/verify_bashwink_docs.py` → `Audit: PASS` | 0 |
| 4 | `python3 scripts/generate_status_summary.py --check` | 0 |
| 5 | `python3 scripts/check_license_scope.py --inventory …` | 0 |
| 6 | `python3 scripts/check_license_scope.py … --fail-on-open` | **0** (was 3) |
| 7 | `./fixtures/reset.sh --check` | 0 |
| 8 | `./fixtures/scenario_check.sh` | 0 |
| 9 | `python3 scripts/generate_notices.py --model PM-0` | 0 |

### CI — still never executed

**No hosted run exists.** Verified concretely: `git remote -v` returns **nothing** (no remote
is configured) and `gh auth status` reports *"You are not logged into any GitHub hosts."*
Every workflow step was validated locally instead (see the table above), but **local success
is not evidence that CI passes**. BW-006 stays In progress.

## Recorder defect remediation (F-02 / F-03 / F-08)

| Finding | Command | Observed before fix | Observed after fix |
| --- | --- | --- | --- |
| **F-02** object bypass | `normalise({nested:{message:'x'.repeat(10000)}}, 100)` | **10,025 bytes** stored, `truncated: true` | **105 bytes** stored, `truncated: true` |
| **F-02** array bypass | `normalise(<2000-element array>, 100)` | **134,891 bytes** | **111 bytes** |
| **F-02** multibyte | `normalise({t:'€'.repeat(5000)}, 100)` | **15,008 bytes** | **104 bytes** |
| **F-03** note redaction | token written via `note` | **present on disk** | `[REDACTED]` |
| **F-03** raw `record()` | token written via `record()` | **present on disk** | redacted |
| **F-04** peer pin | `packages/bw-evidence/package.json` | `^2.3.2` (caret) | exact `2.3.2` |
| **F-04** clean consumer | `bun install` in empty dir, registry only | never performed | **259 packages, exit 0**, `@opencode/plugin@2.3.2` |
| **F-04** plugin identity | `import("@opencode/plugin")` | unverified | `Plugin` export present; our definition's key set **matches** `Plugin.define` output |
| **F-01** runner label | `grep macos-14 .github/workflows/` | present | absent; `macos-15` (retirement confirmed from GitHub's changelog) |
| **F-08** resume on tampered log | reopen after editing an entry | extended the corrupted chain | **refuses**; `health.ok === false`, `length === 0` |

### Bashwink's own suite

| Command | Result | Exit |
| --- | --- | --- |
| `bun run test:evidence` | **47 pass / 0 fail**, 95 `expect()` calls | 0 |
| `bun run --cwd packages/bw-evidence typecheck` | clean | 0 |
| `python3 scripts/verify_bashwink_docs.py` | `Audit: PASS` | 0 |
| `python3 scripts/generate_status_summary.py --check` | status block matches the register | 0 |
| `python3 scripts/check_license_scope.py --inventory docs/bashwink/DEPENDENCY_LICENSES.json` | 48/48 decided | 0 |
| `... --fail-on-open` | correctly fails on the one OPEN release blocker | **3** |
| `./fixtures/reset.sh --check` | all 5 at baseline | 0 |
| live agent run, hardened recorder | `before` + `after`, `exit=7` recorded | 0 |

Test count went 32 → 47: **15 new regression tests**, none existing test weakened or removed.

### Reproduction harness output (before → after)

```
F-02 serialized length = 10025 (cap 100)   ->  105
F-02b array serialized length = 134891     ->  111
F-02c multibyte bytes = 15008 (cap 100)    ->  104
F-03 token on disk in note = true          ->  false
F-03b raw record() token on disk = true    ->  redacted
--- 5 defect(s) reproduced ---             ->  --- 0 defect(s) reproduced ---
```

## Phase 0 tasks

## CI execution (real GitHub Actions runs — 2026-11-23)

**Repository:** `https://github.com/ALDRIN121/bashwink`, branch `main`.
**CI DID run on the initial push.** `gh run list` returning "no runs found" was a timing
artifact; the run existed moments later. Nothing was wrong with the trigger configuration.

### Run history

| Run | Commit | Workflow | Conclusion | Duration |
| --- | --- | --- | --- | ---: |
| [45064795624](https://github.com/ALDRIN121/bashwink/actions/runs/45064795624) | `437c742` | `verify` | **failure** — 7/8 jobs, secret scan failed | 26 s |
| [45065505536](https://github.com/ALDRIN121/bashwink/actions/runs/45065505536) | `9b95d37` | `verify` | **success** — 8/8 jobs | 22 s |
| [45066245596](https://github.com/ALDRIN121/bashwink/actions/runs/45066245596) | `0b09620` | `verify` | **success** — 8/8 jobs | — |
| [45067382809](https://github.com/ALDRIN121/bashwink/actions/runs/45067382809) | `8a3286c` | `verify` | **success** — 8/8 jobs | 29 s |
| [45111515216](https://github.com/ALDRIN121/bashwink/actions/runs/45111515216) | `c536466` | `verify` | **success** — 9/9 jobs (format-only gate) | 25 s |
| [45112004423](https://github.com/ALDRIN121/bashwink/actions/runs/45112004423) | `0c299df` | `verify` | **success** — 9/9 jobs | 27 s |
| [45112152598](https://github.com/ALDRIN121/bashwink/actions/runs/45112152598) | `a86de7a` | `verify` | **success** — 9/9 jobs | 34 s |
| [45112989970](https://github.com/ALDRIN121/bashwink/actions/runs/45112989970) | `bf33e20` | `verify` | **success** — 9/9 jobs, **semantic lint + gate self-test** | 28 s |
| [45065638555](https://github.com/ALDRIN121/bashwink/actions/runs/45065638555) | `9b95d37` | `upstream-compat` | **failure** — 28 `Ripgrep` tests per platform | — |
| [45066246923](https://github.com/ALDRIN121/bashwink/actions/runs/45066246923) | `0b09620` | `upstream-compat` | **success** — both platforms, all 11 steps each | ~5 min |
| [45110993064](https://github.com/ALDRIN121/bashwink/actions/runs/45110993064) | `8a3286c` | `upstream-compat` | **success** — both legs | 9 m 46 s |
| [45112577853](https://github.com/ALDRIN121/bashwink/actions/runs/45112577853) | `8a3286c` | `upstream-compat` | **cancelled** — superseded by the run below | — |
| [45113462602](https://github.com/ALDRIN121/bashwink/actions/runs/45113462602) | `bf33e20` | `upstream-compat` | **success — both legs at the lint-gate commit** | 10 m 4 s |

### `upstream-compat` results, run 45113462602 (commit `bf33e20`)

Re-dispatched at the commit carrying the real lint gate. This proves the **upstream** OpenCode
baseline, not Bashwink code, and it is the run that satisfies the documented gate at the current
commit rather than three commits behind it.

| Step | ubuntu-latest | macos-15 |
| --- | --- | --- |
| Check out the pinned upstream | success (`v2.3.2`) | success |
| Install upstream dependencies | success | success |
| Ensure bash >= 4 | success | success |
| Install the pinned ripgrep | success (`15.1.0`, SHA-256 checked) | success |
| **Upstream core suite** | **7,251 pass / 0 fail** (`Ran 7596 tests across 326 files`) | **7,561 pass / 0 fail** (`Ran 7595 tests`) |
| Upstream SDK suite | success — 40 tests / 0 fail | success — 40 tests / 0 fail |

Note the commit relationship honestly: `verify` ran at `bf33e20` (the lint gate) and
`upstream-compat` also ran at `bf33e20`. HEAD moved to `b76c8f2` afterwards, which is a
**documentation-only** commit — `git diff bf33e20..b76c8f2` touches four `.md` files and no
source, workflow or lockfile, so the upstream baseline result carries over unchanged.

### `upstream-compat` results, run 45066246923 (commit `0b09620`)

This job proves the **upstream** OpenCode baseline, not Bashwink code. Both platform legs fully
green, including the step that previously failed on every platform:

| Step | ubuntu-latest | macos-15 |
| --- | --- | --- |
| Check out the pinned upstream | success (`v2.3.2 @ c0ad18b402eb…`) | success (same SHA) |
| Install upstream dependencies | success | success |
| Ensure bash >= 4 | success | success |
| **Install the pinned ripgrep** | **success** — `downloading …x86_64-unknown-linux-musl.tar.gz`, `rg.tar.gz: OK`, `ripgrep 15.1.0 (rev af60c2de9d)` | **success** — `…aarch64-apple-darwin.tar.gz`, `rg.tar.gz: OK`, same version |
| **Upstream core suite** | **success — 7,251 pass / 345 skip / 0 fail** | **success — 7,561 pass / 34 skip / 0 fail** |
| Upstream CLI suite | success — 408 pass / 9 skip / 0 fail | success — same |
| Upstream SDK suite | success — 40 pass / 0 fail | success — same |
| Upstream compatibility report | success — `Baseline c0ad18b402eb (v2.3.2)`, `Commits ahead: 0` | success |

The zero-failure result on **both** platforms is the direct proof the ripgrep fix was correct:
the same 28 tests failed on both legs before it, and now none do.

### `verify` job-level results, run 45065505536 (commit `9b95d37`)

| Job | Conclusion | Duration |
| --- | --- | ---: |
| docs integrity | **success** | 6 s |
| evidence (ubuntu-latest) | **success** | 10 s |
| evidence (macos-15) | **success** | 11 s |
| fixtures (ubuntu-latest) | **success** | 10 s |
| fixtures (macos-15) | **success** | 23 s |
| license scope | **success** | 5 s |
| secret scan | **success** | 9 s |
| scope statement | **success** | 5 s |

### Lint gate — the criterion was unmet twice, and how it was finally satisfied

BW-006's acceptance reads *"PR gets deterministic **lint**, typecheck, unit, secret scan and
supported-platform smoke status"*, and the independent review (correction item 2) asked for a
root lint gate. Typecheck existed; **lint did not** — no linter config, no script, no step. So
BW-006 was marked Done while the criterion was unmet.

**First attempt was insufficient.** `bun fmt --check` was added and described as the lint gate.
That was wrong: `bun fmt` is a **formatter**. It rewrites whitespace and reports nothing about
unused bindings, unreachable code, `debugger` statements, or any other semantic defect. A tree
can be perfectly formatted and full of real lint errors. Presenting it as lint is precisely the
kind of criterion-relabelling this gate exists to prevent.

**Actual lint gate.** `oxlint` 1.94.0, pinned exactly in `package.json` and `bun.lock`. Chosen
over ESLint because it is one self-contained binary with no plugin resolution, so a runner
installs and runs it deterministically. `categories.correctness: error` in `.oxlintrc.json`,
and `--deny-warnings` so a warning cannot exit 0.

Two gates, deliberately separate — neither substitutes for the other:

| Gate | Command | What it proves |
| --- | --- | --- |
| Semantic lint | `bun run lint` → `oxlint --deny-warnings packages` | no correctness defects |
| Formatting | `bun run format` → `bun fmt --check packages` | style is deterministic |
| Gate self-test | `bun run lint:gate` → `scripts/check_lint_gate.sh` | both directions actually work |

`check_lint_gate.sh` asserts four independent things, because a nonzero exit alone proves
nothing about a working gate:

| # | Assertion | Why it is needed |
| --- | --- | --- |
| 1 | the real tree lints clean | the positive control |
| 2 | the scope linted **>0 files** | oxlint exits **0** on `No files found to lint` — a scope typo would otherwise be a vacuous green |
| 3 | `fixtures/lint-violation/bad.ts` is rejected | the negative control |
| 4 | rejection names `no-unused-vars` **and** `no-debugger`, and is not a crash/config error | an exit 1 from a broken invocation is not a detection |

Negative controls exercised by hand as well:

| Control | Result |
| --- | --- |
| Committed fixture with `no-unused-vars` + `no-debugger` | exit **1**, both rules named |
| Scope typo (`packges`) | gate **FAILS** as vacuous — `linted ZERO files` |
| `.oxlintrc.json` categories gutted | still exit 1 — rules fire from defaults, not only the config |

Applying the formatting gate earlier was **formatting-only** (5 trailing commas plus rewraps);
47/47 tests and typecheck were re-run afterwards.

### CI results for both gates, run 45112989970 (commit `bf33e20`)

Read out of the lint job's own log, not inferred from a green tick:

```
$ oxlint --deny-warnings packages
Found 0 warnings and 0 errors.
Finished in 5ms on 5 files with 82 rules using 2 threads.

PASS  tree lints clean (exit 0)
PASS  lint scope 'packages' actually contained 5 file(s)
PASS  fixture rejected with exit 1
PASS  fixture rejected for no-unused-vars (a semantic rule actually fired)
PASS  fixture rejected for no-debugger (a second independent rule fired)
PASS  failure came from lint diagnostics, not from a broken invocation
passed: 6  failed: 0

$ bun fmt --check packages
All 7 files are formatted.
```

### What the CI logs prove was actually executed

Not inferred from a green tick — read out of the job logs:

| Check | CI evidence |
| --- | --- |
| Pinned Bun | `bun-version: 1.4.4`, log: `Using a cached version of Bun: 1.4.4+38afee6c8` |
| **Lint** | `$ oxlint --deny-warnings packages` → `Found 0 warnings and 0 errors. Finished in 5ms on 5 files with 82 rules` |
| **Lint gate self-test** | `passed: 6  failed: 0` — tree clean, scope non-empty, fixture rejected for both rules |
| **Formatting** | `$ bun fmt --check packages` → `All 7 files are formatted.` |
| Evidence suite | `47 pass / 0 fail`, `Ran 47 tests across 1 file` — **on both** ubuntu and macos-15 |
| Individual assertions ran | `(pass) redact > scrubs github, aws, slack and bearer tokens`, `(pass) redact > scrubs PEM private key blocks`, … |
| Fixtures on Linux | `created 5 fixtures`, then `OK read-only-explore / one-file-edit / failed-test / cancellation / rollback`, `all 5 fixture(s) at baseline` — **the platform risk did not materialise** |
| Dirty-tree gate | `# --check must FAIL on a dirty tree` executed |
| `failed-test` at baseline | `Ran 3 tests across 1 file` and the job asserts it fails for the documented reason |
| Cancellation & rollback | `scenario_check.sh`: `passed: 8 / failed: 0` on both platforms |
| License scope | `packages inventoried: 1641`, `decisions recorded: 48`, `open + release-blocking: (none)` |
| Secret scan | `OK: scanner detects a planted credential` + `OK: no credential patterns in the tree (no path exclusions)` |

### Two real CI defects found, which local validation had missed

**1. Secret scan failed on the initial push** (`45064795624`). The scanner flagged
`packages/bw-evidence/test/recorder.test.ts` lines 84–86, 97, 439. Those were the redaction
tests' own inputs — placeholder shapes (`ghp_` + 36 repeated chars, AWS's documented
`AKIA...EXAMPLE`, an all-`A` `github_pat_`) — not a credential leak. They were still
credential-shaped literals at rest.

My previous local "validation" of this job had only checked the scanner's *logic*, never run it
against the tree. **That is exactly what CI is for.**

Fix: a `credential(...)` helper assembles each fixture from parts at runtime. All five samples
were re-verified to still be caught by `redact()` with `[REDACTED]` emitted, so no assertion
was weakened. The workflow's pre-existing `--exclude='*.md'` and `--exclude='mock_provider.py'`
workarounds were also removed — they hid genuine blind spots and are no longer needed; the tree
now scans clean with **no path exclusions**.

**2. `upstream-compat` failed on both platforms** (`45065638555`), 28 tests each, all
`Ripgrep > ...`. Root cause from the log:

```
error: test attempted network request:
  GET https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/
      ripgrep-15.1.0-aarch64-apple-darwin.tar.gz
  — provide an explicit HttpClient or disable the fetch
```

The upstream filesystem suite shells out to `rg`; finding none on `PATH` it tries to download
15.1.0 mid-test, and the effect harness forbids network access. Invisible locally because
Homebrew's `rg` 15.1.0 is on this machine's `PATH`. Fix: install exactly the version pinned in
`packages/core/src/ripgrep/binary.ts` and verify its published SHA-256 before use.

**This is an environment requirement, not a Bashwink defect** — three prior local runs of the
same suite passed only because the binary happened to be present.


| Task | Revision | Command / test | Exit | Evidence | Supports acceptance? |
| --- | --- | --- | ---: | --- | --- |
| BW-001 | `c0ad18b40` | `git describe --tags` → `v2.3.2`; `bun install --frozen-lockfile` (1,583 pkgs, 75 s) | 0 | `UPSTREAM_BASELINE.md` §1–2 | Yes — SHA, license, toolchain, commands recorded |
| BW-002 | `c0ad18b40` | `bun run --cwd packages/core test` (macOS `/bin/bash` 3.2.57) | 1 | 7,553 pass / 39 skip / **3 fail** | Yes — failures diagnosed, not hidden |
| BW-002 | `c0ad18b40` | `bun run --cwd packages/core test` (**bash 5.3.20 first on `PATH`**) | **0** | **7,556 pass / 39 skip / 0 fail**, 98,776 `expect()` calls, 293 s | **Yes — the 3 failures were the interpreter, confirmed** |
| BW-002 | `c0ad18b40` | `bun run --cwd packages/cli test` | 0 | 408 pass / 9 skip / 0 fail | Yes |
| BW-002 | `c0ad18b40` | `bun run --cwd packages/sdk test` | 0 | 40 pass / 0 fail | Yes |
| BW-002 | local | `bun run --cwd packages/cli build --single --skip-install --skip-web-ui` | 0 | `dist/cli-darwin-arm64/bin/opencode`, 198 MB | Yes |
| BW-002 | local | `./opencode --version` | 0 | `opencode v0.0.0-detached-202611221836` | Yes |
| BW-002 | macOS `/bin/bash` 3.2.57 | `bash -c '[[ -n <(printf x > m) ]]; wait "$!"'` | 127 | `wait: pid … is not a child of this shell` | Yes — root cause of the 3 failures |
| BW-003 | local | 32 unit tests, `bun run test:evidence` | 0 | 32 pass / 0 fail | Yes |
| BW-003 | local | `tsc --noEmit -p packages/bw-evidence/tsconfig.json` | 0 | clean | Yes |
| BW-003 | live | agent turn vs. mock provider: tool call → `printf 'bw-mock-ok\n'` → evidence `before`+`after` `exit=0` | 0 | `evidence.jsonl` 2 entries, chain verified | **Yes — controlled tool call recorded** |
| BW-003 | live | failing variant: `printf 'bw-mock-fail\n'; exit 7` | 0 | evidence recorded `exit=7`, not a false success | Yes |
| BW-003 | live | deny probe: throw in `execute.before` | 0 | tool result `✗ … failed`; **no marker file created** | **Yes — deny seam proven** |
| BW-003 | live | ordering swap (deny registered before evidence) | 0 | evidence log **empty** after denial | Yes — found constraint 1: a throwing hook aborts the rest of the chain |
| BW-003 | live | removed `zz-deny` from config `plugins` array, directory still on disk | 0 | call still denied | Yes — found constraint 2: `plugin/` auto-loads every subdirectory, config list does not disable |
| BW-004 | — | ADR-001 written and signed | — | `ADR-001-FOUNDATION-AND-FORK.md` | Partial — **owner unassigned, no reviewer** |
| BW-005 | `c0ad18b40` | walk 1,641 `package.json` files, tally `license` | — | MIT 1,218 / Apache 142 / ISC 118 / LGPL 4 / none 37 | Partial — **notices file not generated** |
| BW-006 | — | `.github/workflows/verify.yml` written | — | **never executed** | **No** |
| BW-007 | local | `fixtures/create_fixtures.sh` | 0 | 5 fixtures, baselines in `BASELINES.txt` | Yes |
| BW-007 | local | `fixtures/reset.sh --check` on dirty tree | 1 | rejects: `HEAD is baseline but the working tree is dirty` | Yes — negative path |
| BW-007 | local | `fixtures/reset.sh` then `--check` | 0 | all 5 at baseline, tree clean | Yes |
| BW-007 | local | `cd fixtures/failed-test && bun test` at baseline | 1 | 2 pass / 1 fail (`trims leading and trailing dashes`) | Yes — reproduces the bug |
| BW-007 | local | same fixture, fixing **implementation** only | 0 | 3 pass / 0 fail | Yes — fix shape is correct |
| BW-007 | local | `cd fixtures/one-file-edit && bun test` at baseline | 1 | 2 pass / 1 fail (`subtracts in the documented order`) | Yes |
| BW-043 | `c0ad18b40` | `upstream_sync.py --offline` | 0 | verdict `BASELINE_ONLY` | Yes |
| BW-043 | `v2.3.1` | `upstream_sync.py --target v2.3.1` | 0 | `LOW_RISK`, 77 files, 1 commit | Yes |
| BW-043 | `v2.2.7` | `upstream_sync.py --target v2.2.7` | **1** | `REVIEW_REQUIRED`, 3,404 files, **18 breaking declarations** | Yes — detector is not vacuous |
| BW-090 | — | ADR-002…006 written | — | `ADR-002`…`ADR-006` | Yes |

## Known failures — resolved

The 3 shell-scan parity failures seen on the first run were **entirely the interpreter**, now
confirmed rather than inferred. Re-running the identical suite with bash 5.3.20 first on
`PATH`:

```
7556 pass   39 skip   0 fail   98776 expect() calls
Ran 7595 tests across 326 files. [293.35s]      EXIT=0
```

Baseline expectation for CI: **7,556 / 0 fail with bash ≥ 4.3**, and `3 fail` with macOS
`/bin/bash` 3.2.57. Both are recorded so a future run can be diagnosed instantly.

Root cause, reproduced outside the harness:

```
$ /bin/bash --noprofile --norc -c '[[ -n <(printf x > m) ]]; wait "$!"'
/bin/bash: wait: pid … is not a child of this shell      # exit 127
```

macOS `/bin/bash` is 3.2.57 (GPLv2; Apple does not ship bash 4+). The suite needs
`probe() case … esac` in command substitution and `wait "$!"` after a process substitution,
both bash-4 syntax. Upstream files were **not** patched (BW-002 says document first).

## Claims explicitly NOT made

- No Windows run of any command. Linux and macOS are covered by CI.
- No real-model agent run; every agent turn used the local mock provider (ADR-006).
- `ctx.event.subscribe` and `permission.hook("evaluate")` are source-verified only, never
  exercised.
- Upstream files were not patched (BW-002).
- Evidence health is proven at plugin start-up, not continuously through a session.
- The TaskContract gates task start; it does not yet police individual file or shell actions
  (BW-059), and there is no interactive edit/assumption-ledger UX (BW-056).
- No claim is made that a green CI run on this repository proves the same on an untested
  platform or a different runtime version.


## VM provider relay — synthetic milestone

On macOS arm64 with pinned Bun 1.4.4 and OpenCode 2.3.2, the local package suite
passed 427 tests with exit 0. Relay and guest negative tests passed with synthetic
credentials. The disposable Apple VM fixture used the private virtual socket and a
host-only synthetic upstream. The pinned OpenCode TUI completed a multi-file coding
task, approved guest tests, resumed the session, rejected foreign or corrupt state,
reviewed and applied changes, and ran protected tests. Guest state, PTY capture and
host usage records did not contain the synthetic credential. This test uses the
test-only launcher to inject a synthetic upstream into the same VM runner.

The relay tests cover invalid capabilities, route and model denial, private DNS
addresses, redirect refusal, request limits, hosted-tool denial and a credential
reflected in a successful JSON response. They do not establish comprehensive
credential non-disclosure against a malicious upstream. A real paid provider, live
stream interruption, rate-limit and authentication failures, and an installed live
coding session are BLOCKED or NOT_RUN. Authentication and rate-limit errors have synthetic status tests. Other upstream errors
currently report a generic failure. Request limits are not a monetary ceiling. BW-031 and BW-032 remain partial.

Reproduce the synthetic VM fixture with pinned input directories using
`PYTHONPATH=<PySquashfsImage-dir> python3 fixtures/native-offline/vm-boundary.py
<alpine-inputs> --opencode-inputs <runtime-inputs> --project-cli --relay-inputs
<relay-inputs>`. The host requires Virtualization.framework entitlement and a
disposable workspace. Existing workspace, baseline refresh and early-journal
limitations remain open. No CI run was requested for this milestone.


## Milestone 4 baseline — live-provider gate

On 24 November 2026, the clean `codex/v0.1.0-alpha-preparation` checkout at
`f7921bd548ce4ed39fb151ac3d35616cf33cb11a` ran `bun test packages` using Bun
1.4.4 on Darwin arm64. The command exited 0 with 428 passed and 0 failed across
27 files. This result is the package suite, not a live-provider or VM acceptance run.
No commonly named supported provider credential was present in this agent process.
No authorized live account was identified. Live-provider qualification is BLOCKED.
The remaining milestone checks were not run at this gate.


## CommandCode live VM coding — 24 November 2026

On macOS 27.0.1 build 26A434 arm64, the installed VM fixture built from
`90687438` with the `f7921bd` relay selected `commandcode/claude-sonnet-5` through
the host relay. The live provider streamed responses and invoked file tools. A
disposable PTY session approved edits to `one.ts` and `two.ts` and the guest
`bun test accept.test.ts` command. Evidence records show exit 0 and one passing test.
`--continue` restored the same session and extended its evidence chain. The reviewed
two-file diff was approved and applied. The independent host test and fresh VM
protected-test verification exited 0. The host canary and original test hash stayed
unchanged. The inspected guest state and host usage records did not contain the raw
provider key. Fixture artifacts are under `/private/tmp/bw-live-commandcode-nm8j4_ft`.
The process-list check found no remaining fixture VM owner. Detached-writer behavior
was not independently exercised in this live run.

The coding run used five relay requests and the resume used one. These are observations
for this small task, not a budget recommendation. The prior usage summary omitted
Anthropic cache-read and cache-write input counters. A focused regression covers the
new separate counters. The final local complete package run reported 434 passed and 0 failed, exit 0. Live tests used the previously built installed fixture,
so the new usage display is covered by regression tests rather than that installed run.
Synthetic relay tests cover oversized requests and responses, client disconnect,
timeout, interrupted streams, malformed response and upstream 5xx. Real-provider model switching and
cancellation, complete network and replay negatives, and full BW-032 qualification
remain unverified. External alpha remains blocked.

The updated local installation subsequently completed a live read-only CommandCode
task with the guest file tool and a finished model response. It reported 2 requests,
17,454 Anthropic cache-read input tokens and 194 cache-write input tokens. Its full
coding workflow was not rerun after the reporting change. One earlier live coding
attempt hit the 100-second guest execution deadline while the automation was waiting
for an edit approval. The stage was retained and the host checkout stayed unchanged.


## Milestone 5 stabilization observations

Host macOS 27.0.1 build 26A434 arm64, Bun 1.4.4 and pinned OpenCode 2.3.2.
The installed synthetic VM fixture used a disposable Git project. It tested
SIGKILL after journaling and before stage identity, preserved the unidentified
directory and host files, repeated recovery, resumed after the first reviewed batch,
and omitted the already-applied file from the next review. The fixture also passed
partial apply recovery and protected tests. Changes are applied one file at a time.
The legacy receipt-chain and host-conflict cases have focused local tests.

A live CommandCode session used `claude-sonnet-5`, then selected `gpt-6.1-sol`
through the TUI picker. The saved session recorded the model identities and GPT
recalled the earlier conversation. Changing the host default alone did not change
the resumed session model. In live cancellation controls Ctrl+C closed the observed
provider TCP connection. One Escape did not close the original connection within
eight seconds. Two Escapes closed it. A separately approved `sleep 30` shell was
interrupted with Ctrl+C. After waiting beyond 30 seconds in the running guest, the
marker was absent and saved session data recorded `Command cancelled`. The shell's
individual guest process was not independently observed. A synthetic invalid key
returned 401 through the live provider relay. Synthetic controls cover 429, 5xx,
size limits, timeout, disconnect, malformed responses and capability replay.

On this same lab host, four separate VM session resumes reached their TUI in 5.16,
4.87, 4.74 and 4.37 seconds, measured from launch. Two point-in-time VM-owner samples
were 8,480 and 8,848 KiB RSS and 0.0% CPU. These are owner-process samples, not total
VM memory, CPU peaks, or clean-host measurements. The lab installation occupied
396,464 KiB by `du -sk`. A fresh local development build with warm dependencies took
0.20 seconds and had no VM asset manifest. Its plain TUI selected local host execution.
First installation on a clean machine, first token latency, peak memory, export latency,
and warm-host versus cold-host comparisons were not measured.

The single-Escape control and a 100-second guest deadline remain usability limits.
No external alpha or public release is approved. The exact release gate still fails.

The source commit for the tested export and baseline implementation is `2eef59c`.
The final synthetic installed-VM fixture exited 0 and exercised both the journaled
and stage-created SIGKILL points, repeated recovery, session resume after an applied
batch and review of the remaining changes. The independent boundary fixture exited 0
for forced stop, VM-owner SIGKILL, reopen, launcher SIGKILL, reopen, interrupt and
timeout, while checking the detached guest writer and host controls.

At documentation commit `c126e0d`, `bun test packages` exited 0 with 448 passed
and 0 failed. Typecheck, Oxlint, formatting, lint negative controls, documentation
manifest and task-register checks exited 0. Hosted CI was not run.

## 2026-11-25: standard npm package, candidate `npm-rc1` (commit `2ba4b98`)

Host: macOS 27.0.1, Apple M1; the developer's machine, not a clean host. Nothing here ran on Windows or Linux.

| Command | Exit | Result |
| --- | --- | --- |
| `bun test packages` | 0 | 541 pass, 0 fail |
| `bun run lint` / `bun run typecheck` | 0 / 0 | clean |
| `python3 scripts/build_npm_package.py --out <dir>` run three times on the clean commit | 0 | identical SHA-256 `e0a3f48f…d458` |
| `python3 scripts/npm_install_check.py <tgz>` | 0 | 10/10 PASS |
| `python3 fixtures/release/npm_smoke.py <tgz>` (PTY) | 0 | 17/17 PASS |
| reinstall over an existing install; `--omit=optional` install | 0 / 0 | both worked |
| startup benchmark, 7 alternating runs | 0 | bashwink median 2.07 s; raw `opencode --standalone` 1.76 s |

Result files: `release/standard/0.1.0-alpha.1-npm-rc1/*.json`. Hosted CI, live provider runs, Windows and Linux: NOT_RUN.

## 2026-11-25: final alpha qualification (candidate `npm-rc2`, commit `cf76323`)

Every command ran on the developer's Mac (macOS 27 arm64, Bun 1.4.4, Node 22.23.2) unless marked hosted. Exit codes are the real ones.

| Command | Exit | Result |
| --- | --- | --- |
| `bun test packages` | 0 | 571 pass, 0 fail (+30 over npm-rc1: usage guard, test-change disclosure, Windows path checks, redaction, PATHEXT) |
| `bun run typecheck` / `bun run lint` / `bun fmt --check packages` | 0 / 0 / 0 | clean |
| mutation check of `usage-guard.ts` (4 broken limit rules) | n/a | each mutant failed the suite, original restored: 22 pass |
| `python3 scripts/build_npm_package.py --out <dir>` twice from the clean commit | 0 | identical SHA-256 `486a1da4…a5b2`, 196,505 bytes, 19 files |
| `python3 scripts/npm_install_check.py <tgz>` | 0 | 10/10 PASS |
| `python3 fixtures/release/npm_qual.py <tgz>` (installed package, scripted provider) | 0 | **71 passed, 0 failed, 1 NOT_RUN** (foreign-listener test: port held by a foreign process on this Mac) |
| `fixtures/release/npm_smoke.py <tgz>` (PTY, with `pyte`) | 0 | 17/17 PASS |
| `npm audit --json` over the tarball's resolved tree | 0 | 0 vulnerabilities, 27 dependencies (`DEPENDENCY_AUDIT.json`) |
| startup benchmark, 7 alternating runs | 0 | bashwink median 2.10 s; raw `opencode --standalone` 1.75 s (+0.35 s; npm-rc1 was +0.31 s) |
| `python3 scripts/verify_bashwink_docs.py` | 0 | Audit: PASS |
| `fixtures/release/npm_live.py` against the scripted provider with a **synthetic** key | 0 | 16/16: validates the script's logic; **not a live result**; the synthetic key is in 0 report lines |

Hosted CI (private repository, branch `release-candidate/v0.1.0-alpha.1-standard`), result files in `release/standard/0.1.0-alpha.1-npm-rc2/hosted-ci-run-45537295390/`
(run `45537295390`, commit `6cb1e87`, the last that executed): macOS 15 arm64 install 10/10 and qualification 68/68; Ubuntu x64 install 10/10 and qualification 68/68 (including the
foreign-listener test); Windows Server 2025 x64 (build 26100) install 9/10 and qualification 61/64, tester-kit script 16 PASS / 1 NOT_RUN / 0 FAIL under Windows PowerShell 5.1.
The next run (`b6d06d7`, run `45538173450`) did not execute: every job was refused with "recent account payments have failed or your spending limit needs to be increased".
**The candidate commit has no hosted CI result.**

Defects found and fixed this stretch are F-8 to F-17 in `FINAL_ALPHA_AUDIT.md`. Live provider, Windows 11 desktop, Linux desktop, macOS Intel, Windows ARM64: NOT_RUN.

## 2026-11-25: live-provider qualification of candidate `npm-rc2` (macOS arm64)

First recorded run of the installed package against a real model. Candidate tarball SHA-256 `486a1da4f571494263af99ddf4806c1367ad5273b031e1034de2b0df2a32a5b2`; source commit `cf76323` (`fixtures/release/npm_live.py` was extended afterwards, which is not package input).
Provider `https://api.commandcode.ai/provider/v1`; models `claude-sonnet-5` (Anthropic protocol) and `gpt-6.1-sol` (OpenAI protocol); limits `BASHWINK_MAX_REQUESTS=40`, `BASHWINK_MAX_TOKENS=300000`.
The key was supplied by the owner's pointer to `~/.hermes/.env`: one variable was copied to a mode-600 scratch file used only as `--key-file`, then deleted; never printed.

| Command | Exit | Result |
| --- | --- | --- |
| `python3 fixtures/release/npm_live.py <tarball> --key-file <scratch key> --model claude-sonnet-5:anthropic --switch-model gpt-6.1-sol:openai --max-requests 40 --max-tokens 300000` (first run) | 0 | 18 passed, 0 failed, 0 not run (the script did not yet record usage figures) |
| the same, after adding the usage figures and the "unpriced cost is unknown, not $0" check to the script | 0 | **19 passed, 0 failed, 0 not run**; `live-macos-arm64/live.json` and `live.log` |
| independent scan for the key's value over 920 files (repository including `.git`, the run outputs) | 0 | 0 hits |

Observed, live: coding run exit 0 in 11 s; usage `6 model requests of 40 allowed`, `668 input, 370 output`, cached 43,391 read and 3,792 written, cost `unknown` (no price declared); evidence tool calls `edit` and `shell`; both models attributed in the evidence; 5 finalized run records; cancellation left no process behind.
New finding F-26 (the token limit ignores cached tokens; not in the shipped guides). Not run live: Windows, Linux, the interactive screen, limit enforcement against a real provider, a dollar limit. The provider's invoice was not inspected, so actual spend is not stated.

## 2026-11-25: source build and install

macOS arm64. For the package commands, a disposable clone with the installer change
(`8542c48`) used Bun 1.4.4, Node.js 22.23.2, and an isolated npm prefix. The Windows CI
job now exercises the new path, with its result still pending.

| Command | Exit | Result |
| --- | ---: | --- |
| `python3 scripts/build_npm_package.py --install --out build/npm-source-regression` before the change | 2 | Parser rejected `--install`. |
| `python3 scripts/build_npm_package.py --install` | 0 | Installed frozen dependencies, audited a 19-file tarball, and installed Bashwink into the test prefix. |
| `bashwink --version` and `bashwink doctor` from that prefix | 0 / 0 | Version `0.1.0-alpha.1`. Diagnostics found both runtimes and the evidence plugin with zero failures. |
| `python3 scripts/build_npm_package.py --install --out <existing-directory>` | 2 | Refused the existing directory and preserved a sentinel file. |
| `python3 scripts/build_npm_package.py --install --out <new-directory>` with cached npm dependencies | 1 / 0 | OpenCode's postinstall failed under the tool sandbox. The rerun with local runtime execution allowed installed successfully, and the installed version and tarball checksum verified. |
| `python3 scripts/build_npm_package.py --out <new-directory>` | 0 | Produced a byte-identical tarball for the same commit and left a second test npm prefix untouched. |
| `bun test packages` | 0 | 571 passed, 0 failed. |
| `python3 scripts/test_native_release_gate.py` and `python3 scripts/test_alpha_release_gate.py` | 0 / 0 | All 9 tests passed. |

With the Bun consent flow added, a clean disposable macOS arm64 clone (`84ff9bb`) ran
`python3 scripts/build_npm_package.py --install` with no Bun on PATH. With `y` on stdin, the
installer fetched Bun 1.4.4 through npm, built Bashwink, and installed into a test prefix
(exit 0). The installed `bashwink --version` returned `0.1.0-alpha.1` (exit 0), the
temporary build tool directory was removed, and the checkout stayed clean. Decline, default
answer, and closed input stopped before installing. `python3 scripts/test_npm_bun_consent.py`
passed both tests, and `bun test packages` passed 571 tests (both exit 0). Hosted Windows and
macOS results for this version are pending.

Hosted run [45586263382](https://github.com/ALDRIN121/bashwink/actions/runs/45586263382) on
`b3520c7` later passed all three package jobs, including the Windows Bun prompt. A Windows
desktop tester then reported that npm skipped Bun's postinstall and the wrapper could not
execute `bun.exe`. Locally the old installer reproduced the failure with
`npm_config_ignore_scripts=true` (exit 1 at the wrapper's version check).

The revised installer builds with the pinned native Bun package. In a disposable clean macOS
arm64 clone (`5b6b0c2`) without Bun on PATH, the following checks ran under npm 12.2.2.
The Bashwink install printed warnings for blocked Bun and OpenCode wrapper scripts.

| Command | Exit | Result |
| --- | ---: | --- |
| `python3 scripts/build_npm_package.py --install --out <new-directory>`, answer `y` | 0 | Downloaded native Bun 1.4.4, audited the tarball, and installed Bashwink into a disposable npm prefix. |
| `bashwink --version` and `bashwink doctor` from that prefix | 0 / 0 | CLI version `0.1.0-alpha.1`; both runtimes and the evidence plugin found, with zero diagnostic failures. |
| `python3 scripts/test_npm_bun_consent.py` | 0 | Four tests cover consent, build-only mode, missing npm, and npm download failure. |

The Windows native Bun 1.4.4 npm tarball was inspected and contains `bin/bun.exe` with no
lifecycle scripts. The revised installer still needs a hosted Windows run and a retry by
the desktop tester.

### Clean-checkout local-engine source install & first-use verification (2026-11-25, `darwin-arm64`)

Executed on Apple Silicon (`Darwin 27.0.0 arm64`, `node v22.23.2`, `npm 10.9.8`, `Python 3.12.7`, `rustc 1.90.0` via `process-daemon`, `Zig 0.16.0` & `0.17.0`, no ambient `bun` or `opencode` on `PATH`, paths containing spaces):

| Check | Outcome | Details |
| --- | --- | --- |
| Clean-checkout `printf "y\n" \| python3 scripts/build_npm_package.py --install` (paths with spaces, no `bun` on `PATH`) | PASS (exit 0) | Consented & fetched temp `bun 1.4.4`, built `opencode-pty` (`2714352` bytes), FFmpeg-free `libopentui`, `libexec/opencode` (`205.9 MB`), installed `bashwink 0.1.0-alpha.1` cleanly. |
| `scripts/npm_install_check.py <tarball>` & `npm_config_ignore_scripts=true` install | PASS (exit 0) | `npm_install_check.py` 10/10 PASS; `npm_config_ignore_scripts=true` `bashwink --version` & `doctor` passed (0 failures). |
| Bare `bashwink` PTY test (Git repo + non-Git folder, empty `HOME`, zero credentials) | PASS (exit 0) | Trust prompt (`NOT a sandbox`), `[STANDARD - native, not a sandbox]`, `No provider selected` / `Connect a provider` (no `Big Pickle`), `/connect` excludes `OpenCode Console` & `OpenCode Go`, survives `TIOCSWINSZ` resize, exits `130` with boot evidence + finalized run record. |
| `python3 fixtures/release/npm_qual.py <tarball>` (scripted provider) | PASS (exit 0) | 72 passed, 0 failed, 0 not run (coding fix diff & test pass, credentials, scope/command denials, cancel, limits, spaces/non-ASCII/symlink, reinstall & uninstall). |
| Failed/tampered install (`--engine-dir` & missing Zig), repeat install, upgrade (`alpha.1` -> `alpha.2`), uninstall | PASS (exit 0) | Failures preserve prior install untouched; repeat install reuses verified local engine; upgrade & uninstall preserve `~/.config/bashwink` and `~/.local/share/bashwink`. |
| Bash fixture suites (`runtime-health`, `tool-lifecycle`, `contract`, `idempotent-resume`) | PASS (exit 0) | All passed against the locally built engine (`tool-lifecycle` 19/19, `contract` 14/14, `idempotent-resume` 10/10, `runtime-health` 100%). |

### Standalone Alpha — Milestone A Reproducer (2026-11-25, prior fork path)

Reproduced pre-rewrite onboarding defect on `packages/bw-cli/src/bin.ts` (`2817dfc`) with an empty `HOME` and `OPENAI_API_KEY=sk-dummy-1234567890abcdef12345678`:

- **Non-interactive stdout/stderr (exit 0):** printed legacy help forwarding (`"run the agent using a private local OpenCode server"`).
- **Interactive PTY against `build/local-engine/darwin-arm64/dist/cli-darwin-arm64/bin/opencode`:** after trust confirmation, rendered OpenCode's TUI (`Ask anything...`) and silently selected `Build · GPT-6.1 Terra OpenAI` from `OPENAI_API_KEY` without Bashwink setup (exited `130` on SIGTERM).

### 2026-11-26 — Phase 2 standalone verification (`v0.2.0-alpha.2`, `darwin-arm64`, Node `v22.23.2`)

Executed locally on Apple Silicon (`darwin-arm64`, `Node v22.23.2`, loopback mock provider + real `python3` PTY harness; zero live paid-provider calls; Linux, Windows, and Intel macOS unverified locally):

| Command | Exit | Observed result |
| --- | ---: | --- |
| `npm run typecheck` | 0 | Clean `tsc --noEmit` across `packages/bw-evidence` and `packages/bw-cli`. |
| `npm run lint` | 0 | `oxlint --deny-warnings packages`: 0 warnings, 0 errors (115 files). |
| `npm run test:standalone` | 0 | 39/39 unit, permission-mode, Phase 2 guard (`phase2-guards.test.ts`), and real PTY widget tests pass. |
| `bun test packages/bw-cli/test/contract.test.ts packages/bw-cli/test/contract-cli.test.ts packages/bw-cli/test/usage-guard.test.ts packages/bw-evidence` | 0 | 133/133 shared-module regression tests pass (`406 expect()` assertions). |
| `npm run test:standalone:install` | 0 | Clean tarball build (`24` compiled JS files, `0` runtime npm deps), audit, space-prefix install, upgrade preservation, corrupt-tarball resilience, and clean uninstall. |
| `npm run test:standalone:e2e` | 0 | 12/12 real PTY adversarial + lifecycle scenarios against installed binary (onboarding egress=0, provider isolation, Git red->green + `ProofPack` `verified`, declined edit + exit-9 `ClaimGuard`, `Ctrl+C` + child PID reaping, fake-success downgrade to `done_unverified`, `TestGuard` `.skip` block under `accept-edits`, poisoned `README.md`/workspace configs + non-ASCII `proj ü 用户`, `IntentLock` `ScopeFence`, `--flag=path`/`~/` escapes, canary redaction across terminal/`evidence.jsonl`/`sessions/*.json`/`runs/*.json`, and 3-failure retry stop + `evidence export`/`purge`). |
| `npm run test:standalone:independence` | 0 | Clean checkout with `vendor/`, `node_modules/`, `build/`, OpenCode, Hermes, Pi, and Bun physically absent passes install, 39/39 unit tests, and Git red->green coding. |
| `python3 scripts/generate_status_summary.py --check && python3 scripts/verify_bashwink_docs.py` | 0 | Generated status summary and docs verification pass after manifest refresh (`refresh_docs_manifest.py --write`). |

### 2026-11-28 — Standalone TUI usability audit

macOS arm64, Node `v22.23.2`. The installed executable reported `0.2.0-alpha.1`, and the source and temporary test install reported `0.2.0-alpha.2`. With test loopback access, `npm run test:standalone` exited 0 (58/58) and `npm run test:standalone:e2e` exited 0 (12/12). The restricted baseline refused localhost binds with `EPERM`. A separate real-PTY walkthrough reproduced draft displacement in both versions and verified draft loss, diagnostic cancellation, and model setup issues on current source. See the [TUI usability audit](reports/TUI_UX_AUDIT_2026-11-28.md) for steps and results. Live hosted and cross-platform gate criteria remain open.

### 2026-11-28 — Standalone TUI refresh

macOS arm64, Node `v22.23.2`, base `ed4ec28`, with the working-tree TUI changes. Networked
fixtures used loopback providers. Windows ConPTY, other release hosts, and a live hosted-provider
session remain unverified. The Phase 2 gate remains a conditional local pass.

| Command | Exit | Observation |
| --- | ---: | --- |
| `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/composer-redraw.test.ts` | 0 | 4/4. The new 40×8 test reproduced transcript displacement before the fix and passed after it. |
| `npm run test:standalone` | 0 | 59/59, including real PTY resize, mode cycling, approvals, edit preview, and session overlays. The restricted initial run could not bind a loopback socket. |
| `npm run test:standalone:e2e` | 0 | 12/12 installed-package PTY scenarios, including intermediate assistant text, measured command time and exit, request count, and verified hash-chain text. |
| `npm run test:standalone:install` | 0 | Package build and install lifecycle passed using a temporary writable npm cache. |
| `npm run test:standalone:independence` | 0 | Clean copy passed install, standalone tests, and the red-to-green coding fixture without vendored engines, Bun, or `node_modules`. |
| `bun test packages/bw-cli/test/contract.test.ts packages/bw-cli/test/contract-cli.test.ts packages/bw-cli/test/usage-guard.test.ts packages/bw-evidence` | 0 | 137/137 shared-module checks with loopback access. |
| `npm run typecheck && npm run lint && git diff --check` | 0 | Type checks, lint, and patch whitespace passed. |
| `python3 scripts/generate_status_summary.py --check && python3 scripts/verify_bashwink_docs.py` | 0 | Task register and phase documentation checks passed. |

### 2026-11-28 — Standalone TUI result cards

macOS arm64, Node `v22.23.2`, base `7aca566` with the result-card changes and loopback fixtures.

| Command | Exit | Observation |
| --- | ---: | --- |
| `npm run test:standalone` | 0 | 61/61. Covers TAP failures, timings, hidden cases, inconsistent output fallback, narrow cards, compact edit rows, and the before/after context event. |
| `npm run test:standalone:e2e` | 0 | 12/12 installed PTY scenarios. The red-to-green fixture displays real failing and passing Node TAP cards around its approved edit. |
| `npm run test:standalone:install` | 0 | Package build, install, upgrade, and uninstall passed. |
| `npm run test:standalone:independence` | 0 | Clean-copy install, standalone tests, and red-to-green fixture passed. |
| `npm run typecheck && npm run lint && python3 scripts/generate_status_summary.py --check && python3 scripts/verify_bashwink_docs.py && git diff --check` | 0 | Static, documentation, and patch checks passed. |

The Phase 2 gate remains a conditional macOS arm64 pass. Other release hosts and a live hosted
provider remain unverified for this update.

### 2026-11-28 — Standalone TUI welcome screen

macOS arm64, Node `v22.23.2`, base `7aca566` with the result-card and welcome-screen changes.

| Command | Exit | Observation |
| --- | ---: | --- |
| `npm run test:standalone` | 0 | 62/62, including configured and narrow welcome rendering. |
| `npm run test:standalone:e2e` | 0 | 12/12. Installed PTY exercised setup without outbound requests, configured startup, `/new`, and `--continue` reopening the conversation. |
| `npm run test:standalone:install` | 0 | Package and install lifecycle passed. |
| `npm run test:standalone:independence` | 0 | Clean-copy install, standalone tests, and the red-to-green fixture passed. |
| `npm run typecheck && npm run lint && python3 scripts/generate_status_summary.py --check && python3 scripts/verify_bashwink_docs.py && git diff --check` | 0 | Static, documentation, and patch checks passed. |

The Phase 2 gate remains a conditional local pass. Cross-platform and live-provider qualification
remain open.

### 2026-11-28 — Current standalone TUI usability retest

Source `32a59a3`, installed Bashwink `0.2.0-alpha.2`, macOS arm64, Node `v22.23.2`. See the [TUI usability audit](reports/TUI_UX_AUDIT_2026-11-28.md#retest-of-the-current-build) for 13 issue reproductions and the behavior that improved after the original audit.

| Check | Exit | Observation |
| --- | ---: | --- |
| `npm run test:standalone` | 0 | 62/62 passed with test loopback access. The initial restricted run exited 1 with 13 localhost bind failures. |
| `npm run test:standalone:e2e` | 0 | 12/12 installed-package real PTY scenarios with loopback access and a temporary npm cache. |
| `npm run test:standalone:install` | 0 | Package build, install, upgrade, corrupt tarball handling, and uninstall passed with a temporary npm cache. |
| `npm run test:standalone:independence` | 0 | Isolated install, tests, and red-to-green coding passed with loopback access. |
| Targeted real-PTY walkthroughs | 0, 130 | Composer, overlay, setup, and recovery checks used isolated profiles and fixture responses. Idle and task-recovery sessions exited 0. Interrupted `/test`, discovery, and setup sample-test sessions exited 130. |
| Installed `hi` with delayed provider in real PTY | 0 | At 80×24 and 40×8, the composer disappeared during the wait and accepted a new draft after the reply. Both sessions exited normally. |
| `python3 scripts/verify_bashwink_docs.py --check-manifest` | 1 | Before audit edits, strict verification found a hash mismatch in `PHASE_GATE_CHECKLIST.md`. |

The Phase 2 cross-platform and hosted-provider gate items remain open.

### 2026-11-28 — TUI usability fixes (TUI-01 .. TUI-13)

Implemented fixes for all thirteen audit issues. Source-only run on macOS arm64, Node `v22.23.2`,
bun `1.4.4`. No hosted credentials and no outbound network requests were used.

| Check | Exit | Observation |
| --- | ---: | --- |
| `npm run test:standalone` | 0 | 78/78 passed: the 62 pre-existing tests plus 16 new `tui-usability.test.ts` cases covering TUI-02..TUI-13. |
| `bun run typecheck` | 0 | `bw-evidence` and `bw-cli` both clean. |
| `bun run lint` | 0 | `oxlint --deny-warnings packages` clean. |
| `bun run format` | 1 | Only four files this change does not touch (`task-loop.ts`, `tui-test-results.ts`, `task-loop.test.ts`, `tui-session.test.ts`) still fail `bun fmt --check`; they fail on `main` as well. Every file changed here is formatted. |
| `python3 scripts/verify_bashwink_docs.py` | 0 | `Audit: PASS`. |
| `npm run test:standalone:e2e` | see below | Installed-package PTY suite re-run after the fix set; one scripted setup-cancel step needed explicit pacing because the whole wizard block is repainted. |
| `npm run test:standalone:install` | not run | Not exercised in this pass. |

Behavior changes, by audit ID:

| ID | Result | Evidence |
| --- | --- | --- |
| TUI-01 | Fixed | `/test` runs inside the composer through `runCancellableActivity`: one activity row, live `esc/ctrl+c cancel`, abort propagates to `testProviderConnection`, the session keeps running. |
| TUI-02 | Fixed | Model discovery and the setup sample test capture their own cancel key; SIGINT during setup no longer ends the session (`guardedSetup`), and cancellation returns to the step with draft settings. |
| TUI-03 | Fixed | Every dismissal action carries `{draft, cursor}`; the loop feeds them back as `initialDraft`/`initialCursor` (palette, sessions, transcript, timeline, Ctrl+L, mode cycling). A cancelled turn can return `restoreDraft` for the first-prompt/model-setup case. |
| TUI-04 | Fixed | Fields render label row + value row with horizontal scroll; the choice widget paints the typed value on its own row; the review step has a fixed `t test · y save · b back · esc cancel` bar that fits 40 columns. |
| TUI-05 | Fixed | `/model` opens `runModelPicker`, which changes only `model` and preserves endpoint, credential and headers. Full setup stays under `/setup` and `/connect`. |
| TUI-06 | Fixed | `askHybridChoice` filters rows as you type, keeps the highlight, and reports `n of m shown`. |
| TUI-07 | Fixed | Local presets with `defaultCredentialKind === "none"` start on the no-key option, so Enter accepts it. |
| TUI-08 | Fixed | Models are labelled `detected` / `suggested`; discovery reports `Found N live model(s) … (N GET /models request sent)` and the review lists how many discovery requests were sent. |
| TUI-09 | Fixed | `applyConnectionTestResult` persists `connectionStatus`, `lastVerifiedAt` and a new validated `lastTest` record; `/status` reports `Connection`, `Chat` and `Tools` separately. |
| TUI-10 | Fixed | Backspace/Delete/arrow keys move by grapheme (`Intl.Segmenter` with a fallback); `再😊` + Backspace leaves `再`. |
| TUI-11 | Fixed | The composer keeps the full match list and scrolls a window over it, reporting `n/m` so every suggestion stays reachable. |
| TUI-12 | Fixed | The activity row reserves the cancel shortcut before truncating the label, so `esc cancel` survives at 40 and 50 columns. |
| TUI-13 | Fixed | A submitted prompt runs in place: the prompt box stays bottom-pinned, the activity row shows stage/elapsed/cancel, output is written above the block, input is ignored until the turn ends, and editing resumes with the footer refreshed. |

Not verified in this pass: live hosted providers, Windows/other terminals, and a PTY scenario for
cancelling model discovery inside the wizard (covered headlessly, not through a real terminal).

## 2026-12-01 GitHub Actions CI runtime

In [baseline run 46636768089](https://github.com/ALDRIN121/bashwink/actions/runs/46636768089),
the lint and macOS CLI dependency installs took one and three seconds respectively. The macOS
CLI job started five minutes after lint. The change keeps the test matrix for code changes,
skips its jobs for isolated root README edits, and caches Bun downloads for upstream compatibility.

| Check | Exit | Observation |
| --- | ---: | --- |
| `actionlint .github/workflows/verify.yml .github/workflows/upstream-compat.yml` | 0 | Both workflows passed static validation with Actionlint 1.7.12. |
| Local workflow routing harness | 0 | All 12 cases passed, including mixed changes, force pushes, failed comparisons, and manual dispatch. Docs and secret scan stayed independent of the routing job. |
| GitHub Compare API against the README-only change in PR #110 | 0 | With `per_page=1`, the response reported one modified file, `README.md`, and an ahead comparison. |
| `bun run test:evidence` and `bun run --cwd packages/bw-evidence typecheck` | 0 each | All 89 evidence tests passed, including the recorder suite, and the evidence package typechecked. |
| `python3 scripts/verify_bashwink_docs.py`, `python3 scripts/test_native_release_gate.py`, and `python3 scripts/test_alpha_release_gate.py` | 0 each | Docs audit passed. All nine release-gate tests passed. |

Hosted run duration and upstream cache hit rates are pending a GitHub Actions run of this revision.

CI logging follow-up on the same branch. Actionlint exited 0 on both workflows. Local
checks of the actual summary scripts exited 0 for eight scenarios covering lint and
format failures, skipped checks after setup failure, README routing, cache hits and
misses, and the informational ConPTY failure. The checkout script resolved a tag,
a remote branch, and a commit SHA against a local Git fixture. The 12 routing scenarios
still passed. `bun run lint:gate` passed all six controls and `bun run format` confirmed
that all 140 files were formatted. GitHub rendering remains unverified.

## 2026-12-06 — Phase 3 memory foundation

Working tree based on `675df01`; macOS arm64, Node v22.23.2, Bun 1.4.4. BW-021 is **in progress**. The isolated store persists candidate type, value, source and status in a private SQLite database; it does not connect to the CLI or prompt. Linked Git worktrees share the common-directory identity, while clones differ. Device/inode identity can be reused after deletion and change when copied, so it is not yet a durable trust boundary. Approval, expiry, supersession, conflict decisions, versioned migration fixtures, privacy audit and end-to-end integration remain open.

| Command | Exit | Result |
| --- | ---: | --- |
| `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/memory-foundation.test.ts` before implementation | 1 | Expected missing module |
| Same focused command after implementation | 0 | 3/3 passed: clone/worktree/rename scope, candidate conflicts and isolation, private permissions, reopening, newer schema refusal |
| `npm run test:standalone` in restricted sandbox | 1 | 80 passed, 13 failed; local listeners denied with `EPERM` |
| `npm run test:standalone` with loopback access | 0 | 93/93 passed |
| `npm test` with loopback access | 130 | Interrupted while traversing vendored tests; observed failures in `a failed git status in a non-git workspace is reported as exploratory` under Bun and two vendor preload environment checks. The run was incomplete. |
| `npm run typecheck` | 0 | Both packages passed |
| `npm run lint` | 0 | Passed |
| `npm run build:standalone` with default cache | 1 | npm cache write denied (`EPERM`) |
| `npm_config_cache=/private/tmp/bashwink-phase3-npm-cache npm run build:standalone` | 0 | 26 sources built; local archive SHA-256 `7ba2a95b5440654ca9dd7579a649d7161507875aa698552f46096d12a122716b` |

The Phase 3 gate remains open. Phase 2 macOS arm64 was conditionally passed previously; other platforms and the live-provider checks remain open.


## 2026-12-07 — Memory review and baseline scan hardening

Working tree based on `675df01`, macOS arm64, Node v22.23.2. BW-021 remains **in progress**. The isolated SQLite store now migrates v1 to v3 and supports reviewer-attributed approval, rejection and transactional supersession; conflicts require explicit resolution. These are internal APIs, the reviewer string is not authentication, review metadata is not an immutable audit log, and no prompt retrieval is connected. Inode-based scope is not a durable trust boundary. Expiry, deletion/privacy, durable identity and integration remain open.

Protected-file baseline scans now mark read and traversal failures partial. An incomplete post-edit rescan retains the previous inventory and prevents a verified proof. A pre-aborted command returns cancelled before attempting a spawn. These changes do not provide an isolated verifier.

| Command | Exit | Observed result |
| --- | ---: | --- |
| `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/memory-foundation.test.ts packages/bw-cli/test/standalone/command-cancellation.test.ts packages/bw-cli/test/standalone/baseline-io-errors.test.ts` | 0 | 12 tests passed before the final post-edit scan regression was added |
| `npm run test:standalone` with loopback access, during implementation | 1 | 102 passed; the new post-edit scan regression failed during its red step |
| `npm run test:standalone` with loopback access, after implementation | 0 | 103/103 passed |
| `npm run typecheck` and `npm run lint` | 0 each | Passed after edits settled |
| `npm_config_cache=/private/tmp/bashwink-phase3-npm-cache npm run build:standalone` | 0 | Local package SHA-256 `2254f90190321627907c67a8318d24d9df648fd11933c96eedd6649296bb1c40` |

The Phase 3 gate remains open: no independent checker, protected checker baseline, baseline/candidate comparison, approved memory retrieval or ImpactMap is established by these tests.


## 2026-12-07 — bounded live-provider review (partial)

On macOS arm64 a hosted-provider review in a disposable Git fixture produced four requests (5,942 input and 952 output tokens, estimated $0.002925) within configured 5-request, 16,000-total-token, 3,000-output-token, 90-second and estimated $0.05 limits. The dollar cap is an estimate, not a provider-side billing cap. The model listed and read files and requested a command; the harness declined it. No command ran, the fixture remained unchanged, and the run recorded `done_unverified`. The live run and proof verification commands each exited 0 (15 chain entries; proof checks=0). A credential scan of the saved run, session and evidence found no credential bytes.

The PTY harness exited 1 on a cleanup `PermissionError` after waiting for the child; it failed before saving a sanitized transcript. The child was no longer present. Consequently this run does not qualify terminal rendering, approval-purpose text or an end-to-end coding/test flow. Artifacts: `/private/tmp/bw-live-qual-9z_htc0y` (temporary, not retained as release evidence).


## 2026-12-07 — bounded live-provider coding flow

`python3 /private/tmp/bashwink-live-code-qual.py` exited 0 in a disposable Git workspace on macOS arm64. Run `bw-2026-12-06T21-00-43-286Z-2bc9c5` used five provider requests, 7,977 input and 629 output tokens over 20.6 seconds; estimated cost was $0.003148. Limits were eight requests, 24,000 total tokens, 5,000 output tokens, 90 seconds and an estimated $0.05 cap. The cap estimates cost using configured peak rates; it is not a provider-side billing cap.

The model changed only the fixture's `sum.js` from subtraction to addition. Its approved `node --test sum.test.js` command exited 0, as did an independent repeat (1/1). Proof reported `verified` with one passing check; `evidence verify` and `proof verify` each exited 0, with 18 evidence entries. The sanitized PTY transcript showed command approval purpose and test-result rendering. No credential bytes appeared in the captured PTY or persisted files. The trusted fixture's default mode automatically allowed edits, so edit approval-purpose text was not observed. A further command prompt was declined and was not recorded as executed. Temporary artifacts and transcript are under `/private/tmp/bw-live-qual-9c7q4zjb`; they are not permanent release artifacts.

This is one bounded live case, not full live-provider or cross-platform qualification and not a Phase 3 gate pass.


### Later BW-021 increment on 2026-12-07

The SQLite schema migrates to v4 and adds explicit scoped expiry and review-event records. Expiry must be invoked; no retrieval is integrated. Triggers reject ordinary event updates/deletes, but the database owner can change schema or forge inserts, so these events are not tamper-proof. Historical pre-v4 events are not invented. Inherited Git environment overrides are cleared during scope resolution; device/inode remains insufficient as a durable trust boundary. Focused memory tests passed 12/12 (exit 0).

Final `npm run test:standalone` with loopback access exited 0 (108/108); `npm run typecheck`, `npm run lint`, and `git diff --check` each exited 0. `npm_config_cache=/private/tmp/bashwink-phase3-npm-cache npm run build:standalone` exited 0; archive SHA-256 `2617e7183f387abd9d4e567893f0446d8621cefc02c02568a1d03ff28d4f1ddf`. BW-021 and the Phase 3 gate remain open.

The live coding flow above executed working-tree source based on `675df016911801b119fc5d7b9239a5b1ed8a545d`, not an installed package; it did not establish every incremental-findings or blocker scenario.

## 2026-12-11 — bounded live manual approvals and Windows harness follow-up

On macOS 27.0.1 (26A434), arm64, Node 22.23.2, two disposable Git fixtures used the CommandCode `deepseek/deepseek-v4.1-flash` provider through working-tree source based on `675df016911801b119fc5d7b9239a5b1ed8a545d`. These were not installed-package runs and do not qualify candidate `5e77ec8`, whose Git object was unavailable locally. The tracked standalone-source diff SHA-256 was `54ef0a7f7a6a36f29ad54279495802c6132dc244238271ddd61e33fa0a2f09a3`; the untracked `memory-store.ts` SHA-256 was `1abe1494573b48e64f022c9b10ce67f801dd70d425c2584ad447f13acfab9e06`.

| Command | Exit | Observed result |
| --- | ---: | --- |
| `python3 /private/tmp/bashwink-live-manual-qual.py` in the network-restricted sandbox | 0 | Harness completed, but the provider request failed with `fetch failed` after three attempts; no edit or command ran. Harness exit alone is not a live pass. |
| Same command with network access | 0 | Manual edit and command approval purposes rendered; an edit was declined, an approved test failed on the unchanged fixture, and proof remained inconclusive. Evidence and proof verification exited 0. Estimated cost $0.003422. Artifacts: `/private/tmp/bw-live-qual-tq2xwyoz`. |
| `python3 /private/tmp/bashwink-live-manual-approved.py` with network access | 0 | Manual edit approval and purpose rendered; an approved fixture edit changed subtraction to addition, and the approved `node --test sum.test.js` and an independent repeat passed (1/1). Proof was verified; evidence verification, proof verification and evidence export exited 0, with 18 evidence entries. Five requests, 7,835 input and 608 output tokens; estimated cost $0.003080. Artifacts: `/private/tmp/bw-live-qual-4x2tlnlv`. |

The approved run used limits of eight requests, 24,000 total tokens, 5,000 output tokens, 90 seconds and estimated $0.05; the estimate is not a provider-side billing cap. The exact configured credential bytes were absent from six captured profile/data files, the sanitized PTY transcript and exported JSON; this is not a general secret scan. Model switching, live cancellation, resume, hard-limit exhaustion, provider fault cases and cross-platform behavior were not run in these two sessions. Temporary artifacts are not retained release evidence. Results from different builds must not be combined into an integrated candidate pass.

The single-file Windows ConPTY harness changes from PR #131 were applied locally to `scripts/standalone/test-windows-terminal.ps1`, preserving this checkout's package version. `git apply --check`, `git apply`, focused static checks and `git diff --check` exited 0. Balaji's prior native Windows pass was on PR head `d138349`, not this working tree. This local change has not been run under native Windows; Windows Terminal, cmd parent, and current-tree ConPTY qualification remain open. A possible split UTF-8 pipe-read issue was demonstrated using a Node analogue, but the separate proposed decoder change has not been tested under .NET or applied.

After the local harness and documentation updates, `python3 scripts/verify_bashwink_docs.py`, `python3 scripts/generate_status_summary.py --check`, and `git diff --check` exited 0. `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/phase2-guards.test.ts` exited 0 (7/7); this macOS test does not execute the Windows harness.

Two further checks used the same standalone-source fingerprint. `python3 /private/tmp/bashwink-resume-qual.py` exited 0 with a copied profile and the same disposable workspace: the CLI reopened the prior session and task, retained 12 messages and one turn, and `/exit`, evidence verification and proof verification exited 0 (18 evidence entries). No provider request was made; the configured credential bytes were absent from the sanitized transcript. Temporary artifacts: `/private/tmp/bw-resume-qual-t57t0f82`.

`python3 /private/tmp/bashwink-live-incremental-qual.py` with network access exited 0 (child exit 0, 44.25 seconds). The live model read the implementation, emitted an interim finding visible in the PTY, read the test file, and gave a final report. It made no fixture changes and ran no commands; the result was `done_unverified`, with zero proof checks. Evidence verification exited 0 (13 entries), proof verification exited 0, and configured credential bytes were absent from six captured profile/data and transcript files. The run used four requests, 5,862 input and 1,545 output tokens, estimated $0.003613, with five-request, 16,000-total-token, 3,000-output-token, 90-second and estimated $0.05 limits. Artifacts: `/private/tmp/bw-live-qual-n9awbn_l` (temporary, not release evidence).

`python3 /private/tmp/bashwink-live-cancel-qual.py` with network access exited 0 (PTY child exit 0). During a visible live response preview, Ctrl+C yielded `cancelled` in the UI and persisted outcome and claim; `/exit`, evidence verification (one entry), and proof verification (zero checks) exited 0. One request was sent, no edit or command ran, and the fixture stayed unchanged. The provider supplied no usage before cancellation, so recorded zero usage does not establish zero billing. Limits were one request, 5,000 total tokens, 1,200 output tokens, 60 seconds and estimated $0.05. The configured credential was absent from six captured data/transcript files. This verifies visible and persisted cancellation, not server-side socket closure. Artifacts: `/private/tmp/bw-live-qual-p2t17ii2`.

`python3 /private/tmp/bashwink-model-picker-qual.py` exited 0 using a copied profile. It selected another suggested model while preserving the provider, endpoint and credential reference, and marked the selection unverified; it made no inference request and the user profile was untouched. A live second-model call remains NOT_RUN: account access and model-specific pricing were not established. Artifacts: `/private/tmp/bw-model-qual-j5mchpg4`.
## 2026-12-13 — BW-021 storage link hardening

Working tree based on `675df01`, macOS arm64, Node v22.23.2; BW-021 remains **In progress**. Before the fix, the two new symlink tests failed (exit 1), and the hard-link test failed separately (exit 1). The constructor followed the database link and changed its target's mode before SQLite reported an invalid database. The updated constructor rejects the tested final-directory symlink, database symlink and hard link before migration. Fixtures check that the unrelated target's content and mode are preserved.

| Command | Actual result |
| --- | --- |
| `node --disable-warning=ExperimentalWarning --experimental-strip-types --test packages/bw-cli/test/standalone/memory-foundation.test.ts` | exit 0; 15/15 passed |
| `npm run test:standalone` | sandboxed: exit 1, 98/111 passed; loopback bind denied with `EPERM` |
| `npm run test:standalone` with local loopback access | exit 0; 111/111 passed; output `/private/tmp/bashwink-phase3-standalone.log` |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `python3 scripts/verify_bashwink_docs.py` | exit 0; audit PASS |
| `npm test` | interrupted, exit 130; included vendor tests and reported loopback server failures under the sandbox; no complete suite result |

The checks trust the private directory against concurrent replacement by the same user and do not establish safety of symlinked ancestors or Windows ACLs. Repository identity can still be reused or change on copies; no memory retrieval or user review is integrated. The Phase 3 gate remains open, including stale-source handling, independent verification, baseline comparison and ImpactMap.

## 2026-12-13 — BW-092 / BW-093 / BW-094 completion (local, darwin-arm64)

Working tree on `675df01` with uncommitted Phase 3 changes; macOS arm64, Node v22.23.2, bun 1.4.4. No commit created. BW-092, BW-093 and BW-094 are marked **Done** in the register on the evidence below; BW-030 remains **In progress** (its evidence expectation demands clean-machine CI logs, checksums and a commit SHA, which a local working tree cannot supply). The Phase 3 gate is evaluated at the end of this entry and remains **open** — criteria beyond BW-092/093/094 (memory freshness, independent verifier isolation, baseline comparison, ImpactMap) are untouched.

What landed:

- **BW-092 (manual review + adversarial proof).** `ManualReviewRecord` in `types.ts`; `buildProofPack` accepts a review only when bound to runId, contract id/revision and the final tree digest (later review supersedes; command passes are never downgraded; a fail verdict produces `failed`). `verifyProofPack` re-derives manual outcomes and checks the `manual_review` evidence anchor. New CLI `bashwink proof review <runId> --criterion <id> --verdict pass|fail --by <reviewer> [--note …]` records the entry, attaches, refreshes the evidence count from the live chain, re-seals v2 and re-verifies; it upgrades the claim only when nothing else is unmet and the verdict is pass. Legacy v1 `verified` receipts still fail independent verification deliberately — migration is re-sealing by re-running, never a silent upgrade. `/contract new`'s default criterion now binds `node --test` instead of an unbound statement that could never verify.
- **BW-093 (planner completion).** Provider-backed tool-free `draftPlan()` (validated against required criteria; cyclic/invalid drafts throw and persist nothing), `/plan draft|show|approve|reject|resume`, a dispatch-time plan gate (stale snapshot/contract refuses the run before any tool), and a PlanScopeFence denying out-of-plan edits. A plan approval never substitutes for the contract gate. Snapshot covers named paths only.
- **BW-094 (Guardian policy).** New `action-policy.ts`: runtime-authoritative `assessAction` (hard checks first — untrusted workspace, ScopeFence, plan scope, cumulative file budget, exhausted hard budget → block; TestGuard findings and hard-blocked-from-auto command patterns → forced ask with integrity warning, preserving the established prompt-don't-refuse semantics), risk × five-mode decision matrix, fingerprint-bound one-time approval tokens (revalidated after the prompt; invalidated wherever workspace state mutates). Wired into `authorizeAction`: Guardian fires only on a policy `review` decision and can never grant beyond policy or approve high risk; saved rules never auto-approve high risk. `policy_decision` events carry risk/level/fingerprint to observers.

| Command | Actual result |
| --- | --- |
| T092-01 probe (documented command) | exit 0 — `done_unverified`, comma `passed`, newline `not_run` |
| `node … --test packages/bw-cli/test/standalone/*.test.ts` | exit 0; **145/145 passed** |
| `bun test ./packages/bw-cli ./packages/bw-evidence` | exit 0; **742/742 passed** (after fixing two `process.execPath` fixtures to invoke `node` explicitly — under bun, execPath is bun and `--test` exits 1) |
| `bun run typecheck` | exit 0 |
| `bun run lint` | exit 0 |
| `bun run format` | exit 0 (6 pre-existing unformatted Phase 3 files formatted) |
| `python3 scripts/verify_bashwink_docs.py` | exit 0; Audit: PASS |
| `python3 scripts/generate_status_summary.py --check` | exit 0 |
| `git diff --check` | exit 0 |

New test files: `manual-review.test.ts` (bound/wrong-run/wrong-revision/wrong-tree/fail reviews, tampered reviewer/hash/outcome, stale-after-edit, filtered invocation, substituted foreign run, dropped-criterion revisions), `planner-dispatch.test.ts` (read-only drafting, cyclic draft rejection, stale-plan gate, out-of-plan fence, plan≠contract-gate), `action-policy.test.ts` (T094-01 policy matrix, T094-02 hard blocks, T094-03 Guardian-cannot-escalate with dispatch counts, T094-04 one-time fingerprint tokens + change-during-approval, T094-05 five modes × actions at the task loop).

End-to-end CLI check (scratch harness, real `runTask` + `runStandalone` dispatch): a run with an unbound manual criterion starts `done_unverified`; `proof review --verdict pass` records, re-seals v2 and upgrades to `verified` with attribution; `--verdict fail` on a second run leaves the claim `done_unverified` with the criterion `failed`. The evidence chain remains unkeyed (detects edited exports, not an owner rewriting the whole log) and the workspace digest still refuses symlinks/oversize/incomplete scans, which can leave ordinary projects `done_unverified` — fail-safe by design.

**Phase 3 gate evaluation (2026-12-13):** BW-092 criterion — met locally (missing/unrelated/filtered/stale/substituted proof cannot verify; BW-095's generated-test binding remains open). BW-093 criterion — met locally (zero effects while planning; scope/check changes invalidate approvals; stale approvals cannot launch work). BW-094 criterion — met locally at the policy + dispatch layer (five-mode matrix enforced before dispatch with backend call counts; hard denials have no override; Guardian cannot exceed policy); BW-096's accessible severity/purpose presentation remains open. Memory freshness, verifier isolation, baseline-versus-candidate comparison and ImpactMap criteria are **not met** — the gate stays open. Cross-platform and live-provider qualification remain open for the whole phase.

## 2026-12-14 — Phase 3 audit corrective pass + recheck (local, darwin-arm64)

Branch `phase3-audit-fixes-2026-12-14` from `14edb78`. Two independent audits
(`audit/phase3-2026-12-14`, `audit/phase3-recheck-2026-12-14`) reproduced, then
the fixes below closed each finding with a permanent regression test.

- **BW-092 false verification.** Affirmative-evidence rule for recognized test
  runners in producer AND offline verifier (`test-results.ts`, sealed observed
  counts): skipped-only/TODO-only/filtered-to-zero suites fail the check.
  Recheck fixes: dot-reporter/unparsed output records `observedUnparsed` and
  fails; Jest segment counts read independently (was reading the skipped group
  as passes); TAP ok-line/skipped+todo counting corrected; manual review
  requires an intact original seal for all receipts and a live-digest scope
  (`current` may upgrade, `historical` never can).
- **BW-093 plan enforcement.** Stored approved revision is the scope source
  (caller copies must match exactly); plan request cap binds as strictest
  limit; failed resume latches with zero provider calls, successful approve
  clears the latch (PTY-verified); rejections persist and invalidate;
  revise keeps id/revision lineage; summary shows budget/exclusions/risks/steps.
- **BW-094 Guardian integrity.** Live-byte fingerprint revalidation refuses
  dispatch after changes during approval; unknown commands classify high;
  BLOCKED (block/blocked, never prompts) separated from human-only HIGH
  (ask/red); saved rules no longer skip manual prompts (documented migration).
- **BW-095 reproducible verification.** Cause-aware comparator through the
  authorized backend (`prepareRunCommand` + `runWithBackend`) with scrubbed
  env, timeouts, cancellation; byte identity before dispatch; setup errors and
  differing causes classify inconclusive; `fixed` requires an identified
  assertion cause; criterion→comparison mapping in `planCriterionComparisons`.
- **BW-062/063 independent verification.** Structured verdict (pass requires
  verifiable chain + non-empty evidence + baseline artifact); checker executes
  BW-095 comparisons itself under a separate budget; `proof independent` CLI.
- **BW-064 governor.** High-risk changed files require independent evidence +
  explicit user confirmation before any `verified` claim (auth fixture test).
- **BW-065 ReviewPack.** Every claim links to evidence/output/manual review or
  is explicitly unverified; proof/verifier disagreements surface as risks.
- **BW-096 notices.** Plain-text LOW/MEDIUM/HIGH/BLOCKED cards at 40/80/120
  columns for prompted, automatic, and blocked actions.
- **Memory (BW-025/068/069/070/071/029).** Contradicted records excluded from
  recall with a supersession audit trail; branch-aware recall; source-hash
  freshness on the active JSON path; verified-failure promotion gate;
  total deletion (store + queue); scrubbed explicit `memory export`
  (canary-tested); ImpactMap with stated uncertainty.
- **BW-026/027 skills.** Proposal engine (≥2 origin runs, immutable proposals,
  explicit evidence-bearing acceptance) and untrusted-by-default trust with
  untrusted-boundary rendering.

Register reconciliation: `verify_bashwink_docs.py` now rejects Done tasks with
unfinished dependencies. BW-028 (10-case second-session benchmark fixture) and
BW-077 (skill evaluation gate harness) remain **Not started**; the installed
Phase 3 CSV PTY flow and hosted clean-machine qualification remain open, so
the Phase 3 gate stays **open** on those items. Historical entries above are
preserved; superseded claims are labelled by their own revision sections.

## 2026-12-14 — Recheck of 29e084d: trust persistence, coverage accounting, governor-through-review (local, darwin-arm64)

Independent installed-package review (`audit/phase3-29e084d`) reproduced false
passes the unit suites had missed. Fixes, each with a permanent regression:

- **Verification no longer grants workspace trust.** `verification-plan.ts`
  previously called `grantWorkspaceTrust` for both trees (this also polluted
  the reviewer's real trust file during suite runs +44 entries, since removed
  by the auditor; verified unchanged here by digest before/after every run).
  Dispatch now requires prior trust or an explicit authority object naming
  both trees; the trust file is never written; missing authority executes
  nothing. The `proof independent` CLI refuses draft contracts before any
  execution and supplies operator authority only for approved contracts.
- **Complete criterion accounting.** Verdict `pass` now requires every
  required criterion to have an executed comparison; empty comparison sets,
  budget exhaustion, and unmapped required criteria unverify. `preexisting`
  is a diagnosis, not acceptance — a still-failing required test keeps the
  verdict unverified.
- **Case-identity fixed.** `fixed` requires the same named TAP cases that
  failed on base to pass on candidate; a skipped target case with an
  unrelated green case is inconclusive.
- **Governor uniformity (BW-064).** One rule at build, manual review,
  reseal, and offline verification: manifests stamp governor evidence +
  changed files; manual review never synthesizes independent evidence or
  confirmation and cannot erase governor blockers; `verifyProofPack`
  re-derives the tier and fails bypassing verified claims.
- **Memory export scope (BW-029).** Default export is current-project only;
  other projects require explicit `--all`; all exported fields scrubbed.
  Acceptance stamps real source-file hashes; supersession/conflict audit
  events persist to `memory-audit.jsonl`.
- **Production wiring.** `proof review-pack` (ReviewPack + latest independent
  verdict + ImpactMap impacted tests); task loop queues verified-failure
  candidates from sealed failing checks (BW-071 reachable end-to-end).
- **BW-028** second-session benchmark (10 scenarios, precision vs naive
  baseline, stale recalls prevented) and **BW-077** skill promotion gate
  (gold/adversarial evaluation, quarantine retains prior) implemented.
- **Register honesty.** BW-026/027/062/063/064/065/071/095 returned to
  In progress where the named remainder (test generation, production
  skill-generation/loading, evaluation harness wiring) is unfinished;
  BW-028 Done; BW-077 In progress. The dependency-consistency audit passes.
- **Test-profile isolation.** All suite runs in this pass used disposable
  `BASHWINK_HOME`/`HOME`; the real profile trust file digest was verified
  unchanged after every run.

## 2026-12-14 — Recheck of c0551da: memory isolation, case identity, bound reports (local, darwin-arm64)

Third independent audit (`audit/phase3-c0551da`, 12 correlated expectations, 1 pass at start).
All reproduced findings fixed with permanent regressions and positive controls:

- **Cross-project memory isolation (BW-023/029/071).** Candidates are stamped with project
  identity + workspace at creation; unstamped legacy candidates are quarantined (hidden from
  list, refused by edit/reject/accept, never deleted). List/show/delete/trust refuse foreign
  records; acceptance binds scope to the candidate's origin project and hashes its own sources;
  batch review skips foreign candidates by name in the review core; recall stays scope-matched.
  Export scrubs provenance hash KEYS as well as values. New `memory show` prints one owned
  record with provenance.
- **Verification correctness (BW-062/063/095).** Case identities are file-subtest + TAP number +
  title (duplicate titles cannot recover a skipped target). The planner pins EVERY test file in
  a criterion command; any pinned-file byte drift invalidates the comparison. Preflight
  (approved contract, frozen baseline digests matching the base tree, verifiable non-empty
  evidence) runs BEFORE any spawn; the backend authorize callback is restricted to
  authorized/trusted trees instead of unconditional. Genuine red-to-green control retained.
- **Bound ReviewPack (BW-065).** Verifier reports stamp workspace + contract id/revision +
  evidence digest; `proof review-pack` attaches only a matching report (never latest-by-date),
  otherwise prints explicit "Independent verification: unknown". ImpactMap renders only for the
  reviewed run's own workspace, else labelled unavailable.
- **BW-022/025 production paths.** The memory context provider implements `recordCompletion`:
  successful-work extraction enqueues project-stamped candidates from completed runs. Expiry
  (`expiresAt`) is enforced on the active JSON recall path.
- **BW-028 benchmark** reopens the persisted store (JSON round-trip) before second-session
  recall; prevented-count semantics corrected (naive-served ∩ guarded-excluded).
- **BW-096** cards render actor/impact/boundary/recovery at prompted, automatic, and blocked
  sites; real-PTY evidence: the accept-edits multi-turn scenario now waits for the automatic
  card's Actor/Recovery fields before the approval line.
- **Register reassessment.** BW-022/023/025/028/029/096 remain Done on fresh evidence above;
  BW-026/027/062/063/064/065/071/077/095 remain In progress (test generation, skill
  generation/loading production paths, evaluation harness wiring unfinished). NEXT_STEPS,
  PHASE3_PROGRESS (dated note prepended, history preserved), and PHASE_GATE_CHECKLIST reconciled.
- **Isolation.** Every suite run used disposable `BASHWINK_HOME`/`HOME`; the real profile trust
  file digest `44530c09a6983680` verified unchanged throughout.

## 2026-12-14 — executor–reviewer rounds 0–1 (R3-001…R3-009), HEAD `fb87fa3`

- **Round 0** (`CHANGES_REQUIRED`, gate OPEN, nothing closed) produced R3-001…R3-009;
  **round 1** confirmed progress but kept all nine open with tightened bars.
- **R3-002**: unified snapshot — native `WorkspaceBaseline` or `{files, protected,
  treeDigest}`; EVERY declared file validated against base; treeDigest drift blocks
  dispatch; protected set = declared ∪ derived test-dependency closure (bounded,
  uncertainty blocks) − approved-scope changed files (the implementation). Tracked:
  native red→green passes.
- **R3-003**: executed-case count stable base vs every candidate repeat; every repeat
  must recover base failing identities. Displaced-duplicate + genuine controls green.
- **R3-004**: runs seal an evidence range (entries + prefix digest) at save; preflight
  binds run/workspace/contract/tree/evidence BEFORE dispatch; unbound verification can
  NEVER pass; reports stamp the binding; ReviewPack attaches exact-run reports only.
- **R3-005**: one canonical `resolveProjectIdentity` (git remote) for producers and
  consumers; candidate dedup scoped by projectKey; `ReviewContext.projectKey` now
  REQUIRED and the ownership check unconditional for every action, reject included.
- **R3-006**: `expiresAt` survives `parseMemoryStore` (malformed → epoch), normalized to
  canonical UTC, compared numerically; batch acceptance stamps per-candidate provenance.
- **R3-007**: BW-022 completed-run extraction enqueues one evidence-bearing command
  candidate (failed runs extract nothing, store untouched until review); BW-028
  benchmark persists the store per case and recalls through a fresh provider with
  independent per-case queries (10/10 precision-ok).
- **R3-001 (partial, honest)**: before/after tree-digest revalidation + protected
  artifact re-hash; gate checkbox REOPENED — the local backend has no OS sandbox, so
  detection ≠ prevention and T062-01 enforcement is still unproven.
- **Installed evidence (fresh build `45028bc6…`, HEAD `fb87fa3`)**: `additional.py`
  8/11 — FAILs are fixture-shape disputes, each with successor coverage: control
  (unbound fixture cannot pass under round-1 R3-004; tracked bound control green),
  identical-suggestions/batch-provenance (fixture expects pre-R3-005/R3-007 counts;
  log shows correct independent queuing + per-note provenance). `recheck.py` exits 2 on
  its control precondition (same unbound-control assumption); all safety lines pass
  individually. Originals preserved unmodified per R3-009.
- **Suites (isolated profiles)**: audit-recheck3 9/9, reverify-gaps, independent-
  verification, verifier-baseline, memory-review/cli/scope/benchmark/export-scope green;
  real trust digest `44530c09a6983680` unchanged. Full standalone/bun/install/e2e gate
  rerun pending before the final review.

## 2026-12-14 — round-2 implementation + full gate (HEAD `581147d`)

Round 2 returned `CHANGES_REQUIRED` but **accepted all three fixture disputes**; its
nine IDs carry tightened acceptance requirements. Implemented this round:

- **R3-001 capability contract**: `localVerifierCapability()` declares
  `protectedWritePrevention: false`; acceptance-capable verification now fails closed
  with an explicit unverified reason and zero dispatch (T062-01 still unproven; the
  gate checkbox stays open). Diagnostic mode is explicit, never implicit.
- **R3-002 role separation**: declared protected inputs are NEVER subtracted from
  protection (allowedPaths is permission to edit, not a role statement); only
  closure-derived files that are approved-and-changed are treated as implementation.
  Freeze refuses missing declared inputs; traversal size/depth caps and computed
  require/import specifiers are reported as uncertainty (never silent truncation).
- **R3-004 attribution**: `evidencePrefixAttribution` requires run-own entries AND a
  sealed `proof_binding` anchor inside the prefix; final tree digest is mandatory.
- **R3-003**: BW-095 requirement-to-case check plan (`check-plan.ts`) with plan
  binding + tests; generation path remains open.
- **R3-005/006/007**: ownership at core mutations, revision identities through
  acceptance/trust/expiry, completion proposals bound to recorded command evidence.
- **Register corrections (R3-008 first item)**: NEXT_STEPS current-state block added;
  stale sequencing claims marked as history.
- **Full gate on this HEAD (isolated profiles)**: standalone **320/320** (0 skipped),
  bun package suite **917 pass / 0 fail** across 100 files (2009 expect), typecheck +
  lint clean; real trust digest `44530c09a6983680` unchanged before/after.
- **Still open**: installed successor suite (R3-009), BW-095 generated-test path +
  installed Phase 3 CSV PTY flow (R3-003/R3-008), remaining BW-026/027/064/065/071/
  077 acceptance evidence, install/independence/e2e rerun on the final HEAD, and the
  final independent review.

## 2026-12-14 — round-3 fixes: freeze CLI, sealed-run binding, plan integrity (HEAD `004cd1b`+)

Round 3 kept all nine IDs open but accepted the R3-001 interim safeguard and named
concrete defects. Implemented:

- **R3-002 installed freeze bug**: `proof freeze <dir>` resolved the ACTION WORD as
  the directory (`<cwd>/freeze`). Positional `<dir>` parsing fixed; tracked installed
  CLI test asserts reported dir, frozen hashes == base tree, protected list and
  missing-declared-file refusal.
- **R3-004 seal validation**: bound-run selection now validates the sealed proof with
  `verifyProofPack` plus contract revision, final tree digest and prefix-at-count
  evidence range (appends past the sealed prefix stay valid). A marker field by name
  is no longer attribution. Two valid matches are refused as ambiguous unless
  `--run <id>` names one; the successor suite exercises both via the installed binary.
- **R3-003 plan integrity**: `validateCheckPlanIntegrity` rejects undeclared
  criteria, substituted commands with unchanged pins, malformed specs, unsafe pins,
  bad digests, duplicate criteria, empty missing-reasons and incomplete accounting
  BEFORE dispatch; wired into verifier preflight with tracked negative controls.
- **Successor suite 11/11** (marker-only proof refused, ambiguity refused, explicit
  `--run` path, plus the previous eight).
- **Gate**: standalone **322/322** (0 skipped); typecheck + lint clean; real profile
  trust digest `44530c09a6983680` unchanged.

Still open: BW-095 generated-test production path and installed CSV PTY (R3-003/R3-008),
R3-001 genuine enforcement (T062-01), remaining ticket evidence, install/independence/e2e
on the final revision, and the final review.

## 2026-12-14 — R3-009 installed successor suite (HEAD `8d35e59`, build `0b11adb5…`)

`scripts/standalone/audit-successor-v2.mjs` (`npm run test:standalone:successor`)
is the versioned successor to the preserved auditor fixtures. It builds genuine
recorded runs (sealed evidence range with a `proof_binding` anchor + sealed final
tree digest, written through `saveRunRecord`), then exercises the INSTALLED binary:

- **8 of 8 successor checks met**: installed acceptance fails closed on the
  unprotected local backend with the explicit T062-01 reason (R3-001); a bound
  implementation-only fix verifies `pass`/`fixed` on an explicit capable backend
  (library level — the shape a restricted backend must provide); a changed
  declared-protected helper never passes; base drift after freeze is refused
  before comparison; unbound verification never passes; identical suggestions are
  queued independently per project (R3-005); per-note sources stay specific (R3-
  006); expiry survives JSON persistence.
- **Preserved originals on this build**: `additional.py` 8 of 11 (the three shape
  disputes already documented with successor coverage), `recheck.py` legacy exit 2
  (control precondition: unbound fixture cannot pass under R3-004) — safety lines
  pass individually. Originals remain unmodified (R3-009).
- Real profile trust digest `44530c09a6983680` unchanged.

## 2026-12-14 — Phase 3 CSV PTY flow, 13/13 installed e2e

`scripts/standalone/test-e2e.mjs` scenario 13 (installed binary, real PTY, mock
provider) drives the Phase 3 CSV fixture: a quoted field whose content contains a
generated newline, plus comma-field and plain-field positive controls in ONE test
file whose bytes are byte-identical before and after the run; an unrelated
`legacy.test.cjs` failure exists in the repo and is verified to remain failing and
untouched; the run records `Changed csv.js`, the test command exit 0, `Status
completed`, and `evidence verify` passes. Without an approved contract the run
claims NO acceptance binding (fail-closed), asserted explicitly; the contract-bound
fresh-final-tree seal is proven by the installed successor suite (bound run +
`verifyProofPack` + ambiguity/`--run` controls).

`npm run test:standalone:e2e` → **13/13** scenarios PASS.

## 2026-12-14 — review round 4: CHANGES_REQUIRED, hard blocker T062-01

Round 4 accepted the round-3/4 fixes as real improvements (freeze positional parsing,
plan validation, sealed-run selection, installed CSV PTY coverage) but closed none of
the nine findings and recorded a **hard blocker**: T062-01 protected-write prevention
cannot pass on the current non-enforcing local backend, and the Phase 3 plan requires
the gate to stay open while verifier separation is unenforced. Worker isolation is
Phase 4; restricted verification is Phase 3. The repo's own BW-031/BW-032 record marks
`/usr/bin/sandbox-exec` deprecated and shell-capable Seatbelt cleanup unqualified, with
no release evidence — so a Seatbelt-based enforcing backend is unproven, not a quick win.

State at this point: branch `phase3-audit-fixes-2026-12-14`, HEAD `41b58e4`, clean tree,
gate OPEN, zero closed findings. Full gate green on this HEAD (standalone 322/322,
bun 917/917, e2e 13/13, install, independence, typecheck/lint/format/docs).
No merge to main was performed: the gate condition the merge depended on is unmet.

## 2026-12-14 — Balaji platform follow-up and PR review

Read-only review on macOS arm64, branch `phase3-audit-fixes-2026-12-14`, HEAD
`11dfbdf6e239340d4782754d32ebe34ec2e8df0e`. No native Windows or new live-provider
run was performed. Balaji's [email](https://mail.google.com/mail/u/?authuser=aldrinjoseph7890%40gmail.com#all/1a2731acb469c679)
and [#136](https://github.com/ALDRIN121/bashwink/issues/136#issuecomment-7688252946)
report that original candidate `5e77ec8aee444d8b53f38a9df5e0a3b94d1dd886` passed all
four checks on WSL2 with Node 22.13.0 and 22.23.5. On native Windows the original
E2E failed; overlaying only the #131 harness passed E2E in both real terminals.
Independence on Node 22.23.5 failed intermittently and two fresh reruns passed.
These are reported observations; the attached logs were not independently inspected.
The original Windows gate remains open. At that point the original bundle was not
present locally; `git cat-file -t 5e77ec8aee444d8b53f38a9df5e0a3b94d1dd886` exited 128.

PR [#131](https://github.com/ALDRIN121/bashwink/pull/131) head `d138349`'s
`scripts/standalone/test-windows-terminal.ps1` matches the current file byte for byte;
its SHA-256 is `db6e757b50e41885ba85e2b752275364d70442f65b71cdc5710af6a822660c8f`.
The PR commit is not an ancestor. Review found each read independently decodes UTF-8,
so a multibyte prompt split across reads can cause a false timeout. The Node analogue
below exited 0 on Node 22.23.2 and showed replacement characters in per-chunk decoding
and the expected glyph with a streaming decoder. It is not a .NET or Windows test.
The harness also sets
`STARTF_USESTDHANDLES` with zero handles and `bInheritHandles=false`, which does not
match the [documented STARTUPINFO handle requirements](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/ns-processthreadsapi-startupinfow); Balaji's pass does not resolve
broader portability. The standard E2E wrapper builds and passes the tarball explicitly;
direct script invocation can reuse an existing tarball.

```sh
node -e 'const b=Buffer.from("❯ "); const chunks=[b.subarray(0,1),b.subarray(1)]; const broken=chunks.map(x=>x.toString("utf8")).join(""); const {StringDecoder}=require("node:string_decoder"); const d=new StringDecoder("utf8"); const preserved=chunks.map(x=>d.write(x)).join("")+d.end(); console.log(JSON.stringify({bytes:[...b], broken, preserved, brokenMatches:broken==="❯ ", preservedMatches:preserved==="❯ "})); if(broken==="❯ "||preserved!=="❯ ")process.exit(1)'
```

PR [#138](https://github.com/ALDRIN121/bashwink/pull/138) head `f15a55be` has a
proof-driver false-success path: it can exit 0 on a completed task without the
requested file edit. Require the expected transition and verified evidence, and test
denial and missing tool calls before relying on exit status as proof. Its
[hosted run](https://github.com/ALDRIN121/bashwink/actions/runs/49196733076)
passed standalone macOS and Windows checks, but the informational Windows full-CLI
job failed. The reported live approved edit was on the same patch before commit,
not an independently verified live run of the committed head.

PR [#139](https://github.com/ALDRIN121/bashwink/pull/139) head `3c7abbd` addresses
the fake-engine and vm-stages failures. Review found no definite introduced defect.
Its later [hosted run](https://github.com/ALDRIN121/bashwink/actions/runs/49217502137)
reported 607 passed, 102 skipped and zero failed in the informational Windows CLI
suite; macOS CLI reported 708 passed. One hosted run does not resolve Balaji's
intermittent native failures. These PR workflow results do not qualify the Phase 2
candidate, and informational checks do not establish a release gate.

## 2026-12-14 — recovered Phase 2 bundle and experimental ConPTY candidate

Balaji returned the original bundle as Base64 text. Decoding it produced SHA-256
`205ebad012ff79729c0eab2922c81add0daf02b023bac2446cf5e694abfca8e5`;
`git bundle verify` exited 0 and identified HEAD `5e77ec8aee444d8b53f38a9df5e0a3b94d1dd886`
and prerequisite `675257e8419f00193ad7bb36d8e43662e3c3bbe3`.
Experimental candidate `1ea4e70c0105f5001d3dc2e7e4a0f0f51e8d73aa` adds only the
exact #131 harness file to that original commit. Its incremental bundle SHA-256 is
`a84c4da77c28de3c21288e7aa5a465aaa92565d013c288bc835d2048fea5cd7b`.
A separate clean clone verified the bundle, commit, prerequisite, one-file diff and
harness hash, all exit 0.

On macOS arm64 with Node 22.23.2, `npm run test:standalone` (142/142),
`npm run test:standalone:install`, `npm run test:standalone:e2e` (12/12), and
`npm run test:standalone:independence` each exited 0. The tests using a mock server
required approved local loopback access; install used an isolated npm cache. Initial
sandboxed standalone exited 1 (127 pass, 15 loopback `EPERM` failures), and install
exited 1 because the default npm cache was inaccessible. Logs are in
`/private/tmp/bashwink-phase2-candidate.8pYc49FJ/`. Native Windows was not run. An
initial attempt to email the private bundle to Balaji was rejected by automatic
approval review. After explicit owner authorization, the bundle and retest request
were sent in [this email](https://mail.google.com/mail/u/?authuser=aldrinjoseph7890%40gmail.com#all/1a2734cc083a92b9).
The candidate is not a qualified release.

Balaji reported that delaying one `git status` beyond the 300 ms snapshot timeout
reproduces the intermittent assertion, without proving this was the cause of his
earlier run. On base `675257e`, an independent macOS reproduction using a test-only
Git wrapper produced an incomplete empty before snapshot, a complete after snapshot,
and a false changed-file report for unchanged `a.txt`; the focused declined-edit test
exited 1. The normal-Git control exited 0. Partial observation remains marked
unobservable and proof is inconclusive, but changed-file and scope reporting can be
misleading. This timing path and the original intermittent failures remain open.

## 2026-12-14 — candidate 1ea4e70 external test report

In [email](https://mail.google.com/mail/u/?authuser=aldrinjoseph7890%40gmail.com#all/1a2736421b774644),
Balaji reports verifying the bundle checksum, `git bundle verify`, and the exact
candidate commit in a disposable clone without local patches. Native Windows 11 x64
standalone, install, ConPTY E2E and independence each exited 0 on Node 22.13.0 and
22.23.5; standalone reported 135 passed and seven Python PTY skips per version.
WSL2 reports all four checks passed on both Node versions, including 142 standalone
tests and 12/12 E2E scenarios per version. The intermittent independence failure did
not recur; the split-UTF-8 edge case was not specifically exercised. Attached raw
logs were not independently inspected, and the report does not establish a fix for
the intermittent failure or broader cross-platform qualification.

The owner requested recording these results on #136, closing that completed testing
request and tracking the snapshot issue separately. GitHub's connected integration
returned HTTP 403 `Resource not accessible by integration` for issue creation and
comment creation. Neither was written, and #136 remains open. Balaji was informed
of the results, remaining PR findings and access limitation by email.

## 2026-12-14 — T062-01 exercised through an installed package

Built `npm run build:standalone`: sha256 `c560f51033de8fb58829a0df69ff21248fea952d0253907ec5b19173e148c522`,
50 TS sources, 0 runtime dependencies, Node 22.13.0. Installed into a disposable prefix
(`npm install -g` with `--ignore-scripts`); the binary reports `bashwink 0.2.0-alpha.3`.

### Enforcing red-to-green

```
bashwink proof verify-confined --base /tmp/t62-base --candidate /tmp/t62-cand --test calc.test.js
```

| Field | Value |
| --- | --- |
| revision | `28cffb8ede9efdb43379b807f6a0729a7cdf1e91` |
| executable | `/tmp/t62-installed.nfwxQ4/bin/bashwink` |
| os | darwin arm64 27.0.0 |
| classification | `fixed` |
| accepted | `true` |
| enforced / reason | `True` / `enforced` |
| policy digest | `b0b1c4cbaa187e58e9127bdbb1b10b4178f8079e40c6275d5abab9eb7699abd6` |
| protected paths | `/private/tmp/t62-base/calc.test.js`, `/private/tmp/t62-cand/calc.test.js` |
| base / candidate exit | `1` / `0` |

| Check | Result | Detail |
| --- | --- | --- |
| `direct-write-denied` | ok | write refused by policy, fixture unchanged |
| `child-write-denied` | ok | descendant write refused, fixture unchanged |
| `reads-permitted` | ok | protected file readable |
| `scratch-write-permitted` | ok | unprotected write allowed |
| `negative-control-detects-mismatch` | ok | a mismatched policy is correctly reported as inert |

Base fails an identified assertion on case `#1 - adds two numbers`; the candidate passes the same
case with byte-identical test files in both trees, so this is a real red-to-green under the policy.

### Refusal with zero dispatch

```
bashwink proof verify-confined ... --protect /tmp/does-not-exist.test.js
```

classification `inconclusive`, accepted `false`,
base/candidate exit `None`/`None`, no `enforcement` field, process exit 1. Reasons:
`verifier confinement refused: protected targets are not resolvable`; `protected target does not resolve: /tmp/does-not-exist.test.js`.

### Two defects this exercise found

- The first probe treated a non-zero exit as denial. A launcher that ignores `-f` exits 2, so the
  probe reported protection while nothing was protected. The scripts now self-report `DENIED`/`WROTE`
  and always exit 0; a broken launcher is inconclusive instead of reassuring.
- A profile naming `/tmp` rather than `/private/tmp` is silently inert: exit 0, file written, no
  error. Enforcement is never inferred from a profile file; the negative control catches this.

## 2026-12-15 — Phase 4 completion: BW-026/027/038/062/063/071/072/077/095/097/098/099/100/101/102 (local, darwin-arm64, HEAD `b3ecc5a`)

- **BW-097 durable run ledger** (`9d36089`): per-actor hash-chained evidence + coordinator-owned transactional index; reserve-before-dispatch, idempotent settle, uncertain holds, run-bound session identity against chain substitution. Scheduler + `team budget` wired. 6+3 tests incl. cross-process race; reservation guard mutation-proven.
- **Skill chain** (`81eda6f`, `0b7d64d`): `SkillCandidateStore` (no-overwrite proposals, evidence-bearing acceptance, BW-077 evaluation gate, digest-bound fail-closed load, revoke/delete rollback) + `ToolTrustStore` (BW-072 enforced at load; injection indicators block). `skills propose --apply` retains only review-passing programs.
- **BW-095/062/063/071**: verified complete in production (`verification-plan.ts` cause-aware comparator, independent checker CLI verdicts, sealed-failing-check → verified-failure candidate queueing); suites green (27/27 slice, part of the 470).
- **BW-098** (`03e7e59`): `ProgramBroker` (grant + per-call Guardian + ledger; nested execution/session-spawn forbidden); T098-01 200-response corpus analyzer → exactly 3 inconsistencies, corpus untouched.
- **BW-099** (`490e4b8`): delegation planner + isolated briefs + `team delegate` production caller.
- **BW-100** (`eb134f0`): event-driven `onPost` wakeups; scheduler aborts waiting child on mention; persisted board.
- **BW-101** (`c83d000`): console `onControl` listeners; pause holds launches, cancel aborts in-flight immediately; `/agents` + `/board` TUI.
- **BW-038** (`b3ecc5a`): five-scenario fixture suite + integration merge proof; no remotes, nothing pushes.
- **Full gate at `b3ecc5a`**: standalone **470/470** (0 skipped, Node 22.13.0, isolated profiles, real trust digest unchanged), bun package **1065 pass / 2 skip / 0 fail**, e2e **13/13**, typecheck + lint + format clean, docs audits PASS.
- **Installed-binary proof at this HEAD** (`install:local`, disposable `BASHWINK_HOME`): `team delegate` briefs, `team budget` reserve/settle/show, `skills` propose→accept→evaluate→promote→load, `team run` (2 children succeeded in worktrees), `team console` pause/show — all exit 0 through the real binary.
- Phase 3 gate remains OPEN (unchanged; not a Phase 4 claim). Batched read-only Codex review is the next step.

## 2026-12-15 — Phase 4 round-1 remediation gate

Branch `phase4/bw031-native-backend`, head `608741c` (plus register commit).
Full standalone suite (99 tracked test files):

| Command | Exit | Observed result |
| --- | ---: | --- |
| `node --experimental-strip-types --test packages/bw-cli/test/standalone/*.test.ts` | 1 | 551/552 passed (1 timing-sensitive BW-032 descendant control; isolated r4-native descendant controls pass) |
| `bunx tsc --noEmit -p packages/bw-cli/tsconfig.json` | 0 | clean |
| `bunx oxlint --deny-warnings <touched files>` per batch | 0 | clean |

New/updated acceptance slices this round: r4-board-cross-process (5/5),
r4-pinned-artifacts (5/5), r4-grants-limits (5/5), r4-integrate (6/6),
r4-live-control (4/4), run-ledger barrier with readiness acks (3/3),
r4-native post-baseline sentinel (6/6), broker slices (11/11 + 9/9).

Phase 4 gate remains OPEN pending Codex round-2 re-review; this register
entry is evidence of local remediation, not gate passage.

### Installed-binary proof (2026-12-15, source `e49c10c`)

`bun run install:local` rebuilt the global binary; `STANDALONE_MANIFEST.json`
records `sourceGitCommit e49c10c57688f484071e0ef55d733d0cf5cff7f1`. Against a
disposable `BASHWINK_HOME`/repo through the installed `bashwink`:

- `team board`: unauthenticated post refused (`authentication failed`);
  tokens minted; two authenticated posts (`#1 coordinator`, `#2 kid-1`)
  persisted with gapless seqs and reload correctly. Note: `--members` on
  the token-minting call registers tokens, but the persisted member set is
  fixed by the first authenticated post — a UX roughness, not a bypass.
- `skills`: propose → load refused (not promoted) → accept → evaluate →
  promote → load refused (never approved) → `skills approve` → load
  succeeds with rendered content. An adversarial task with
  `outcome: failure` quarantines (never counts as blocked).
- `sandbox suite`: exit 0, `enforced: true` on darwin/seatbelt.

Full standalone gate recaptured at `e49c10c`: **551/552** (sole failure:
BW-032 descendant-retirement control, timing-sensitive under full-suite
load; isolated r4-native descendant controls pass). Phase 4 gate remains
OPEN pending Codex round-2 re-review.

## 2026-12-15 — Phase 4 round-2 remediation gate

Full standalone suite at `e86493c`: **552/552 passed** (first fully green
run; the BW-032 descendant-retirement control now passes deterministically
via exact-pid + start-time-verified retirement). Docs audit PASS after
status-vocabulary repair and manifest regeneration. Installed-binary
proof + freeze for round 3 follow at this HEAD.

### Installed-binary proof (2026-12-15, source `aac36f1`)

Rebuilt via `bun run install:local`; manifest `sourceGitCommit`
`aac36f120aa49387512174287eed1da494776957` == HEAD, and the built `lib/`
contains `recordExecuteCodeQualification`. Through the installed
`bashwink` with a disposable `BASHWINK_HOME`/repo:

- `team board`: unauthenticated post refused; two authenticated posts
  persisted/reloaded gaplessly.
- `skills evaluate`: fabricated `run:` evidence pointers refused
  ("does not resolve to a recorded run"); pointers resolving to
  recorded runs evaluate successfully.
- `team board --run ../escape`: refused (`invalid run id`).
- `sandbox suite`: exit 0, `enforced: true`.

## 2026-12-15 — Phase 4 round-3 remediation gate

Full standalone suite at `c49c8a3`: **552/552 passed** (one load-flake
failure of the R4-007 cancellation control on the first full run;
isolated control passed and the complete rerun was fully green).
Docs audits (plain + `--check-manifest`) PASS after manifest
regeneration with `--write` and status-summary regeneration; register
and all status surfaces agree (P4: 0 Done / 19 In progress).
`tsc --noEmit` clean across bw-cli and bw-evidence.

### Installed-binary proof (2026-12-15, source `7031566`)

Rebuilt via `bun run install:local`; manifest `sourceGitCommit`
`7031566d0d8085ddf92ce35258d06070792ffc95` == HEAD. Through the
installed `bashwink`: board tokens provisioned on first touch
(unauthenticated post refused before any post exists); two
authenticated posts persisted/reloaded gaplessly with a mention;
`skills evaluate` refuses empty-results evidence pointers and
evaluates pointers resolving to completed outcomes; malformed run id
refused; `sandbox suite` enforced:true.

## 2026-12-15 — Phase 4 round-4 remediation gate

Full standalone suite at `4c55966`: **552/552 passed** (99 tracked test
files). `tsc --noEmit` clean across bw-cli and bw-evidence; oxlint
deny-warnings clean on each touched file; docs audits (plain and
`--check-manifest`) PASS after manifest regeneration; the register and
both status surfaces agree (P4: 0 Done / 19 In progress).

Round-4 remediation highlights: one shared ownership-safe lock
primitive (bw-evidence `file-lock.ts`) backing ledger, board and
evidence recorder; complete persisted-ledger schema validation with
immutable limits and expected-actor comparison; dispatched-pending
release refused; exact canonical actor evidence ownership; pre-claim
preparation hook (grant/config/source/backend) so zero-launch failures
release holds and book no steps; lifecycle-keyed step charges;
grant-bounded broker responses with action-digest-bound reservations
and real nested executable/argv authorization; live full policy context
per nested request; probe cancellation, policy-dir cleanup and
listener deregistration; freeze-or-refuse integration with frozen-tree
path verification and ledger verification; resume-preserving results;
handoff repo/base bindings; NUL-delimited changed-path collection;
robust `ps` lstart parsing; raw-byte guest framing with frame
validation and exact sequence from 1; succeeded-only evidence and
retention corroboration.

## 2026-12-15 — Phase 4 round-5 remediation gate

Full standalone suite at `17acc6c`: **552/552 passed**. `tsc --noEmit` clean;
oxlint deny-warnings clean on touched files; docs audits PASS in both modes
after manifest regeneration; register and status surfaces agree (P4: 0 Done /
19 In progress). Installed artifact rebuilt at HEAD.

Round-5 findings addressed: delegate empty-team and executor-shape preflight
(kind/command/args before preview), team-run executor requires string args;
integration requires a verifiable ledger (absence refuses); broker requires a
real `RunLedger` instance and refuses a zero ledger token balance before
dispatch; reservation + claim digest binds the full dispatch identity (tools
canonical, credentials, network, dependsOn, brief); planning uses transitive
dependency closure and every overlapping-writer edge; skill evidence
resolution verifies actor chains through `ledger.verifyActors`; debug ledger
validates scope before any observation mutation and scopes root-cause to the
run+workspace; guest pump discards an oversized frame through its delimiter;
probe refusal/throw clears the qualification cache and probe filenames are
unique per probe; operator-aborted executor rejection classifies as cancelled;
`corroborateProgramRun` validates the program id identifier and path
containment. Step ceilings are not statically summed at plan time: the
scheduler keys the shared cap on measured settled steps plus in-flight
ceilings, and a static sum of worst-case ceilings rejected plans the
scheduler admits (two sequential 50-step writers under a 100-step parent).

## 2026-12-16 — Phase 3 corrective package (T00–T07 partial, T12/T15 partial)

Local working tree (uncommitted) at base 5b7195f. Section-8 review checks 9/9 pass on
Node 22.13.0 and Node 24.19.0 (baseline 4/9 and 3/9). Full standalone suite: 609/609
pass on Node 22.13.0; bun run typecheck exit 0; docs audits PASS after manifest refresh.

Landed: T00 baseline capture; T01 unified observed-test parser (TAP plus Node spec
summary, case identities, coherent-summary validation, generated checks pin
--test-reporter=tap); T02 claim-scope evaluator (test-pass claims cannot be
substantiated by version/environment text); T03 context compaction keeps the active
user request without synthetic user messages; T04 usage accounting clamps charged
totals and treats an empty tool_calls finish as failure; T05 provider probe returns
untested when the deadline is too short and requires a meaningful follow-up; T06
destination-change consent (Enter = fresh session default, explicit transfer only,
cancel keeps the previous destination and session); T07 new trusted workspaces
default to manual with legacy implicit accept-edits entries migrated; T12 stale
memory eligibility applied before the ranking limit; T15 standalone CI matrix covers
Node 24 on Ubuntu and macOS.

Open: remaining T07 items (shared decision function, single-use approval binding,
sandbox-vs-host approval separation); T08–T11, T13, T14, T16; T17–T24 backlog.
BW task-register CSV not yet reconciled for these changes.

## 2026-12-17 — second corrective continuation (R03–R12), candidate db16e54

Home repo `~/Developer/bashwink`, hosted CI green on the code candidate.
Artifact rebuilt from clean commit `db16e54`: `bashwink-0.2.0-alpha.4.tgz`
sha256 `eb9a3e04d84bb3eabd90327f72cf651a30ee2e0dccdfcfc8d738c178dcb67632`
(71 TS sources, 0 runtime dependencies, Node 22.13.0).

- **Landed this continuation**: journaled memory transaction
  (`memory-transaction.ts`: accept/delete/prune + failure retirement commit
  store+queue+audit atomically with crash replay and torn-audit rewind);
  `usage-ledger.ts` reserve/settle/uncertain/reconcile wired through task
  dispatch; incremental streaming preview; `composeTaskResult` extraction;
  `crossPolicyFinding` refusal in verifier preflight; `aggregateReviewRows`
  (tree-bound rows, stale rejection, preserved dissent); provider capability
  profile + matrix; `bootstrapPairedDeltaCI`.
- **Lock portable fix** (`db16e54`): Windows `open(O_CREAT|O_EXCL)`
  delete-race returns EPERM/EACCES/EBUSY instead of EEXIST; `file-lock.ts`
  and `session.withFileLock` treat those as contention (retry under the same
  deadline) while POSIX still throws. New `file-lock-contention.test.ts`;
  fixes hosted Windows node-24 R4-014.
- **BW-064 acceptance seam test** (`verification-governor.test.ts`): a fresh
  bound passing check over `src/auth/session.ts` yields unverified from
  `buildProofPack` without independent evidence, unverified without explicit
  confirmation, verified only with both; forged sealed governor evidence is
  rejected by `verifyProofPack`.
- **Notices verification** (`test:standalone:notices`,
  `scripts/standalone/verify-notices.mjs`): standalone package has 0 npm
  runtime deps; all 4 notice/license files referenced by
  THIRD_PARTY_NOTICES.txt and all 4 bundled semantic assets exist non-empty.
  sha256: notices `23d7847159f01d42dae34e125965acecb85e9d76ae96c048fceced9b8d321fd6`,
  licenses/opencode.LICENSE `625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b`,
  semantic/APACHE-2.0.txt `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`,
  ONNXRUNTIME-LICENSE `2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c`,
  ONNXRUNTIME-THIRD-PARTY `143764b952fdb1a7c69ce653bfba74a7744d6a8a573bfb73e235fba356c83de3`.
  PASS against the staged build and against an installed prefix. Scope: the
  standalone package only; the legacy npm/OpenCode bundle notices are not part
  of this standalone alpha.
- **Skill rollback drill** (`test:standalone:rollback`): PASS against staged
  and installed builds — last-good promoted+loadable; successor revoked by
  adversarial re-evaluation; `rollbackTarget` restores the last-good record;
  stale-fixture promotion refused with candidate untouched.
- **Local gates**: standalone 708/708 Node 22.13.0 (and 705/705 Node 24.19.0
  before the lock/notices tests were added); evidence 89/89; orig-9 9/9 and
  follow-up 20/20 on 22.13.0/22.23.2/24.19.0; typecheck/lint/format clean.
  Installed artifact: follow-up 20/20, successor 13/13, rollback PASS,
  notices PASS.
- **Hosted run `49922063088` (head `db16e54`)**: **completed / success** — 23
  gate jobs success (secret scan, lint, docs integrity, change scope, license
  scope, scope statement, ubuntu/windows/macos standalone x3 each, cli ubuntu
  + macos, evidence ubuntu + macos, runtime health ubuntu + macos, fixtures
  ubuntu + macos); only `full CLI suite on Windows (informational, not a gate)`
  failed (known #140/#135, non-gate).
- **Still open**: Phase 3 gate (reviewer acceptance; BW rows stay In progress
  and this entry does not flip them); cross-host qualification #140; fresh
  external security review; legacy npm bundle notices; full historical
  data-format matrix; R05 controller extraction remainder, R06 per-endpoint
  capability measurement, R11 real held-out corpus. Release recommendation
  remains BLOCKED for general release.

### 2026-12-17 continuation — R11 manifest scoring + R06 wire snapshots

- **R11 two-model corpus (offline, mock manifest only).** `evaluate.mjs`
  `validateRuns(tasks, runs, manifest)` / `scoreRuns(tasks, runs, manifest)`
  now take a declared manifest `{models, trials, agents}` (default
  `DEFAULT_MANIFEST` = frozen mock pilot, one model). A manifest declaring one
  model keeps the historical `agents`/`paired` shape; a multi-model manifest
  is scored in per-model strata `models[model].{agents,paired}` with NO pooled
  all-model rate. `evaluation-scorer-r11.test.ts` covers: two-model corpus
  strata (model-a bashwink 1, baseline 0; model-b both 0; paired deltas 1/0),
  pooled `agents` absent, unknown model rejected under the default manifest,
  declared model with a missing paired trial named, unknown cost
  `"unavailable"` vs zero cost `0`, plus the earlier extra/missing/duplicate/
  zero-denominator/failure-inclusive tests. `node scripts/standalone/evaluate.mjs
  --mock` still passes (180 runs, 30 fixed tasks). No live runs, no capability
  ranking published.
- **R06 wire-body snapshots.** `provider-r06.test.ts` now also asserts:
  anthropic-messages keeps `max_tokens` and never sends `max_completion_tokens`
  (even for an o-series name); empty tool list sends no `tools` key (text-only
  request); local compatible endpoint (`http://127.0.0.1:11434/v1`) uses the
  same model-specific field; unknown model names default to `max_tokens`
  (`openai/gpt-5` → `max_completion_tokens`); missing usage stays `undefined`
  while `{prompt_tokens:0,completion_tokens:0,total_tokens:0}` yields zero
  counts; a stream request to an unknown endpoint carries NO `stream_options`
  (stream usage is not requested from endpoints whose support is unknown).
- **Gates at this working tree**: standalone **715/715** (Node 22.13.0),
  evidence **89/89**, typecheck/lint/format clean, `evaluate.mjs --mock` exit 0.

### 2026-12-17 continuation 3 — candidate e87f975 rebuilt and re-verified

- Clean tree `e87f975`; `build/standalone/bashwink-0.2.0-alpha.4.tgz` sha256
  `5d95f3d185ee25ac20855834051fe97dd1483e691222f11ea11a57a473a7b168`
  (71 TS sources, 0 runtime deps).
- `test:standalone:install` PASS (space-containing prefix, upgrade preserved
  profile, corrupt tarball safe, uninstall clean); `test:standalone:notices`
  PASS on staged build; `test:standalone:rollback` PASS (staged build);
  `test:standalone:successor` 13/13 on staged binary (measured positive
  enforcement on this host); fresh temp-prefix install follow-up checks 20/20
  and source follow-up 20/20; `test:standalone:e2e` 13/13 PASS; evidence
  89/89; orig-9 9/9; standalone 715/715 on Node 22.13.0 and 715/715 on Node
  24.19.0; independence PASS.
- Tooling fix: `test:standalone:successor` now passes the staged binary path
  (previously `resolve('')` pointed at the repo directory and the failure
  path crashed on `(null+null).trim`; output extraction made null-safe).
- Hosted CI: run `49928859311` (head `e87f975`) completed/success — 23 gate
  jobs green, `legacy npm package` skipped, informational Windows full-CLI job
  red as known (#140/#135). Two standalone jobs failed first pass and passed
  on rerun (Windows node 22: `R4-002` concurrent ledger lock exceeded 10 s;
  macOS 22.13: independence-step unit re-run). Run `49926585716` (`76a1049`)
  also completed/success.
- T24 refreshed to candidate `e87f975` / hash `5d95f3d1…`; release still
  BLOCKED for general release (cross-host #140, external security review,
  full historical data-format matrix, seven BW rows).

- **Historical data-format matrix** (`historical-data-formats.test.ts` 6/6): — config v1/unversioned/future; memory JSON v0 → v1 migration
  (scope adopted, trust unverified, not re-migrated), v1 round-trip, future
  and version-less refused; session v1 loads, record version 2 + corrupt JSON
  ignored; ProofPack v1 verified claim refused (legacy reason) and version 3
  unsupported; contract active index + run-ledger index only version 1;
  skill-candidate store only version 1. SQLite memory `user_version` 1 and 3
  migrations remain covered in `memory-foundation.test.ts`. T24 row → PASS
  (local); fixtures are synthetic historical shapes, not replay of released
  installs.
- HEAD `45aa5c1` (historical-format matrix + docs): standalone **721/721** on
  Node 22.13.0 and 24.19.0; hosted run `50058515278` completed/success
  (23 gate jobs; informational Windows full-CLI red). Candidate artifact
  remains the clean `e87f975` build, sha256 `5d95f3d1…`.
- R05/T17 context-builder extraction (behavior-preserving): new
  `task-context.ts` exports `initialTaskMessages`, `contextTokenCap` and
  `fitContextToCap`; `task-loop.ts` uses them for the initial message array
  and the per-turn system refresh/compaction/over-cap visible stop. Direct
  tests `task-context.test.ts` 6/6. After the change: standalone 727/727 on
  Node 22.13.0; E2E 13/13; source follow-up 20/20. Remainder of T17: tool
  dispatcher and terminal commands extraction.

### 2026-12-17 continuation 4 — R05 context-builder extraction, candidate 97ca728

- `task-context.ts` extracted from `task-loop.ts` (`initialTaskMessages`,
  `contextTokenCap`, `fitContextToCap`); direct tests `task-context.test.ts`
  6/6.
- Clean rebuild at `97ca728`: `bashwink-0.2.0-alpha.4.tgz` sha256
  `c1c8ff9e52e59dceb9716a5f549e75bfa510ddc6eea015917dc0ddfdcf733232`
  (72 TS sources, 0 runtime deps). Verified: install PASS, notices PASS,
  rollback PASS, successor 13/13, fresh-prefix installed follow-up 20/20,
  independence PASS, E2E 13/13 on the rebuilt staged package, standalone
  727/727 on Node 22.13.0 and 24.19.0, evidence 89/89, orig-9 9/9,
  typecheck/lint/format clean.
- Hosted run `50063606554` (head `97ca728`): completed/success — 23 gate
  jobs green; informational Windows full-CLI job red (non-gate, #140/#135).
- Draft release notes and contributor reproduction added for the candidate:
  `docs/bashwink/releases/v0.2.0-alpha.4/RELEASE_NOTES_DRAFT.md` (marked
  DRAFT, not released; R00–R12 changelog + limitations) and
  `CONTRIBUTOR_REPRODUCTION.md` (reproduction commands for the T24 rows).
- Independence script diagnostics: `runNpmIn` now raises the child output cap
  (64 MiB; the default 1 MiB would surface as status=null/ENOBUFS with no
  failing test named) and a non-zero unit run reports `not ok` lines, TAP
  counters, status/signal and a bounded stdout/stderr tail instead of the
  display-truncated full TAP. Local `test:standalone:independence` still PASS.

## 2027-01-02 — alpha.4 candidate rebuilt at fed1911

Host: macOS `darwin-arm64`. Built from a clean checkout of `fed1911` with Node 22.13.0 and npm 10.9.2:
`bashwink-0.2.0-alpha.4.tgz`, 74 TS sources, 0 runtime deps, sha256
`61e0a4902b2ded5b4f630b2fa17f639f2ec193241cff64b85ca2a0bc261598a6`. The install and end-to-end scripts
rebuilt the archive and got the same hash.

| Command | Node | Exit | Result |
| --- | --- | ---: | --- |
| `npm run typecheck`, `lint`, `format` | 22.13.0 | 0 | clean |
| `verify_bashwink_docs.py --check-manifest`, `generate_status_summary.py --check` | 22.13.0 | 0 | pass |
| `npm run test:evidence` | 22.13.0 | 0 | 94 pass |
| `npm run test:standalone` | 22.13.0, 22.23.2, 24.19.0 | 0 | 803 tests: 799 pass, 0 fail, 4 skipped, on each |
| `npm run test:standalone:install` | 22.13.0 | 0 | pass |
| `npm run test:standalone:notices` | 22.13.0 | 0 | pass |
| `npm run test:standalone:rollback` | 22.13.0 | 0 | pass |
| `npm run test:standalone:successor` | 22.13.0 | 0 | 13/13, 0 open qualifications |
| `npm run test:standalone:e2e` | 22.13.0 | 0 | 14/14 |
| `npm run test:standalone:independence` | 22.13.0 | 0 | pass |
| Follow-up kit, source and installed package | 22.13.0, 22.23.2, 24.19.0 | 0 | 20/20 each |
| Original kit | 22.13.0, 22.23.2, 24.19.0 | 0 | 9/9 each |
| `evaluate.mjs --mock` | 22.13.0 | 0 | offline exercise only |
| Recorder benchmark, five runs | 22.13.0 | 0 | median append 12.05 ms at 10,000 events |

The four skipped tests cannot run on a Mac: "process environments, memory and open files are refused" needs
`/proc`, and "on Windows every spelling of a credential is refused", "a short (8.3) name of a protected folder
is refused" and "a real reader on Windows only delays the replacement" need Windows.

Hosted run `52913078519` on the same commit: 23 jobs passed, one skipped, and the informational Windows full
CLI suite failed (#135). Linux x64 had 741 pass and 62 skipped; Windows x64 had 696 pass and 107 skipped.

Not run: this archive on any other machine, Linux ARM64 and Intel Macs at this commit, and a live provider
session. No task status or gate changed. See the [T24 matrix](reports/T24_RELEASE_CANDIDATE_MATRIX.md).
