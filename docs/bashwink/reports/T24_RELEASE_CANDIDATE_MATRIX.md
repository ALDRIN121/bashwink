# T24 release-candidate qualification matrix (clean candidate fed1911)

Date: 2027-01-02 · Host: macOS (`darwin-arm64`) · Node 22.13.0, 22.23.2 and 24.19.0 · Repository
`~/Developer/bashwink`, commit **`fed1911`** (clean working tree at build time; kit folders untracked).
This supersedes the `97ca728` matrix of 2026-12-17 and the earlier ones.

**Release recommendation: BLOCKED for general release** (this archive is not signed off on Linux, Windows
or Intel Macs, #121 and #140; no live provider session on it, #122; the Windows full CLI suite fails, #135;
no fresh external security review; seven Phase 3 BW rows still `In progress`). Supervised alpha use on this host is supported by the evidence
below. Nothing here authorizes publication, signing-key use or a remote release.

"Hosted" results are for the same commit, built again on GitHub's machines. They are not results for this
exact archive.

## Candidate identity / checksums

| Item | Status | Evidence |
|---|---|---|
| Immutable candidate from exact clean revision | **PASS (local)** | Built from committed tree `fed1911` with no tracked modifications (`git status` showed only the untracked kit folders). The archive's manifest records `fed1911`. |
| Artifact hash | **PASS (local observation)** | `bashwink-0.2.0-alpha.4.tgz` sha256 `61e0a4902b2ded5b4f630b2fa17f639f2ec193241cff64b85ca2a0bc261598a6`, 74 TS sources compiled (Node 22.13.0, npm 10.9.2), 0 runtime deps. The install and end-to-end scripts rebuilt it and got the same hash. |
| Packaged digest/audit checks | **PASS** | `test-install.mjs` runs `auditStagedPackage` (zero deps, forbidden imports): PASS. |

## Support matrix

| Item | Status | Evidence |
|---|---|---|
| macOS darwin-arm64 Node 22.13.0 | **PASS** | standalone 803 tests: 799 passed, 0 failed, 4 skipped (three need native Windows, one needs `/proc`); evidence 94/94; orig-9 9/9; follow-up 20/20 source + installed; every lifecycle row below. |
| macOS darwin-arm64 Node 24.19.0 | **PASS (suite + kits)** | standalone 799 passed, 0 failed, 4 skipped; orig-9 9/9; follow-up 20/20 source + installed. Lifecycle rows were not run on this version here. |
| macOS darwin-arm64 Node 22.23.2 | **PASS (suite + kits)** | standalone 799 passed, 0 failed, 4 skipped; orig-9 9/9; follow-up 20/20 source + installed. Lifecycle rows were not run on this version here. |
| Linux x64, hosted | **PASS (same commit)** | Run `52913078519`, Node 22.13.0, 22 and 24: standalone 741 passed, 0 failed, 62 skipped; install, independence and terminal end-to-end 14/14 pass. |
| Windows x64, hosted | **PASS (same commit)** | Run `52913078519`, Node 22.13.0, 22 and 24: standalone 696 passed, 0 failed, 107 skipped; install and independence pass. The ConPTY check passed too. It covers fewer scenarios than the POSIX one and is informational. |
| Linux ARM64 and macOS Intel, hosted | **RERUN NEEDED** | Last pass was on the tree of `d0d859b` (pull request run `52574570384`, 2026-12-29). Product code changed after it. |
| This exact archive on Linux, Windows or Intel Mac | **NOT RUN** | #121 and #140. The device results in #140 are for `f8e86ca`. |
| Live provider session on this archive | **NOT RUN** | #122. Earlier live sessions were on other builds. |
| Endpoint capability measurement (R06) | **NOT MEASURED** | Not attempted for this candidate; probing needs a user-supplied endpoint and consent. Last host check was 2026-12-17. Wire bodies are covered by snapshot tests. |
| Installed-package controls | **PASS (local)** | installed `Bashwink_Followup_Checks` 20/20 (fresh temp prefix, this artifact); successor audit 13/13 with 0 open qualifications (staged binary, measured enforcement on this host); rollback drill PASS; independence PASS. |

## Lifecycle / migration / rollback

| Item | Status | Evidence |
|---|---|---|
| Fresh install, upgrade, uninstall, profile preservation | **PASS** | `test-install.mjs` PASS (space-containing prefix, upgrade preserved profile, corrupt tarball safe, uninstall clean). |
| Real PTY end-to-end | **PASS** | `test:standalone:e2e` 14/14 Phase 2+3 scenarios, including the setup repair flow. |
| Independence (no vendor/, node_modules/, build/, OpenCode/Hermes/Pi/Bun) | **PASS** | `test:standalone:independence` PASS. |
| Skill promotion rollback drill (installed build) | **PASS** | `test:standalone:rollback`: last-good promoted+loadable → successor revoked by adversarial re-evaluation → rollbackTarget restores last-good; stale-fixture promotion refused. |
| Full historical data-format matrix | **PASS (local)** | `historical-data-formats.test.ts` 6/6: memory JSON v0 unversioned array migrates to v1 (scope adopted, trust `unverified`, not re-migrated; malformed v0 rejected), memory v1 round-trip, future memory version + version-less object fail closed; config v1 loads, version-less/future refused; session v1 loads, record version 2 and corrupt JSON ignored; ProofPack v1 verified claim refused with the legacy reason, version 3 unsupported; contract active index and run-ledger index accept only version 1; skill-candidate store only version 1; SQLite memory `user_version` 1 and 3 migrations in `memory-foundation.test.ts`. Fixtures are synthetic historical shapes — no sample data from released older installs exists to replay. |

## Controls (authorization, privacy, redaction, cancellation, evidence, isolation)

| Item | Status | Evidence |
|---|---|---|
| Source-level control suites | **PASS** | standalone 799 passed, 0 failed, 4 skipped on all three Node versions; evidence 94/94; typecheck/lint/format clean. |
| Memory review transaction integrity | **PASS (local test)** | journaled transaction, crash replay, torn-audit rewind, stale-approval refusal, prune preview tests (8/8). No fault-injection at every crash point. |
| Usage accounting | **PASS (local test)** | reserve/settle-once/uncertain/anomaly/restart reconciliation (7/7) + role-level usage tests. |
| Independent-verifier tree binding | **PASS** | cross-policy comparison refused explicitly; measured enforcement 13/13 on darwin-arm64. |
| Evidence integrity and T19 ledger scale/integrity | **DECIDED (deferral)** | segments-v2 stays deferred. The recorder changed after the first benchmark, so it was measured again: median append 12.05 ms @10k (was 18.56), verify 84.7 ms, 10,025 verified in each of five runs ([T19](T19_RECORDER_BENCHMARK.md)). |
| Security review / red-team pass | **OPEN** | No fresh external red-team pass on this candidate. (Internal hardening: lock-contention handling, tree-bound review rows, governor proof-level acceptance test, R06 wire-body snapshots, R11 manifest-strata scoring, R05 context-builder extraction with direct tests.) |

## CI / hosted evidence

| Item | Status | Evidence |
|---|---|---|
| Hosted verify workflow on this candidate | **PASS — run green** | Run `52913078519` (head `fed1911`): 23 jobs passed, `legacy npm package` skipped, `full CLI suite on Windows (informational, not a gate)` failed (#135). |

## Documentation / licensing / packaging

| Item | Status | Evidence |
|---|---|---|
| THIRD_PARTY_NOTICES verification and licensing decisions | **PASS (standalone package)** | `test:standalone:notices` PASS on staged build of this artifact: 0 npm runtime deps; referenced license files and bundled semantic assets present and non-empty. Legacy npm/OpenCode bundle notices are outside this standalone alpha and remain OPEN. |
| Changelog / support docs / contributor reproduction | **PASS (local, draft)** | `docs/bashwink/releases/v0.2.0-alpha.4/RELEASE_NOTES_DRAFT.md` (R00–R12 changelog, verification summary, known limitations, marked DRAFT — not released) and `CONTRIBUTOR_REPRODUCTION.md` (exact commands for build gates, lifecycle, follow-up + regression kits, offline mock scorer, and what cannot be reproduced locally). T22 provenance verdicts recorded separately. |
| Phase 3 register rows (BW-062/063/064/065/071/077/095) | **In progress** | Partial acceptance met; full acceptance text not claimed. |
| Optional evidence attestation / CI adapter (Phase 7 optional) | **BLOCKED / optional** | Independently gated; not promoted by this matrix. |

## Release decision

- **Blocked** on: sign-off of this archive on other platforms (#121, #140), a live provider session (#122),
  the Windows full CLI suite (#135), a fresh external security review, and seven BW rows.
- Passing checks come from clean committed `fed1911`, and the hash above belongs to that commit only.
  Superseded candidates: db16e54 → `eb9a3e04…`, e87f975 → `5d95f3d1…`, 97ca728 → `c1c8ff9e…`.
- Any change to `release/npm/`, `LICENSE` or the packaged sources needs a new archive and a full rerun. The
  packaged `KNOWN_LIMITATIONS.md` still quotes old test counts (39 tests, 12/12 scenarios); fix that in the
  next build.
