# Bashwink — Canonical Project Documentation

**Current direction** — [Standalone Node CLI](ADR-015-STANDALONE-CODING-ALPHA.md), updated 13 December 2026. Phase 0 and Phase 1 passed on the earlier foundation. Phase 2 has a conditional local pass with external qualification outstanding. Phase 3 is active on macOS. See the [current status](IMPLEMENTATION_STATUS.md) and [open gates](PHASE_GATE_CHECKLIST.md).

**New roadmap** — [Product behavior and Guardian policy](HARNESS_ROADMAP.md) · [Implementation steps and test cases](../superpowers/plans/2026-12-13-bashwink-harness.md) · [First regression to fix](TEST_EVIDENCE.md#criterion-binding-probe)

The [task register](BASHWINK_TASKS_90.csv) is authoritative for IDs, dependencies and status. The historical filename is retained. BW-092–103 extend the register; BW-092, BW-093 and BW-094 are Done locally (2026-12-13), the rest proposed, with original work tracked under its existing IDs.

## Start here

1. Read `AGENTS.md` at the repository root and `AGENT_WORKFLOW.md` and `BASHWINK_MASTER_AGENT_PROMPT.md` here.
2. Read `BASHWINK_PHASE_BY_PHASE_TASK_PLAN.md` and `PHASE_GATE_CHECKLIST.md`.
3. Check `BASHWINK_TASKS_90.csv`, `IMPLEMENTATION_STATUS.md`, and `NEXT_STEPS.md`.
4. Read the specific `PHASE-XX-*.md` document, relevant harness test cards and original technical requirements.
5. For architecture decisions, consult `DECISIONS.md`, `ADR-015-STANDALONE-CODING-ALPHA.md` and the historical `UPSTREAM_BASELINE.md`.

## Documentation catalog

| Category | Files | Purpose |
| --- | --- | --- |
| Primary execution | `BASHWINK_PHASE_BY_PHASE_TASK_PLAN.md`, `BASHWINK_TASKS_90.csv` | Phase ordering and canonical task register |
| Phase plans | `PHASE-00-FOUNDATION.md` through `PHASE-07-FUTURE.md` | Per-phase task instructions and gates |
| Execution security | [BW-030 backend design](BW-030_EXECUTION_BACKEND_DESIGN.md), [BW-031 feasibility](BW-031-SANDBOX-PROPOSAL.md), [BW-032 qualification](BW-032_PLATFORM_QUALIFICATION.md) | Docker-free native roadmap and platform evidence requirements |
| Release controls | `PHASE_GATE_CHECKLIST.md` | Evidence-required exit criteria |
| Baseline specification | `BASHWINK_PRODUCT_REQUIREMENTS.md`, `IMPLEMENTATION_BACKLOG.md`, `BASHWINK_FULL_PLAN.md` | Original 49 requirements and 54 tasks |
| Architecture | `ADR-001`…`ADR-010`, `DECISIONS.md`, `UPSTREAM_BASELINE.md` | Fork strategy, distribution and evidence-health decisions |
| Harness extension | [Roadmap](HARNESS_ROADMAP.md) and [implementation tests](../superpowers/plans/2026-12-13-bashwink-harness.md) | Twelve v3 tasks, extended phase gates and regression cases |
| V2 additions | `BASHWINK_V2_PRD_ADDENDUM.md`, `BASHWINK_V2_FEATURE_BACKLOG.md` | Added 34 requirements and 36 tasks |
| Research | `COMPETITIVE_GAP_RESEARCH.md`, `EXPERIMENTS_AND_EVALUATIONS.md` | Competitor analysis and test design |
| Combined reading | `BASHWINK_V2_INTEGRATED_PLAN.md` | Consolidated context; do not treat as a separate task register |
| Agent operation | `AGENT_WORKFLOW.md`, `BASHWINK_MASTER_AGENT_PROMPT.md`, root `AGENTS.md` | Safe agent execution rules |
| Human contribution | root `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md` | Claim an issue, local gates, PR evidence requirements |
| Progress | [`CURRENT_STATUS.md`](CURRENT_STATUS.md) for where things stand now; `IMPLEMENTATION_STATUS.md`, `TEST_EVIDENCE.md`, `NEXT_STEPS.md` | Current state, reproducible test evidence, next eligible tasks |
| Execution foundation | `BW-018_IMPLEMENTATION_REPORT.md`, `BW-030_EXECUTION_BACKEND_DESIGN.md` | Local execution controls, lifecycle, and gaps |
| Handoff audit | `CURRENT_STATE_REVIEW.md`, `INTERNAL_ALPHA_READINESS.md`, `CI_BASELINE_RECONCILIATION.md`, `BW-031_IMPLEMENTATION_PLAN.md` | Verified baseline, release decision and reviewed isolation plan |
| Deliverable copies | `reports/` | Historical Word copies and research report. Use the Markdown roadmap for current planning. |
| Audit tooling | `AUDIT_REPORT.md`, `PACKAGE_MANIFEST.json`, `scripts/verify_bashwink_docs.py` at repo root | Integrity and completeness checks |

## Conflict precedence

Where documents disagree, prefer: **observed source/tests and security constraints** → **accepted architecture decisions** → **canonical task CSV and phase gates** → **latest v2 requirement addendum** → **initial PRD/backlog** → **combined prose reports**. Keep original task IDs; document revisions instead of silently rewriting historic plans. Phase placement in the canonical CSV supersedes earlier release labels in initial backlogs.

## Proposed roadmap

| Phase | Theme | Task count |
| --- | --- | ---: |
| P0 | Foundation | 9 |
| P1 | CLI core | 10 |
| P2 | Verification and security | 16 |
| P3 | Memory, adaptive planning, Guardian and independent QA | 24 |
| P4 | Isolation, generated programs and agent coordination | 19 |
| P5 | Matched model and harness evaluations | 9 |
| P6 | Release | 9 |
| P7 | Future integrations | 7 |
| **Total** | | **103** |

The manifest tracks the current documentation snapshot. Its hashes are checked by
`python3 scripts/verify_bashwink_docs.py --check-manifest`.

## Local verification and unpacking

From the existing `bashwink/` directory, **preview ZIP entries** before extracting; avoid overwriting code or existing agent instructions:

```bash
unzip -l BASHWINK_DOCS_COMPLETE_AUDITED.zip
unzip -n BASHWINK_DOCS_COMPLETE_AUDITED.zip
python3 scripts/verify_bashwink_docs.py
```

Place the ZIP into the `bashwink/` directory before running those commands. `unzip -n` preserves existing names but may leave old documents in place: manually compare and reconcile any skipped files. Do not rely on this bundle to confirm what is actually installed in your local repo.

**Do not copy the `docs/bashwink/` directory *inside itself*.** Extract this archive at the existing repository root, as its paths already begin with `docs/bashwink/`.
