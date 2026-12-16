# T24 release-candidate qualification matrix (clean candidate db16e54)

Date: 2026-12-17 · Host: macOS (`darwin`) · Node 22.13.0 and 24.19.0 · Repository
`~/Developer/bashwink`, commit **`db16e54`** (clean working tree at build time; kit folders untracked).
This supersedes the 2026-12-16 dirty-worktree matrix.

**Release recommendation: BLOCKED for general release** (hosted CI unobserved,
cross-host qualification delegated to #140, seven Phase 3 BW rows still
`In progress`, fresh security review not done). Supervised alpha use on this
host is supported by the evidence below. Nothing here authorizes publication,
signing-key use or a remote release.

## Candidate identity / checksums

| Item | Status | Evidence |
|---|---|---|
| Immutable candidate from exact clean revision | **PASS (local)** | Built from committed tree `db16e54` with no tracked modifications (`git status` only the untracked kit folders). |
| Artifact hash | **PASS (local observation)** | `bashwink-0.2.0-alpha.4.tgz` sha256 `eb9a3e04d84bb3eabd90327f72cf651a30ee2e0dccdfcfc8d738c178dcb67632`, 71 TS sources compiled (Node 22.13.0), 0 runtime deps. |
| Packaged digest/audit checks | **PASS** | `test-install.mjs` runs `auditStagedPackage` (zero deps, forbidden imports): PASS. |

## Support matrix

| Item | Status | Evidence |
|---|---|---|
| macOS darwin-arm64 Node 22.13.0 | **PASS** | standalone 705/705; evidence 89/89; orig-9 9/9; follow-up 20/20 source + installed; r4-native 6/6. |
| macOS darwin-arm64 Node 24.19.0 | **PASS** | standalone 705/705; orig-9 9/9; follow-up 20/20. |
| macOS darwin-arm64 Node 22.23.2 | **PASS (kit checks)** | orig-9 9/9; follow-up 20/20. |
| Linux / Windows host qualification | **DELEGATED → #140** | Not run on this host; R08 positive controls, R09 Windows full CLI, R12 exact-archive lifecycle tracked for device owners. |
| Installed-package controls | **PASS (local)** | installed `Bashwink_Followup_Checks` 20/20; successor audit 13/13; rollback drill PASS on staged + installed build. |

## Lifecycle / migration / rollback

| Item | Status | Evidence |
|---|---|---|
| Fresh install, upgrade, uninstall, profile preservation | **PASS** | `test-install.mjs` PASS (space-containing prefix, upgrade preserved profile, corrupt tarball safe, uninstall clean). |
| Real PTY end-to-end | **PASS** | `test:standalone:e2e` 13/13 Phase 2+3 scenarios. |
| Independence (no vendor/, node_modules/, build/, OpenCode/Hermes/Pi/Bun) | **PASS** | `test:standalone:independence` PASS. |
| Skill promotion rollback drill (installed build) | **PASS** | `test:standalone:rollback`: last-good promoted+loadable → successor revoked by adversarial re-evaluation → rollbackTarget restores last-good; stale-fixture promotion refused. |
| Full historical data-format matrix | **OPEN** | Only config version probe + seeded data stub exercised. |

## Controls (authorization, privacy, redaction, cancellation, evidence, isolation)

| Item | Status | Evidence |
|---|---|---|
| Source-level control suites | **PASS** | standalone 705/705 (Node 22.13 / 24.19); evidence 89/89; typecheck/lint/format clean. |
| Memory review transaction integrity | **PASS (local test)** | journaled transaction, crash replay, torn-audit rewind, stale-approval refusal, prune preview tests (8/8). No fault-injection at every crash point. |
| Usage accounting | **PASS (local test)** | reserve/settle-once/uncertain/anomaly/restart reconciliation (7/7) + role-level usage tests. |
| Independent-verifier tree binding | **PASS** | cross-policy comparison refused explicitly; measured enforcement 13/13 on darwin-arm64. |
| Evidence integrity and T19 ledger scale/integrity | **DECIDED (deferral)** | segments-v2 deferred in T19 report with five-run benchmark (median append 18.56 ms @10k, verify 89.8 ms, 10,025 verified every run). |
| Security review / red-team pass | **OPEN** | No fresh external red-team pass on this candidate. (Internal hardening this pass: lock-contention handling, tree-bound review rows, governor proof-level acceptance test.) |

## CI / hosted evidence

| Item | Status | Evidence |
|---|---|---|
| Hosted verify workflow on this candidate | **PASS — run green** | Run `49922063088` (head `db16e54`): **completed / success** — 23 jobs success (secret scan, lint, docs integrity, change scope, license scope, scope statement, ubuntu standalone ×3, windows standalone ×3, macos-15 standalone ×3, cli ubuntu + macos, evidence ubuntu + macos, runtime health ubuntu + macos, fixtures ubuntu + macos), `legacy npm package` skipped, and `full CLI suite on Windows (informational, not a gate)` failed as known (non-gate, tracked in #140/#135). |

## Documentation / licensing / packaging

| Item | Status | Evidence |
|---|---|---|
| THIRD_PARTY_NOTICES verification and licensing decisions | **PASS (standalone package)** | `test:standalone:notices` on staged build + installed prefix: 0 npm runtime deps; 4 referenced license files and 4 bundled semantic assets present and non-empty; sha256 quoted in TEST_EVIDENCE 2026-12-17. Legacy npm/OpenCode bundle notices are outside this standalone alpha and remain OPEN. |
| Changelog / support docs / contributor reproduction | **OPEN** | Not completed for this candidate; T22 provenance verdicts recorded separately. |
| Phase 3 register rows (BW-062/063/064/065/071/077/095) | **In progress** | Partial acceptance met; full acceptance text not claimed. |
| Optional evidence attestation / CI adapter (Phase 7 optional) | **BLOCKED / optional** | Independently gated; not promoted by this matrix. |

## Release decision

- **Blocked** on: cross-host qualification (#140), Windows full CLI (#140), fresh security review, notices verification, full data-format matrix, seven BW rows. Hosted CI is now green: run `49922063088` completed/success (23/23 gate jobs; the informational Windows full-CLI job is the only red, non-gate, #140).
- Passing checks come from clean committed `db16e54`; the rebuilt artifact hash above belongs to that commit only (docs metadata commits after it are not part of the artifact). Includes the Windows lock-contention fix (EPERM/EACCES/EBUSY on open-O_EXCL treated as contention in file-lock.ts and session withFileLock), which turned the hosted Windows node-24 standalone job green.
