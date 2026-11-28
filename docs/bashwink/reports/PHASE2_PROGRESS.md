# Phase 2 — macOS Apple Silicon qualification ledger

**Status: PASS on `darwin-arm64` for the checks run below. Cross-platform and live-provider
qualification remain OPEN. Phase 3 not started.**

| Field | Value |
| --- | --- |
| Candidate revision | `16a6980` on `codex/macos-phase-2-3` (worktree `~/Developer/temp_cli/bashwink-phase2`); the documentation-only commit that adds this ledger follows it and does not change behaviour |
| Baseline revision | `675df01` (pushed to `origin/main` by the previous Phase 2 run) |
| Package version | `0.2.0-alpha.2` (`release/npm/package.json`) |
| Host | macOS `27.0.1`, `arm64` (Apple Silicon) |
| Runtimes | Node `v26.7.0`, npm `11.19.0`, bun `1.4.4` |
| Scope | macOS Apple Silicon only. Linux, Windows and Intel Mac qualification deferred. |

Node `v26.7.0` is above the pinned CI matrix (`22.13.0` / `22`); it is the host runtime, not a new
supported floor. The suite also passes on Node 22 in CI for every check except the ones this ledger
records as open.

## Reproduced failures at the baseline

`675df01` was red locally and in CI. Three separate defects, all test/harness-side:

1. **Renamed summary labels were not propagated to the installed E2E.** The same commit replaced the
   rendered rows `Outcome   <state>` -> `Status    <state>` and `Claim     <status>` ->
   `Evidence  <assessment>`, while `scripts/standalone/test-e2e.mjs` still waited for the old text at
   eight sites (six step waits plus two assertions). The suite therefore timed out on platforms that
   were otherwise healthy — this is the `standalone (macos|ubuntu)` CI failure, not a product defect.
2. **The new exploratory-failure fixture used `process.execPath` for a `--test` command.** Under
   `bun test` that is `bun --test <file>`, which exits 1, so a scripted *passing* verification was
   recorded as failed and the claim downgraded from `verified` to `inconclusive`. Reproduced with
   `bun test packages/bw-cli/test/standalone/task-loop.test.ts`; passes under `node --test`.
3. **`node --test` no longer defaults to TAP on newer runtimes.** Node 26 emits the spec reporter, so
   `renderTapResults` correctly declined to build a card and the local E2E timed out waiting for
   `Test results (1 failed)`. The mock-provider commands now pass `--test-reporter=tap`, which is
   deterministic on Node 22 and newer.

The setup-cancel scenario was re-verified behaviourally rather than textually: after cancelling
setup it types a unique token, waits for the composer to echo it, clears it with backspaces, then
exits. That proves the composer accepts input after cancellation instead of only proving a
placeholder string is on screen.

## Checks (all run in the candidate worktree, 2026-11-29)

| Command | Exit | Evidence |
| --- | --- | --- |
| `npm run typecheck` | 0 | both workspaces |
| `npm run lint` | 0 | `oxlint --deny-warnings packages` |
| `npm run format` | 0 | all 124 files formatted |
| `npm run test:standalone` | 0 | `# tests 89 / # pass 89 / # fail 0` |
| `npm run test:standalone:install` | 0 | build, audit, space prefix, upgrade, corrupt tarball, uninstall |
| `npm run test:standalone:independence` | 0 | clean clone, no `vendor/`, `node_modules/`, bun, OpenCode, Hermes, Pi |
| `npm run test:standalone:e2e` | 0 | 12/12 real PTY scenarios against the installed package |
| `npm run verify:docs` | 0 | documentation audit PASS |
| `python3 scripts/generate_status_summary.py --check` | 0 | `OK: status block matches the task register` |

Focused runner matrix for the repaired fixture:

| Command | Exit |
| --- | --- |
| `bun test packages/bw-cli/test/standalone/task-loop.test.ts -t exploratory` | 0 (1 pass) |
| `node --disable-warning=ExperimentalWarning --experimental-strip-types --test …/task-loop.test.ts` | 0 (19/19) |

## Verdict

**Phase 2 gate: PASS for the checks above on `darwin-arm64`.** The 12/12 adversarial scenarios run
against the installed package, the install/independence lifecycle passes, and the evidence,
permission, TestGuard, canary and budget paths are green.

Still open, and not counted as passed:

- **Cross-platform qualification** — Linux x64/arm64, Intel Mac and Windows. CI at `675df01` also
  failed the two `standalone (windows-*)` jobs and the two `cli (*)` jobs; the `cli` failure is fixed
  by defect 2 above, the Windows-only failures (`a failed git status in a non-git workspace is
  reported as exploratory`, `approval requests include the proposed action's purpose`) are observed
  in CI and **deferred** — they cannot be reproduced or verified on this Mac.
- **Live-provider qualification** — only a connection probe (endpoint reachable, tools reported
  supported) has ever been recorded. No live coding or review workflow has run. Remains OPEN.
- **Transcript viewport** — `NEXT_STEPS.md` still lists the application-controlled transcript
  viewport as open; this run did not implement it.

## Notes for the next run

- The product still renders no results card when the user's own `node --test` emits the spec
  reporter (Node 26 default). That is a product gap, not a test defect; it is unaddressed here.
- Historical evidence entries in `TEST_EVIDENCE.md` are retained at their original revisions. The
  counts they quote (79/79 … 89/89, 12/12) describe the moment of that run, not this candidate.
