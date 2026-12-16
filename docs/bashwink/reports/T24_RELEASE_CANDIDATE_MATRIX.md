# T24 release-candidate qualification matrix (current worktree)

Date: 2026-12-16 · Host: macOS (`darwin`) · Node 22.13.0 and 24.19.0 · Worktree: `~/Developer/bashwink`, HEAD `5b7195f36a647d8dae6069c32317eedcb2a190e0` **with uncommitted changes**.

**Release recommendation: BLOCKED.** This is not an immutable candidate and no distribution,
publication, signing-key use or remote release is authorized by this document.

## Candidate identity / checksums

| Item | Status | Evidence |
|---|---|---|
| Immutable candidate from exact clean revision | **BLOCKED** | Worktree has uncommitted modifications; build was produced from the dirty tree. |
| Artifact hash | **PASS (local observation)** | `bashwink-0.2.0-alpha.4.tgz` sha256 `535002a6e30528512129bb64a027562cec12593847d94f242f42018604f6584d`, 68 compiled / 90 staged files (Node 22.13.0, `build.mjs --json`). |
| Packaged digest/audit checks | **OPEN** | `test-install.mjs` runs `auditStagedPackage` (zero deps, forbidden imports) and passed; full every-path digest verification against extracted bytes and notices was not separately re-run here. |

## Support matrix

| Item | Status | Evidence |
|---|---|---|
| macOS darwin Node 22.13.0 | **PASS** | Full standalone suite 653/653; section-8 checks 9/9; installed lifecycle + independence pass; real sandbox-exec controls pass. |
| macOS darwin Node 24.19.0 | **PASS** | Full standalone suite 653/653 after the R4-007 env-marker retirement fix; r4-native 6/6 standalone. |
| Linux / Windows host qualification | **OPEN** | Not run on this host; unsupported-host refusal controls are source-tested only. |
| Installed-package full controls | **OPEN** | `test-install`/`test-independence` cover install, upgrade, corrupt tarball, uninstall, semantic probe and CLI diagnostics; the full Phase 4 authorization/budget/cancellation matrix was not rerun against the installed package. |

## Lifecycle / migration / rollback

| Item | Status | Evidence |
|---|---|---|
| Fresh install, upgrade, uninstall, profile preservation | **PASS** | `test-install.mjs`: PASS (space-containing prefix, upgrade preserved profile, corrupt tarball safe, uninstall clean). |
| Downgrade / forward rollback alpha.4 ↔ alpha.3 | **PASS (disposable drill)** | alpha.4 → alpha.3 `--version`/`doctor` rc 0 with seeded profile; profile/data SHA-256 unchanged; forward alpha.4 `doctor` rc 0; preserved. |
| Unknown format handling on prior package | **PASS (config version probe)** | alpha.3 with `standalone.json` version 99: `doctor` exit 1 with clear "Unsupported standalone config version 99 (expected 1)." message; `--version` still rc 0. |
| Full historical data-format matrix | **OPEN** | Only config version probe + seeded data stub exercised; no complete fixture matrix across all persisted formats. |

## Controls (authorization, privacy, redaction, cancellation, evidence, isolation)

| Item | Status | Evidence |
|---|---|---|
| Source-level control suites | **PASS** | Full standalone suite 653/653 on Node 22.13.0 and Node 24.19.0; Phase 4 listed tests 57/57 (macOS Node 22.13.0). |
| Evidence integrity and T19 ledger scale/integrity | **OPEN** | T19 segmented writer/integrity-preserving mode not implemented; legacy benchmark only. |
| Security review / red-team pass | **OPEN** | No fresh red-team pass on this candidate recorded. |

## Documentation / licensing / packaging

| Item | Status | Evidence |
|---|---|---|
| THIRD_PARTY_NOTICES verification and licensing decisions | **OPEN** | Not re-verified against packaged bytes for this candidate. |
| Changelog / support docs / contributor reproduction | **OPEN** | Not completed for this candidate; T22 provenance verdicts recorded separately. |
| Optional evidence attestation / CI adapter (Phase 7 optional) | **BLOCKED / optional** | Kept independently gated; not promoted by this matrix. |

## Release decision

- **Release blocked** on: uncommitted/dirty candidate identity, missing support matrix + full
  installed control run, T19 integrity decision, notices verification, and fresh security review.
- Passing checks from this dirty worktree must not be combined into a release claim for any
  other artifact.
