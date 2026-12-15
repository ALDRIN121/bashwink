# Bashwink — Architecture Decision Log

## 2026-12-01 — Abort provider connection setup

Standalone completion requests use Node HTTP and HTTPS with the request abort
signal. A DNS result arriving after cancellation is discarded before it can
start a socket connection. The completion path retains redirect refusal,
compressed response handling, and bounded decoding. The task loop records an
elapsed-budget stop even when the deadline expires on its only provider attempt.

## 2026-12-01 — Standalone dollar budgets

Keep standalone runtime budgets for request count, tokens, and elapsed time. Use
provider billing settings to enforce dollar limits. Remove the model pricing
configuration and estimated dollar totals from new standalone runs. Older
profiles load without their pricing entry, and existing session and run records
remain readable. Reject obsolete standalone dollar-limit settings before a
provider request so a previously capped invocation fails predictably.
## 13 December 2026 — Partial proof and backend implementation

Command-bound criteria now require a matching observation and matching bounded workspace digest before passing. Unbound criteria remain `not_run`. Version 2 proof receipts bind their contents to an evidence-chain entry. The chain is unkeyed and does not protect against an owner who rewrites the entire log. The local command backend exposes its lack of filesystem, network and process isolation. These changes were under review at the time and did not close BW-092 or BW-030. **Superseded 2026-12-13:** BW-092 is Done with local evidence (trusted attributed manual review via `bashwink proof review`, bound to run/contract revision/final tree digest; a fail verdict never upgrades). BW-093 and BW-094 are likewise Done locally. BW-030 was completed separately on `main` (see ADR-020 implementation note below); the Phase 3 gate remains open. See the 2026-12-13 completion entry in [TEST_EVIDENCE](TEST_EVIDENCE.md).

## 2026-11-29 — Model context targets

Use 60% of the active model's reported or explicitly configured context window as the estimated per-request compaction target. When the window is unknown, use a 256,000-token target. Discovery remains user initiated, and the selected model's reported window is stored with its configuration. The per-task input-token budget remains a separate cumulative limit. Token estimates and provider metadata are not verified tokenizer or capacity guarantees.

**Owner of record:** Aldrin Joseph (`@aldrinjoseph`), acting as Bashwink maintainer.
Assigned 2026-11-23 to close independent-review finding **F-06**, which correctly observed
that six ADRs naming "Bashwink maintainer (unassigned)" satisfied no sign-off criterion.

**Review record.** ADRs 001–006 were reviewed on 2026-11-23 in response to
`BASHWINK_INDEPENDENT_PHASE0_REVIEW.md`. That review was technical, not a formal governance
sign-off, and is recorded as such — treating a code review as an approval would repeat the
defect the review itself flagged.

| Date | ID | Decision | Evidence | Status | Owner |
| --- | --- | --- | --- | --- | --- |
| 2026-11-22 | ADR-001 | Depend on pinned OpenCode (exact version) + plugins + wrapper CLI; no vendored fork | Clean install, 198 MB build, plugin lifecycle proven live; registry install re-verified 2026-11-23 | Accepted | Aldrin Joseph |
| 2026-11-22 | ADR-002 | All behaviour ships as plugins; evidence plugin must register before any policy plugin | Deny probe prevented execution; ordering swap erased the evidence record | Accepted | Aldrin Joseph |
| 2026-11-22 | ADR-003 | Branding via a companion wrapper CLI, not an in-process rename | No plugin seam for binary name/version; built binary reports `opencode …` | Accepted | Aldrin Joseph |
| 2026-11-22 | ADR-004 | Evidence format: append-only JSONL with a SHA-256 hash chain | 47 tests incl. edit/delete/reorder/truncate detection; live captures | Accepted | Aldrin Joseph |
| 2026-11-22 | ADR-005 | Upstream sync is a report plus a human gate; never an automated merge | `LOW_RISK` on `v2.3.1`, `REVIEW_REQUIRED` (18 declarations) on `v2.2.7` | Accepted | Aldrin Joseph |
| 2026-11-22 | ADR-006 | Deterministic Git fixtures + local mock provider, no real model calls in the gate | 5 fixtures reset deterministically; live tool call and `exit=7` captured | Accepted | Aldrin Joseph |
| 2026-11-23 | ADR-007 | Evidence recorder bounds serialised bytes, sanitises at one write boundary, reports degraded state | 15 new regression tests reproducing review findings F-02/F-03/F-08 | Accepted | Aldrin Joseph |
| 2026-11-23 | ADR-008 | Licensing governed by per-package recorded decisions, not a blanket GPL scan | `DEPENDENCY_LICENSES.json` + `check_license_scope.py`; 48/48 decided, 1 OPEN blocking | Accepted | Aldrin Joseph |
| 2026-11-23 | ADR-009 | Two distribution models (PM-0 plugin-only, PM-1 no-FFmpeg binary); stock LGPL binary is not a release artifact | No-FFmpeg OpenTUI build verified (796 FFmpeg symbols → 0 genuine), ABI + TUI render, `check_license_scope.py --fail-on-open` exit 0 | Accepted | Aldrin Joseph |
| 2026-11-23 | ADR-010 | Evidence health is proven per run (boot entry + run record + exit 3); staging mirrors runtime resolution; TaskContract is an execution gate with non-deletable criteria | `fixtures/runtime-health` 17/17 on the real binary; `fixtures/contract` 14/14; 252 unit/integration tests | Accepted | Aldrin Joseph |
| 2026-11-25 | ADR-013 | Standard native mode is the default; the isolated VM is optional and fails closed; distribution is a private npm tarball with exact-pinned runtimes | installed-package harness on macOS, Ubuntu and Windows runners; `STANDARD_PACKAGE_LICENSING.md` | Accepted (owner direction) | Aldrin Joseph |
| 2026-11-25 | ADR-014 | Keep future engines and a later Rust port possible; build neither now | measured seams and code sizes recorded in the ADR | Accepted as direction only | Aldrin Joseph |

Full text: `ADR-001` … `ADR-014` in this directory.

## Review decisions on the independent review's findings

Each finding is **fixed in code**, **fixed in governance**, or **explicitly accepted with a
stated limitation**. None is silently dropped.

| Finding | Decision | Where |
| --- | --- | --- |
| F-01 retired `macos-14` runner | **Fixed** — replaced with `macos-15`; retirement confirmed from GitHub's changelog | `.github/workflows/verify.yml` |
| F-02 object/array payload bypass | **Fixed** — bounded on the serialised form, in UTF-8 bytes | ADR-007, `recorder.ts` |
| F-03 `note`/raw-payload redaction bypass | **Fixed** — sanitisation moved to one write boundary covering every field | ADR-007, `recorder.ts` |
| F-04 caret peer + unvalidated packaging | **Fixed** — exact `2.3.2`; clean registry install and plugin load verified | `packages/bw-evidence/package.json`, `TEST_EVIDENCE.md` |
| F-05 stale docs and test totals | **Fixed** — status block generated from the register; stale claims replaced | `IMPLEMENTATION_STATUS.md`, generator script |
| F-06 no commits, no ADR owner | **Fixed** — owner assigned; baseline commit created; review recorded here | this file, git history |
| F-07 LGPL needs a real strategy | **Partially fixed** — assessment and per-package decisions recorded, release gate enforced; notices bundle and legal review still open | ADR-008, `DEPENDENCY_LICENSES.json` |
| F-08 evidence chain limitations | **Fixed as far as a hash chain can be** — resume verifies, degradation surfaced, limitations reported by `verify()`. Tail truncation and absent signing are accepted limitations | ADR-004/007 |
| F-09 CI narrower than upstream | **Accepted and stated** — a `scope` job names exactly what CI does and does not prove; upstream parity tracked separately | `verify.yml`, `NEXT_STEPS.md` |
| F-10 security guarantees limited | **Accepted and stated** — no sandbox; the agent runs with the user's privileges | `SECURITY_REVIEW.md`, gate checklist |

## Accepted limitations (not Phase 0 defects)

1. **Tail truncation is undetectable** by a hash chain. Mitigation (publishing a head hash per
   session) is deferred; `verify()` reports the limitation on every success so no caller can
   present a valid prefix as a complete record.
2. **No signing.** Anyone with write access can recompute a consistent chain. Phase 6.
3. **No sandbox.** The agent inherits the invoking user's filesystem and network privileges.
   Phase 4 scope.
4. **Redaction is pattern-based.** An unrecognised credential format under an innocuous key
   can still be stored. Documented; not claimed otherwise.

## Superseded

- **ADR-001 (draft — "Proposed / spike required", shallow fork preferred)** — superseded
  2026-11-22. The spike showed a pinned dependency plus a wrapper CLI achieves the same
  branding outcome without the rebase burden.

## Alpha baseline and sandbox disposition (2026-11-23)

- **Accepted alpha operating decision from the handoff.** Keep the existing Ubuntu and macOS
  matrix. Use the verified `b38dd51` runtime code for supervised internal alpha, with the newer
  hosted results credited per executed job. External alpha remains on hold.
  [CI reconciliation](CI_BASELINE_RECONCILIATION.md) · [Readiness](INTERNAL_ALPHA_READINESS.md).
- **Historical BW-031 recommendation.** The 2026-11-23 review prioritized Docker and
  established the need to confine the pinned runtime with its descendants. The native-first
  decision below supersedes its backend choice.

## Local execution foundation (2026-11-23)

Require an owned OpenCode server for normal Bashwink launches, keep one scope document per
run, and require the installed policy plugin. Ask again for risky tool approvals, keep native
denials, and disable a general shell when a contract requires a narrower scope. The local
backend uses direct host execution. OS isolation remains a separate release requirement.
[BW-018 report](BW-018_IMPLEMENTATION_REPORT.md) · [BW-030 design](BW-030_EXECUTION_BACKEND_DESIGN.md).

## Private runtime admission

The local backend gates client launch on the required plugin in its own server. The release
gate still requires the broader evidence and test-integrity criteria.
[ADR-012](ADR-012-PRIVATE-RUNTIME-READINESS.md).

## Native execution without a container daemon (2026-11-24)

The standard coding workflow must work without Docker, Podman or a VM. BW-031 will
qualify whole-runtime native confinement using Seatbelt on macOS and unprivileged
Bubblewrap on Linux. Both OpenCode processes stay in scope. Host provider authentication,
evidence and export use narrow, separately audited interfaces. Native startup failure
ends the run. An explicitly acknowledged, permission-controlled local run is a separate
choice. Docker remains optional. This decision changes the roadmap and leaves the
implementation and qualification tasks open.
[Feasibility](BW-031-SANDBOX-PROPOSAL.md) · [BW-032](BW-032_PLATFORM_QUALIFICATION.md).

## Native offline recovery profile (2026-11-24)

A disowned process survived ordinary TUI and server shutdown in the shell-enabled
fixture. Saved-stage reopening and host export therefore require the file-only profile.
Seatbelt denies process creation and shell execution for that profile. Only the staged
text file can leave through a separate host preview and approval. An abandoned
activation marker remains a refusal condition until the host proves quiescence.
Admission requires both pinned OpenCode processes to hold an inherited kernel lock
under a no-fork Seatbelt profile. Stale retirement requires independent exclusive
acquisition and a matching prior writer proof. An ambiguous activation or export
stays quarantined. Shell-capable native startup is disabled pending demonstrated
whole-workload supervision.
[Milestone report](BW-031_IMPLEMENTATION_REPORT.md) · [Qualification](BW-032_QUALIFICATION_RESULTS.md).

## macOS shell boundary (2026-11-24)

Evaluate a signed Apple Virtualization.framework helper for an explicit shell-capable
profile. Keep the normal workflow Docker-free and free of user-managed VMs and daemons.
Whole-guest stop is the candidate lifetime boundary. The existing file-only Seatbelt
profile remains available, and native shell admission stays disabled pending installed
OpenCode, stage retirement and platform qualification. Optional Docker remains separate.
[Feasibility and alternatives](BW-031_IMPLEMENTATION_REPORT.md).

## v0.1.0-alpha platform scope (2026-11-24)

The v0.1.0-alpha scope is macOS Apple Silicon only. The alpha gate uses its own
release-tier overlay in the native matrix and requires all existing macOS and
Ubuntu regression CI jobs at the candidate SHA. The broader BW-032 matrix retains
its original platform requirements. [Release checklist](ALPHA_RELEASE_CHECKLIST.md)

## Persistent VM project checkpoints and apply

The offline project profile keeps the last stopped, verified VM checkpoint under
the checkout identity and exact asset profile. Each restart seeds a fresh NIC-free
guest disk. The VM owner inherits the host project lock so review stays unavailable
through launcher death until the workload has stopped. Corrupt checkpoints and
foreign session IDs are refused.

Approval binds a selected text diff to per-file identities and hashes. Host
application uses directory-relative filesystem operations, a durable progress
journal, and committed receipts. Visibility is per file. Recovery resumes only
an approved batch whose observed filesystem state matches its journal. Independent
test verification copies the current host sources and original protected test
bytes into a fresh VM. It records the test and source hashes, Git revision and
actual exit. [Test evidence](TEST_EVIDENCE.md)

## Decision template

### ADR-XXX — Decision title

- **Date / owner:**
- **Problem and context:**
- **Options compared:**
- **Decision / constraints:**
- **Source commit or experimental evidence:**
- **Consequences and reversal conditions:**
- **Status:** Proposed / Accepted / Superseded

## VM reviewed-apply recovery and baseline

An early apply journal with no recorded staging identity cannot authorize deletion of
whatever now occupies the staging path. Recovery verifies the enrolled host base,
publishes a durable abandoned receipt and leaves that path untouched for inspection.
The journal is cleared only after the receipt is durable. A changed host base or an
ambiguous existing record retains the journal.

On a later project open with no pending apply journal, checksum-validated committed
receipts update the saved baseline for their approved files. Receipt identities and
before/after revisions must form a valid chain, final bytes must match the saved guest
snapshot, and the processed receipt list is stored atomically with the checkpoint.
Missing or malformed receipts fail closed. The scheme preserves per-file recovery;
it does not make the multi-file apply atomic.

## ADR-013 — v0.1.0-alpha.1: macOS-only scope, secure default and release build

- **Date / owner:** 2026-11-24, Aldrin Joseph.
- **Problem and context:** A fresh development installation lacked VM assets and an ordinary
  launch could select host execution, so the strongest evidence (live VM coding, recovery,
  reviewed export) did not describe what a first-time user would actually run.
- **Scope decision (recorded explicitly).** The v0.1.0-alpha.1 candidate advertises macOS on
  Apple Silicon only, and only macOS builds named in `release/qualified-hosts.json` (currently
  27.0.1, build 26A434, tier "engineering-host"). Linux, Windows and Intel Macs are
  unsupported for this candidate. **This narrows what the candidate advertises. It does not
  complete BW-031 or BW-032 and removes none of their requirements:** the Ubuntu x86-64 rows,
  the clean Docker-free host qualification, hosted CI for the exact candidate and the
  remaining controls stay open in `BW-032_PLATFORM_QUALIFICATION.md`, and both tasks stay
  `In progress` in the register.
- **Decision.**
  1. A release bundle is compiled with `__BASHWINK_RELEASE__`. No variable, flag or file turns
     a development bundle into a release bundle or back. Release bundles ignore
     `BASHWINK_BACKEND`, `BASHWINK_VM_PROVIDER` and `BASHWINK_OPENCODE_BIN`.
  2. Bare `bashwink`, `--continue` and `--session` run in the VM or stop. A launch that cannot
     start the VM stops before any model request or tool dispatch, prints a cause and a fix,
     and appends to `startup-failures.jsonl`. There is no automatic host fallback.
  3. Host execution is `--unsafe-local` only, after a typed phrase on an interactive terminal,
     every time. Existing approvals and hard denials are unchanged. Mode is shown before the
     UI, inside it (a 20-second TUI toast, not a persistent indicator), in `doctor` and in run
     records (`execution.backend.mode`).
  4. The CLI embeds the SHA-256 of the VM asset manifest and the qualified macOS builds. Every
     launch re-hashes the kernel, initramfs and VM owner against that manifest.
  5. The relay provider is the owner of the model chosen with `bashwink model use`. First
     launch in a project asks for workspace approval, recorded in the existing trust store.
  6. The VM session deadline is 30 minutes (owner cap 60). The guest ends at 29 minutes and
     saves; a host-side kill discards unsaved work, so the guest limit must stay lower.
  7. A release build removes the stage directory after its checkpoint is committed.
  8. The release archive ships stock upstream OpenCode binaries. They embed LGPL FFmpeg
     (ADR-009), so giving the archive to anyone else needs the owner's sign-off or a
     rebuilt no-FFmpeg library. This candidate is not distributed.
- **Evidence:** `releases/v0.1.0-alpha.1/QUALIFICATION_RESULTS.md`, `TEST_EVIDENCE.md`.
- **Consequences and reversal conditions:** Unqualified macOS builds are refused until added to
  the list with evidence. The list is compiled in, so extending it needs a new build. Reverse
  decision 3 only with a persistent indicator and a new review.
- **Status:** Accepted for the candidate; external distribution not approved.

## ADR-014 — RC2 stabilization: stage ownership, approval detection, persistent mode indicator

- **Date / owner:** 2026-11-25, Aldrin Joseph.
- **Problem and context:** Three defects survived RC1: the uninstaller deleted every
  `/private/tmp/bashwink-vm-*` directory the user owned; a security-sensitive boundary fixture
  failed intermittently with no known cause; and the execution mode was visible only as a short
  notice. RC1 also left the licensing and clean-host questions open.
- **Decisions.**
  1. **Stage ownership.** Each stage directory is registered under the creating installation's data
     directory and carries an ownership marker with the same random nonce. Cleanup
     (`bashwink sandbox stages [--purge]`, used by `uninstall.sh --purge-state`) removes a stage only
     if the registry entry parses, the path is directly under the stage root with the expected name
     shape, a real directory (never a symlink) of this user's with the recorded device and inode
     is there, the marker matches, the recorded process is gone and nothing has the disk open.
     Everything else is kept and reported. Unregistered directories (older builds, other
     installations, other tools) are never examined for deletion. The uninstaller no longer contains
     a glob delete. Negative regression tests include the old logic as a control.
  2. **Approval detection in PTY fixtures.** Permission dialogs are counted from OpenCode's own state
     events (`OSC 7501 state=blocked:kind=permission`), not from words on the screen. Root cause of the
     intermittent failure: the terminal renderer repaints only changed cells, so a second dialog
     with the same option row leaves no new "Allow once" in the byte stream, the fixture waited for
     it, never approved, and the guest's own deadline ended the session with the tool never run.
     It was a harness observation defect, not an isolation defect: no tool ran in the failing runs,
     so no isolation assertion was evaluated, and no assertion was weakened or removed.
  3. **Persistent indicator.** The evidence plugin's TUI entry claims the supported
     `home.footer` and `prompt.footer.status` slots with `[SANDBOXED VM]` or `[UNSAFE LOCAL MODE]`,
     keeping the start-up notice. Wording and the "unknown is never shown as isolated" rule live in a
     type-checked, unit-tested module; only JSX glue is untyped. No TUI fork.
  4. **Manifest.** Intentional documentation edits are recorded with
     `scripts/refresh_docs_manifest.py --write`, which updates existing entries only and prints every
     change. The strict check is unchanged.
- **Consequences:** Stages created by RC1 and earlier are unregistered, so they are never deleted
  automatically. Registration happens before anything is written to a stage.
- **Status:** Accepted.

## ADR-015 — Standard native mode is the default; sandbox mode is optional

- **Date / owner:** 2026-11-25, Aldrin Joseph (owner direction). **Supersedes** the parts of ADR-013 that made the
  VM the default and macOS the only target. ADR-013's mechanisms (qualified-host list, asset pinning, stage
  ownership from ADR-014) remain correct for the optional sandbox artifact.
- **Problem:** A mandatory VM brought platform and distribution complexity (a Linux guest image, a Swift helper,
  Apple-only virtualization) that a conventional coding CLI does not need, and blocked Windows entirely.
- **Decision.**
  1. `bashwink` runs **standard mode**: native on the host OS, permission-controlled, no VM, Docker or WSL.
  2. `bashwink --sandbox` selects the retained VM backend. It is explicit, fails closed, never falls back to
     native execution, and reports its mode accurately. It is **not** part of the standard npm package. Until it is
     separately qualified it is neither distributed nor advertised.
  3. The VM engineering (relay, stage registry, assets, harnesses, ADR-013/014) is preserved, not deleted.
- **What standard mode provides** (enforced in runtime code, not prompts): workspace trust per resolved path
  (untrusted: write, shell, network, web, sub-agent and automation denied); shell and network ask; restricted
  TaskContracts deny shell they cannot constrain; edits limited to the contract's or workspace's allowed paths;
  denials are applied after user rules and survive `--auto`; evidence on by default; the private server and plugin
  policy must be acknowledged before any prompt; a failure to establish policy stops the launch.
- **What it does not provide:** an operating-system sandbox. Approved commands run as the user and can read any file,
  use the network and read credentials in the environment. Approval prompts, trust and path checks are guard rails.
  A prompt-injected instruction the user approves runs with the user's access. Documentation and the in-TUI label
  must say so and must never use the word "sandbox" for this mode.
- **Original sandbox milestones still unfinished:** BW-031 (including Linux/Windows backends) and BW-032 (clean-host
  qualification, hosted CI, live qualification, notarization, licensing) stay `In progress`. Passing alpha with
  standard mode does not complete either.
- **Status:** Accepted. Implementation tracked in `ALPHA_RELEASE_PROGRESS.md`.

## ADR-016 — Future engine architecture (direction only; nothing here is implemented)

- **Date / owner:** 2026-11-25, Aldrin Joseph.
- **Direction:** a modular monolith of cooperating in-process engines with explicit, versioned, serializable
  contracts: Orchestration, Inference, Chat Memory, Context, Execution, Security, Evidence, Evaluation, Planning,
  Skill, Retrieval, Budget. Prefer in-process calls; allow meaningful dependencies; avoid cycles, access to another
  engine's internal state, duplicated sources of truth, hidden side effects and needless network hops. Chat Memory
  (cross-session retrieval, evidence-backed outcomes, privacy controls, invalidation) is the 2.0 flagship.
  Performance-critical parts (launcher, execution backend, process lifecycle, filesystem, evidence storage,
  retrieval, security enforcement) may migrate to Rust incrementally.
- **What the alpha preserves without building it:** today's boundaries already map to engines (policy and trust =
  Security; the evidence package = Evidence; the execution backend interface = Execution; provider/model config and
  the OpenCode runtime = Inference; the plan/contract store = Planning). Contracts that cross them stay plain JSON
  (evidence entries, task contracts, run records, provider usage records, the stage registry). Acceptance tests
  stay language-independent (PTY and process-level fixtures).
- **Explicitly not now:** the Chat Memory Engine, further engines, advanced orchestration, a Rust migration, repository
  reorganization.
- **Status:** Accepted as direction.

## ADR-017 — Clean-checkout local-engine source install & free-gateway isolation

- **Date / owner:** 2026-11-25, Bashwink maintainers.
- **Decision:** Keep `build_local_engine.py` free of download helpers (`test_local_engine_build.py`), have `fetch_native_inputs.py --prepare` prepare clean-checkout native inputs (frozen `vendor/engine` JS deps, `opencode-pty` via Cargo + Zig `0.16.0` + pinned Ghostty, FFmpeg-free `libopentui` via Zig `0.17.0`), keep Bun `1.4.4` consent alive across `build_package()` in `build_npm_package.py`, map `win32-*` to `windows-*` and detect Linux musl in `engine-manifest.ts` (`docs/superpowers/plans/2026-11-25-local-engine-implementation.md` Task 4/5), refuse missing manifests in packaged `doctor`/`main`, and enforce `OPENCODE_DISABLE_FREE_MODELS=1` across all engine spawners with recorded vendor TUI patches (`vendor/engine/UPSTREAM.json` `localPatches` 8–9) so clean first launch never selects `opencode/big-pickle` or surfaces `OpenCode Console`/`OpenCode Go`.
- **Status:** Superseded for active standalone alpha by ADR-015 / ADR-018; preserved at `e4d675111fc93906803dd638af4d36eaf6ad91f0` as rollback baseline.

## ADR-018 — Standalone Node 22+ coding alpha (`v0.2.0-alpha.1`)

- **Date / owner:** 2026-11-25, Bashwink maintainers (plan `docs/superpowers/plans/2026-11-25-bashwink-standalone-alpha.md`).
- **Decision:** Replace the wrapped OpenCode runtime with an original standalone Bashwink Node 22+ CLI (`packages/bw-cli/src/standalone/`), OpenAI-compatible chat-completions client, sequential 4-tool foreground loop (incorporating ported, tested `pendingCalls` and `stepMessages` from OpenCode `c0ad18b` MIT and Pi `b882d08` output-limit truncation handling), explicit provider-first setup before any outbound request, reused pure trust/scope/evidence/redaction modules, and decoupled chat/memory integration interfaces. Require zero Bun, Python, Rust, Zig, or upstream CLI packages to build or run.
- **Status:** Accepted and under Milestone A–F implementation (Phase 2 gate remains open until verified).

## ADR-019 — Phase 2 verification, contracts, TrustZones & redaction in standalone runtime (`v0.2.0-alpha.2`)

- **Date / owner:** 2026-11-26, Bashwink maintainers.
- **Problem:** Phase 2 (`BW-017`, `BW-018`, `BW-056`–`BW-061`, `BW-066`, `BW-067`, `BW-075`, `BW-076`, `BW-084`, `BW-020`) originally targeted the Bun/SQLite OpenCode wrapper, whereas active development is the zero-dependency standalone Node `>=22.13.0` CLI (`ADR-018`).
- **Decisions.**
  1. **Zero-dep JSON contract store (`contract-store.ts`):** Reuse `contract.ts` schema validation and `bw-evidence/src/scope.ts` policy compilation over atomic `0600` JSON files (`dataDir/contracts/<id>.r<rev>.json` + workspace-keyed `active.json`) instead of `bun:sqlite`. Enforce strict contract gate when an active contract exists or `--require-contract` is passed; preserve ad-hoc interactive coding when no contract is active.
  2. **Structural enforcement below the model:** Pre-request budget checks (`BudgetPilot` covering both main and Guardian turns, omitted `usage` estimation, elapsed-time caps, and normalized no-progress stops), `BaselineSnapshot`, `TestGuard` (setting `hardBlockedFromAuto: true` and `allowAlways: false` before `Always allow`/mode matching + post-command hash delta auditing as `unconstrained`), `ProofPack` with `seq`/`hash` linkage, deterministic `ClaimGuard` downgrade (`done_unverified` / `inconclusive`), expanded `ScopeFence` (`maxFiles`, `--flag=path`, `~/`), nonce-escaped `TrustZones` (`<trust_zone>` / `<untrusted>`), and per-instance `EvidenceRecorder.secretValues` plus recursive session/run/prompt scrubbing.
  3. **Honest platform boundary:** Advertise and verify `darwin-arm64` locally across unit, install, independence, and 12/12 real PTY adversarial scenarios. Cross-platform (`linux-x64`, `linux-arm64`, `darwin-x64`, `win32-x64`) and live paid-provider checks remain unverified/blocked locally at the Phase 2 gate.
- **Status:** Accepted and implemented (`darwin-arm64`).

## Standalone TUI presentation (2026-11-28)

Keep the ANSI transcript in terminal scrollback and reserve the bottom rows for an adaptive
composer. The footer shows the last request's estimated input relative to the runtime compaction
threshold and the last task's request count, including Guardian calls. A provider context-window
limit would require model metadata. Print chain verification from ProofPack and retain the
separate ClaimGuard status in the transcript.

Render test cards from complete Node TAP output with matching case and summary counts. Other
output uses the existing plain command preview. Show recorded compaction estimates before and
after the change. Larger completed edits use a summary row with `/diff` for details, and
approval prompts show the expanded diff.

An empty interactive session opens on a width-aware welcome view with workspace, model and trust
details. Reuse the composer so users can type immediately. The first task replaces the welcome
view with the transcript, and resuming a session with turns opens on its conversation.


## 2026-11-29 — Local semantic memory prototype

The owner requested semantic memory during Phase 3. Hybrid retrieval uses SQLite FTS5
and locally computed cosine similarity over approved, repository-scoped notes. Quantized
Xenova/all-MiniLM-L6-v2 (`751bff3`) runs through ONNX Runtime Web 1.31.1's
single-threaded WebAssembly CPU backend and Hugging Face tokenizers.js 0.2.0.
The model and runtime ship with the standalone package and inference makes no network
requests. Vectors are cached in process; SQLite FTS5 is rebuilt in memory at each search.
Semantic inference loads lazily when reviewed memories exist. Node 22.13's SQLite
has no FTS5 on the test Mac, so keyword recall uses an in-process token fallback there.
On inference failure,
keyword search continues.

On the Mac test host the package was approximately 19 MiB compressed. The model
file is 22,972,370 bytes (SHA-256 `afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1`).
A five-query exploratory comparison selected the expected note first in 5/5 cases
for semantic search and 0/5 for keyword search. These fixtures were selected to test
paraphrases, and are not a general benchmark. A same-process comparison on the same Mac using the five fixtures gave MiniLM
5/5 with 22,972,370 model bytes, 235 ms load and 174 ms for 15 sequential
inferences. Quantized BGE-small-en-v1.5 (`ea104da`) gave 5/5 with 34,014,426
model bytes, 146 ms load and 306 ms for 15 inferences using its recommended
query prefix and CLS pooling. These are single runs, not a broad ranking.
The 0.2 cosine cutoff was adjusted against these same fixtures and requires
independent calibration. BW-052 remains
in progress pending its broader benchmark and opt-in criteria. Freshness detection
is pending BW-025 and BW-070.
### 2026-12-06: standalone memory foundation (BW-021, provisional)

Use Node's built-in SQLite for an isolated local candidate store, preserving the standalone runtime's zero-dependency packaging and the planned FTS direction. Git common-directory device/inode identity groups linked worktrees and separates clones while tolerating a local rename. This identity is provisional: filesystem copying and inode reuse make it unsuitable as a durable trust boundary. Resolve that limitation before connecting the store to retrieval or treating BW-021 as complete. Candidates are neither approved nor supplied to prompts by this increment.


### 2026-12-07: memory review foundation and incomplete scans

Keep review operations internal until identity, privacy and authenticated user review are implemented. Conflicting approved values require explicit supersession; current per-row review metadata is not an immutable audit. Treat protected-file scan errors as incomplete and do not verify a run when post-edit inventory cannot be fully observed. This does not establish isolation from a malicious checker.


### 2026-12-07: review events and expiry

Schema v4 records new review events transactionally and prevents ordinary event update/deletion; this is not tamper-proof against the database owner and does not backfill prior reviews. Expiry is an explicit scoped operation until retrieval enforces it. Clear inherited Git directory environment overrides when resolving scope. Keep retrieval disconnected while durable identity is unresolved; device/inode reuse can otherwise cross repository boundaries.

### 2026-12-13: memory database path checks

Refuse a symlinked final memory directory and a symlinked, non-regular or multiply linked database before migration. Check ownership where POSIX user IDs are available and restrict the opened file before SQLite uses it. This protects against the tested preexisting link cases on macOS, not concurrent replacement by another process of the same user: SQLite reopens the path after the check. Recursive creation can follow a symlink in an ancestor; POSIX modes do not establish Windows ACL privacy. Keep the store internal until its directory trust model, durable repository identity and privacy audit are complete.

## ADR-020 — Standalone planning, Guardian and isolated delegation

**Proposed, 13 December 2026.** [Behavior and policy](HARNESS_ROADMAP.md) · [Implementation and tests](../superpowers/plans/2026-12-13-bashwink-harness.md). This records a roadmap proposal. ADR-015, ADR-018 and ADR-019 still describe the active runtime.

- Keep the model replaceable. The host owns the plan revision, capability checks, budget, execution, observations and final claim. One path covers direct calls, generated code, skill reuse and child requests.
- Require criterion-specific evidence before richer planning. The [CSV control](TEST_EVIDENCE.md#criterion-binding-probe) demonstrates why an unrelated fresh test is insufficient. Store named checks and bind them to the final snapshot.
- Show risk separately from decision and progress. Runtime denials are final. A tool-free Guardian can escalate uncertainty. High risk always requires an exact, single-use user decision. Keep all existing mode IDs and test narrower saved grants on upgrade.
- Start with one executor. After native qualification allow temporary JavaScript via the existing Node runtime and a broker that checks nested actions. Fail closed where isolation is unavailable. Keep four tools on those hosts.
- Bound the first team to two writers with separate worktrees, contexts and evidence. One coordinator reserves budgets and owns the board. A message conveys information only. Integration requires review and fresh checks.
- Keep optional functionality independently reversible. Benchmark matched workloads and models before changing defaults. Pinned upstream and licensing obligations stay in force.

The new prerequisites strengthen existing work without reassigning IDs or claiming completion. The detailed plan specifies tests for changed interfaces and gates.


### 2026-12-13: criterion evidence, planning and Guardian policy implemented locally

ADR-020 moves from proposed to implemented locally (darwin-arm64) for BW-092, BW-093 and BW-094; BW-030 remains in progress pending clean-machine qualification evidence. Manual reviews are trusted attributed observations bound to run, contract revision and final tree digest — never executed tests, never created by a model or the Guardian. The planner's approval is dispatch authority only while contract, contents and snapshot match, and never substitutes for the contract gate. Guardian policy is runtime-authoritative: the tool-free reviewer fires only on a policy `review` decision, can never grant beyond policy, and high risk always needs a fresh fingerprint-bound one-time decision. TestGuard findings and hard-blocked-from-auto command patterns force an explicit prompt (established semantics) rather than a silent refusal; only untrusted workspaces, ScopeFence/plan-scope violations, cumulative-budget exhaustion and exhausted hard budgets block without a prompt.

### 2026-12-14: verifier-only enforcement in Phase 3 (BW-062/T062-01)

The Phase 3 gate requires the verifier to prevent — not merely detect — modification of author
evidence, the frozen baseline and pinned tests. Detection shipped first (preflight plus after-the-fact
digest revalidation), and four review rounds held the gate open because digests establish that
tampering happened, never that it could not.

**Decision: option B — a narrowly scoped verifier backend under BW-030.** Comparisons run under a
Seatbelt policy that denies writes to canonicalised protected paths. Reads stay permitted; the
verifier must read both trees to compare them. Nothing here restricts network access, contains
arbitrary programs, or isolates workers — BW-031 owns that in Phase 4, and this backend is not a
substitute for it.

Three premises were measured rather than assumed:

- `/usr/bin/sandbox-exec` is deprecated but still enforces on this host. A deny profile blocks
  direct writes, descendant writes, symlink indirection and unlink, while reads and unprotected
  writes proceed normally.
- A profile naming the wrong path fails **open**: the process exits 0 and writes freely. `/tmp` is a
  symlink to `/private/tmp`, so the obvious policy is silently inert. Enforcement is therefore never
  inferred from a profile file. `probeEnforcement` runs five checks, the last of which is a negative
  control proving the probe notices an inert policy, and a hardcoded `enforced: true` fails the suite.
- A non-zero exit is not evidence of denial: a broken launcher, usage error and timeout all exit
  non-zero without enforcing. The probe's scripts self-report `DENIED`/`WROTE` and exit 0, so a
  broken launcher reads as inconclusive rather than as protection. An earlier version of this probe
  made exactly that mistake and a mutation test found it.

**Support is limited and recorded as such.** Enforcement is proven on darwin-arm64 only. Linux
(`bwrap`) is unverified and Windows has no in-box equivalent; both are to be reported unsupported
rather than widened silently. Dependence on a deprecated launcher is accepted for the v0.2 gate with
migration treated as a Phase 4 item, and a clean-machine run is still required before BW-062 can be
called done. This decision does not authorize Phase 4.
