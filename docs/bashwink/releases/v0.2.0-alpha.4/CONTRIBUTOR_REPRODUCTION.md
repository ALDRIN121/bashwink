# Contributor reproduction — v0.2.0-alpha.4 candidate (`fed1911`)

Step-by-step commands to reproduce the checks recorded in
`docs/bashwink/reports/T24_RELEASE_CANDIDATE_MATRIX.md` for the candidate
commit `fed1911`. Verified on macOS arm64 with Node 22.13.0, 22.23.2 and 24.19.0
(2027-01-02). No network model calls are made anywhere below.

## 0. Prerequisites

- Node.js >= 22.13.0 and npm >= 10, Git.
- Bun 1.4.x **only for development scripts** (repo lint/typecheck/format and the
  `bun test` suites). The standalone package runtime needs no Bun.
- The follow-up acceptance kit is external input (not in this repo); paths
  below use `$FOLLOWUP_KIT` and `$REGRESSION_KIT`.

## 1. Checkout and install dev dependencies

```sh
git checkout fed1911          # exactly this commit: the archive records it, so any other changes the hash
bun install
```

## 2. Build the standalone artifact

```sh
npm run build:standalone
shasum -a 256 build/standalone/bashwink-0.2.0-alpha.4.tgz
```

Expected with Node 22.13.0 and npm 10.9.2: 74 TS sources compiled, 0 runtime deps,
sha256 `61e0a4902b2ded5b4f630b2fa17f639f2ec193241cff64b85ca2a0bc261598a6`.
The archive records the commit and the Node and npm versions, so a different one of these gives a
different hash. Windows builds have differed too (#140). Record your own hash.

## 3. Source-level gates

```sh
npm run test:standalone        # 803 tests, Node 22.13.0, 22.23.2 and 24.19.0 (run each)
npm run test:evidence          # 94 tests (bun test packages/bw-evidence)
npm run typecheck
npm run lint
npm run format
python3 scripts/verify_bashwink_docs.py --check-manifest
python3 scripts/generate_status_summary.py --check
```

Expected on macOS: standalone 799 passed, 0 failed, 4 skipped (they need Windows or `/proc`);
evidence 94/94; typecheck/lint/format clean,
`Audit: PASS`, status block OK.

## 4. Package lifecycle

These ran on Node 22.13.0 only for this candidate.

```sh
npm run test:standalone:install      # build, audit, space prefix, upgrade, corrupt tarball, uninstall
npm run test:standalone:notices      # 0 runtime deps, notice files + semantic assets present
npm run test:standalone:rollback     # skill promotion/revocation/rollback drill
npm run test:standalone:successor    # 13/13 (measured positive enforcement on capable hosts)
npm run test:standalone:e2e          # 14/14 real PTY scenarios (needs a PTY-capable host)
npm run test:standalone:independence # clean clone without vendor/, node_modules/, Bun, OpenCode/Hermes/Pi
```

Expected: all PASS. On hosts that cannot enforce isolation the successor suite
exits `3` (qualification open) — that is a refusal, not a pass.

## 5. Acceptance kits and offline scorer

```sh
# follow-up kit (20 behavioral checks), source mode then installed mode
node --experimental-strip-types "$FOLLOWUP_KIT/Bashwink_Followup_Checks.mjs"
PREFIX=$(mktemp -d)
npm install --prefix "$PREFIX" --offline ./build/standalone/bashwink-0.2.0-alpha.4.tgz
node --experimental-strip-types "$FOLLOWUP_KIT/Bashwink_Followup_Checks.mjs" \
  --package "$PREFIX/node_modules/bashwink"
# original regression checks (9)
node --experimental-strip-types "$REGRESSION_KIT/Bashwink_Regression_Checks.mjs"
# offline mock evaluation exercise (180 rows, 30 tasks, no live calls)
node scripts/standalone/evaluate.mjs --mock > /tmp/bw-eval.json
```

Expected: follow-up `{"passed":20,"failed":0,"errors":0}` in both modes,
regression 9/9, `evaluate.mjs --mock` exit 0.

## 6. What cannot be reproduced locally

- Hosted CI (`.github/workflows/verify.yml`) runs on push; the green run for
  `fed1911` is `52913078519` (23 jobs passed; informational Windows full-CLI red,
  non-gate, #140/#135).
- Linux x64 / Windows x64 / macOS Intel qualification is delegated to device
  owners in issue #140.
- Live / held-out model evaluation and any cost-bearing provider measurement
  require a user-supplied endpoint and separate authorization; the capability
  profile records `unknown` for unmeasured combinations.
- The external security review is not a repo step.

## 7. Where results live

- Candidate matrix and release decision:
  `docs/bashwink/reports/T24_RELEASE_CANDIDATE_MATRIX.md`
- Evidence register: `docs/bashwink/TEST_EVIDENCE.md`
- Repair ledger: `docs/bashwink/reports/PHASE3_KIT_PROGRESS.md`
- Provider capability matrix: `docs/bashwink/SUPPORTED_PROVIDERS.md`
