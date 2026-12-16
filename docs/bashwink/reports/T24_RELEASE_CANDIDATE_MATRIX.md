# T24 release-candidate qualification matrix (clean candidate dc9d6ed)

Date: 2026-12-17 · Host: macOS (`darwin`) · Node 22.13.0 and 24.19.0 · Repository
`~/Developer/bashwink`, commit **`dc9d6ed`** (clean working tree at build time; kit folders untracked).
This supersedes the 2026-12-16 dirty-worktree matrix.

**Release recommendation: BLOCKED for general release** (hosted CI unobserved,
cross-host qualification delegated to #140, seven Phase 3 BW rows still
`In progress`, fresh security review not done). Supervised alpha use on this
host is supported by the evidence below. Nothing here authorizes publication,
signing-key use or a remote release.

## Candidate identity / checksums

| Item | Status | Evidence |
|---|---|---|
| Immutable candidate from exact clean revision | **PASS (local)** | Built from committed tree `dc9d6ed` with no tracked modifications (`git status` only the untracked kit folders). |
| Artifact hash | **PASS (local observation)** | `bashwink-0.2.0-alpha.4.tgz` sha256 `fdf458f9f600090c31eb97487175a9621bacdde7cb8165401ea47d953f8cd744`, 71 TS sources compiled (Node 22.13.0), 0 runtime deps. |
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
| Security review / red-team pass | **OPEN** | No fresh red-team pass on this candidate. |

## CI / hosted evidence

| Item | Status | Evidence |
|---|---|---|
| Hosted verify workflow on this candidate | **OBSERVED — green except known Windows CLI** | Run `49915015085` (head `dc9d6ed`): secret scan, lint, docs integrity, change scope, ubuntu standalone ×3, windows standalone ×3, macos standalone node 22 + 22.13.0, cli ubuntu + macos, evidence ubuntu + macos, runtime health, fixtures all **success**. `full CLI suite on Windows (informational, not a gate)` **failure** — the known R09 item delegated to #140. `standalone (macos-15, node 24)` **cancelled** twice by runner scheduling before steps started; Node 24 verified locally 705/705. |

## Documentation / licensing / packaging

| Item | Status | Evidence |
|---|---|---|
| THIRD_PARTY_NOTICES verification and licensing decisions | **OPEN** | Not re-verified against packaged bytes for this candidate. |
| Changelog / support docs / contributor reproduction | **OPEN** | Not completed for this candidate; T22 provenance verdicts recorded separately. |
| Phase 3 register rows (BW-062/063/064/065/071/077/095) | **In progress** | Partial acceptance met; full acceptance text not claimed. |
| Optional evidence attestation / CI adapter (Phase 7 optional) | **BLOCKED / optional** | Independently gated; not promoted by this matrix. |

## Release decision

- **Blocked** on: cross-host qualification (#140), Windows full CLI (#140), fresh security review, notices verification, full data-format matrix, seven BW rows. Hosted CI is now observed: run `49915015085` is green everywhere except the known informational Windows CLI job and one runner-cancelled macOS node-24 job.
- Passing checks come from clean committed `dc9d6ed`; the rebuilt artifact hash above belongs to that commit only (docs metadata commits after it are not part of the artifact).
