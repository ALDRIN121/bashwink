# T24 release-candidate qualification matrix (clean candidate 97ca728)

Date: 2026-12-17 · Host: macOS (`darwin`) · Node 22.13.0 and 24.19.0 · Repository
`~/Developer/bashwink`, commit **`97ca728`** (clean working tree at build time; kit folders untracked).
This supersedes the 2026-12-16 dirty-worktree matrix and the db16e54 / e87f975 matrices.

**Release recommendation: BLOCKED for general release** (cross-host
qualification delegated to #140, seven Phase 3 BW rows still `In progress`,
fresh security review not done; full historical data-format matrix now PASS
locally). Hosted CI is green on this candidate (runs `49926585716` /
`49928859311` / `50063606554`).
Supervised alpha use on this host is supported by the evidence below. Nothing
here authorizes publication, signing-key use or a remote release.

## Candidate identity / checksums

| Item | Status | Evidence |
|---|---|---|
| Immutable candidate from exact clean revision | **PASS (local)** | Built from committed tree `97ca728` (HEAD = candidate) with no tracked modifications (`git status` only the untracked kit folders). |
| Artifact hash | **PASS (local observation)** | `bashwink-0.2.0-alpha.4.tgz` sha256 `c1c8ff9e52e59dceb9716a5f549e75bfa510ddc6eea015917dc0ddfdcf733232`, 72 TS sources compiled (Node 22.13.0), 0 runtime deps. |
| Packaged digest/audit checks | **PASS** | `test-install.mjs` runs `auditStagedPackage` (zero deps, forbidden imports): PASS. |

## Support matrix

| Item | Status | Evidence |
|---|---|---|
| macOS darwin-arm64 Node 22.13.0 | **PASS** | standalone 727/727; evidence 89/89; orig-9 9/9; follow-up 20/20 source + installed; r4-native 6/6. |
| macOS darwin-arm64 Node 24.19.0 | **PASS** | standalone 727/727; orig-9 9/9; follow-up 20/20. |
| macOS darwin-arm64 Node 22.23.2 | **PASS (kit checks)** | orig-9 9/9; follow-up 20/20. |
| Linux / Windows host qualification | **DELEGATED → #140** | Not run on this host; R08 positive controls, R09 Windows full CLI, R12 exact-archive lifecycle tracked for device owners. |
| Endpoint capability measurement (R06) | **NOT MEASURED** | No loopback OpenAI-compatible endpoint exists on this host (only macOS system listeners on 5000/7000/50975; checked 2026-12-17); probing needs a user-supplied endpoint and consent. `providerCapabilityProfile` records `unknown`/`text-only`/`supported`/`failed` explicitly; wire bodies verified by snapshot tests for both families, local preset, text-only and unknown models. |
| Installed-package controls | **PASS (local)** | installed `Bashwink_Followup_Checks` 20/20 (fresh temp prefix, this artifact); successor audit 13/13 (staged binary, measured positive enforcement on this host); rollback drill PASS (staged build, this artifact; installed-prefix drill PASS at db16e54); independence PASS. |

## Lifecycle / migration / rollback

| Item | Status | Evidence |
|---|---|---|
| Fresh install, upgrade, uninstall, profile preservation | **PASS** | `test-install.mjs` PASS (space-containing prefix, upgrade preserved profile, corrupt tarball safe, uninstall clean). |
| Real PTY end-to-end | **PASS** | `test:standalone:e2e` 13/13 Phase 2+3 scenarios (this candidate's rebuilt staged package). |
| Independence (no vendor/, node_modules/, build/, OpenCode/Hermes/Pi/Bun) | **PASS** | `test:standalone:independence` PASS. |
| Skill promotion rollback drill (installed build) | **PASS** | `test:standalone:rollback`: last-good promoted+loadable → successor revoked by adversarial re-evaluation → rollbackTarget restores last-good; stale-fixture promotion refused. |
| Full historical data-format matrix | **PASS (local)** | `historical-data-formats.test.ts` 6/6: memory JSON v0 unversioned array migrates to v1 (scope adopted, trust `unverified`, not re-migrated; malformed v0 rejected), memory v1 round-trip, future memory version + version-less object fail closed; config v1 loads, version-less/future refused; session v1 loads, record version 2 and corrupt JSON ignored; ProofPack v1 verified claim refused with the legacy reason, version 3 unsupported; contract active index and run-ledger index accept only version 1; skill-candidate store only version 1; SQLite memory `user_version` 1 and 3 migrations in `memory-foundation.test.ts`. Fixtures are synthetic historical shapes — no sample data from released older installs exists to replay. |

## Controls (authorization, privacy, redaction, cancellation, evidence, isolation)

| Item | Status | Evidence |
|---|---|---|
| Source-level control suites | **PASS** | standalone 727/727 (Node 22.13.0 and 24.19.0); evidence 89/89; typecheck/lint/format clean. |
| Memory review transaction integrity | **PASS (local test)** | journaled transaction, crash replay, torn-audit rewind, stale-approval refusal, prune preview tests (8/8). No fault-injection at every crash point. |
| Usage accounting | **PASS (local test)** | reserve/settle-once/uncertain/anomaly/restart reconciliation (7/7) + role-level usage tests. |
| Independent-verifier tree binding | **PASS** | cross-policy comparison refused explicitly; measured enforcement 13/13 on darwin-arm64. |
| Evidence integrity and T19 ledger scale/integrity | **DECIDED (deferral)** | segments-v2 deferred in T19 report with five-run benchmark (median append 18.56 ms @10k, verify 89.8 ms, 10,025 verified every run). |
| Security review / red-team pass | **OPEN** | No fresh external red-team pass on this candidate. (Internal hardening: lock-contention handling, tree-bound review rows, governor proof-level acceptance test, R06 wire-body snapshots, R11 manifest-strata scoring, R05 context-builder extraction with direct tests.) |

## CI / hosted evidence

| Item | Status | Evidence |
|---|---|---|
| Hosted verify workflow on this candidate | **PASS — run green** | Run `50063606554` (head `97ca728`, candidate): **completed / success** — 23 gate jobs success, `legacy npm package` skipped, `full CLI suite on Windows (informational, not a gate)` failed as known (non-gate, tracked in #140/#135). Earlier green runs on predecessor commits: `49928859311` (e87f975), `50056581132` (08000c5), `50058515278` (45aa5c1), `50060543380` (2fb0f1d); two standalone jobs flaked on e87f975 and passed on rerun (Windows node 22 `R4-002` ledger lock 10 s timeout; macOS 22.13 independence-step unit re-run). Runs superseded/cancelled by a following push: `50055874903` (ee2c254), `50060443723` (3ce93b7). |

## Documentation / licensing / packaging

| Item | Status | Evidence |
|---|---|---|
| THIRD_PARTY_NOTICES verification and licensing decisions | **PASS (standalone package)** | `test:standalone:notices` PASS on staged build of this artifact (and installed prefix at db16e54): 0 npm runtime deps; 4 referenced license files and 4 bundled semantic assets present and non-empty; sha256 quoted in TEST_EVIDENCE 2026-12-17. Legacy npm/OpenCode bundle notices are outside this standalone alpha and remain OPEN. |
| Changelog / support docs / contributor reproduction | **PASS (local, draft)** | `docs/bashwink/releases/v0.2.0-alpha.4/RELEASE_NOTES_DRAFT.md` (R00–R12 changelog, verification summary, known limitations, marked DRAFT — not released) and `CONTRIBUTOR_REPRODUCTION.md` (exact commands for build gates, lifecycle, follow-up + regression kits, offline mock scorer, and what cannot be reproduced locally). T22 provenance verdicts recorded separately. |
| Phase 3 register rows (BW-062/063/064/065/071/077/095) | **In progress** | Partial acceptance met; full acceptance text not claimed. |
| Optional evidence attestation / CI adapter (Phase 7 optional) | **BLOCKED / optional** | Independently gated; not promoted by this matrix. |

## Release decision

- **Blocked** on: cross-host qualification (#140), Windows full CLI (#140), fresh security review, seven BW rows. Hosted CI green on `97ca728` (run `50063606554` completed/success; informational Windows full-CLI job is the only red, non-gate, #140).
- Passing checks come from clean committed `97ca728`; the rebuilt artifact hash above belongs to that commit only. Superseded candidate hashes: db16e54 → `eb9a3e04…`, e87f975 → `5d95f3d1…`. R05/R06/R11 local remainders are documented in the ledger (R05: context builder extracted at 97ca728, tool dispatcher + terminal commands remain; per-host endpoint measurement; live held-out corpus not run).
