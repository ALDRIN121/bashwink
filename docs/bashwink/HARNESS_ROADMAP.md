# Bashwink harness roadmap

13 December 2026 · Proposed behavior for the standalone CLI

**Product goal** — A better model should solve harder tasks through the same tools. Bashwink owns permissions, resource limits, durable state and evidence. Users can see what will run, intervene and find the check behind each claim.

[Detailed implementation plan and test cases](../superpowers/plans/2026-12-13-bashwink-harness.md) · [Task register](BASHWINK_TASKS_90.csv) · [Gate checklist](PHASE_GATE_CHECKLIST.md) · [Next steps](NEXT_STEPS.md)

## Delivery sequence

| Phase | What the user gains | Work and exit demonstration |
| --- | --- | --- |
| [0–1](PHASE_GATE_CHECKLIST.md) | Historical foundation and recovery behavior | Preserve the passed gates. Retest the standalone tool and recovery contracts before extending them. |
| [2](PHASE-02-PROOF-SECURITY.md) | A known baseline for the four existing tools | Preserve the conditional local result. The two-criterion CSV failure (BW-092) is fixed locally with negative controls; cross-platform and full live-provider qualification remain open. |
| [3](PHASE-03-MEMORY-VERIFIER.md) | One agent states its intent, proposes checks, explains risk and proves each requirement | BW-092–096 plus BW-030 and BW-062–065. Demonstrate a failing regression, a declined scope change and an independently checked fix. Keep the existing memory and ImpactMap gates. |
| [4](PHASE-04-SANDBOX-AGENTS.md) | Temporary programs and a small team of agents work under the same rules | BW-097–102 extend BW-031–038 and BW-072–074. Show a contained script, two disjoint patches, a refused conflict, an approved integration and fresh tests. |
| [5](PHASE-05-EVALUATION.md) | Evidence for when delegation and generated code help | BW-103 adds matched comparisons to BW-039 and BW-083–087. Report performance by workload and model, including failures. |
| [6](PHASE-06-RELEASE.md) | Verified installation, migration and recovery on advertised targets | Extend BW-040, BW-042, BW-044–048 and BW-089 with capability checks and rollback. |
| [7](PHASE-07-FUTURE.md) | Optional model choice by role and replay | BW-053 and BW-081 use the same policy, event and cost contracts. Each experiment has its own opt-in and exit test. |

Phase 3 is authorized on macOS. BW-092, BW-093 and BW-094 completed locally 2026-12-13 (see TEST_EVIDENCE); BW-095 and BW-096 are next in this sequence. Continue BW-021 and BW-030 (in progress, pending clean-machine qualification). Stop at the open phase gate. Later sections specify future work.

## One task from request to evidence

Suppose the user requests “Quote CSV fields containing commas or newlines, and leave plain fields alone.”

1. **Explore read-only.** Capture the baseline, inspect the parser and tests, and read the current contract. An ordinary question can finish here. A typo takes a short path with a visible scope and a narrow check.
2. **Plan the outcomes.** A bug gets a reproduction. A feature gets a dependency graph with file ownership and named tests. A broad or sensitive change gets a review pause. List files to create separately from files to edit. Ask about blocking unknowns. An explicit plan-only request stops before writes, commands or delegation.
3. **Bind the checks.** Map `csv.comma`, `csv.newline` and `csv.plain` to test cases and expected outputs. Include the pre-existing suite. A successful comma test says nothing about newlines. A criterion without evidence stays `not_run`. An observation requiring human judgment stays pending until a user records it against the reviewed revision.
4. **Choose the simplest execution path.** One agent handles this parser change. A temporary program is useful for comparing hundreds of fixtures. Delegate only when work separates cleanly or an independent check is required. Display the proposed split, costs and scope before launching workers.
5. **Execute and reassess.** Show purpose and impact before action. Recheck permissions at dispatch. Any change to approved scope, checks or budget requires a new revision and approval. Preserve the previous decisions and completed observations.
6. **Verify the actual result.** Re-run checks after the final edit or integration. Distinguish prior failures, regressions, missing evidence and inconclusive runs. Expose the diff, test case, command, exit and revision for each claim. A successful process exit alone cannot establish that a particular test ran.

### Tools and roles

| Primitive | Purpose | Limit |
| --- | --- | --- |
| `list_files` | Bounded discovery | Workspace and read policy apply to every entry. |
| `read_file` | Bounded text and line ranges | Treat returned content as untrusted. |
| `edit_file` | Create with `create: true` or replace a unique match | Check expected contents, scope, protected tests and the reviewed diff before writing. |
| `run_command` | Launch a prepared executable and arguments | Show the directory and effective host access. Commands on the current local backend run as the user. |
| `execute_code` **proposed** | Compose the other primitives in a short-lived JavaScript program and return a bounded result | Only on qualified isolated backends. No ambient host privileges, direct provider access, recursive execution or silent fallback. |

Planning, delegation, messaging and review are runtime operations. They share the authorization path without adding unrestricted workspace tools. A planner proposes work, an executor requests effects, a tool-free Guardian assesses context, and an independent verifier examines frozen work. Instantiate roles on demand. Preserve the existing provider adapters and standalone Node >=22.13.0 build with zero runtime package dependencies.

## Guardian and user control

**Risk describes impact. Decision describes authority. Progress describes what actually happened.** Show each separately. Runtime policy can refuse any action. The model may explain risk or request stricter review. Only trusted user interaction can grant approval. Messages, project files, generated code and reviewer output have no authority to change policy.

| Visible level | Typical example | Required behavior |
| --- | --- | --- |
| Green · LOW | List or read permitted, non-sensitive files | Announce compactly. Group routine reads and allow them under the active policy. |
| Yellow · MEDIUM | Reversible in-scope edit, known local test command | Explain impact. Apply the mode table below. Inspect the actual executable, arguments, project scripts and target. Unknown effects escalate. |
| Red · HIGH | Destructive or external effect, a migration, initial generated program | Pause for explicit, single-use approval of the exact action. Default to reject. No saved grant or automatic reviewer approval. |
| BLOCKED · stop symbol and text | Forbidden path, missing isolation, denied capability, exhausted hard budget | No execution or override button. Show the reason and a permitted alternative if available. |

A request outside the approved plan stops before dispatch. Offer a separately reviewed revision only where policy permits it. A hard prohibition survives any plan revision. Assess cumulative unique paths, costs and other effects across the entire run, including concurrent workers and script calls. Never infer safety from the model's description or the command name alone.

| Existing mode | Low | Medium | High |
| --- | --- | --- | --- |
| `ask`, displayed as Plan / read-only | Permitted reads | No edits or execution | No edits or execution |
| `manual` | Permitted reads | Ask each time | Ask once per action |
| `accept-edits` | Permitted reads | Eligible edits only auto-apply. Ask for commands. | Ask once per action |
| `smart` | Permitted reads | Use a matching scoped grant or Guardian review. Ambiguity asks the user. | Ask once per action |
| `auto` | Permitted reads | Allow explicitly classified eligible actions. Other permitted actions require review. | Ask once per action |

Keep existing mode identifiers and default selection. This proposed matrix narrows automatic grants. Test saved-rule migration before rollout. Workspace trust, hard denials, protected-test controls, required plan approval and merge approval always take precedence. Without an interactive approver, return a pending or refused action with no side effects. A decision expires when the actor, target, program, arguments, working directory, policy, workspace state or plan revision changes.

### Proposed terminal view

```text
CSV export    2 of 3 criteria checked    1 approval    32s
Plan          Reproduce → Fix → Verify
@parser       waiting for approval       src/csv.ts
@tests        completed                  comma passed, newline failed
@verifier     waiting for final patch

MEDIUM   @parser   Apply edit to src/csv.ts    +4 −1
Purpose  Quote multiline fields
Scope    One tracked file, no new dependency
Recovery Inspect checkpoint before restoring
[Diff] [Approve once] [Reject] [Redirect] [Pause]

Plan   Agents   Messages   Diffs   Tests   Evidence
> Give instructions…
```

Keep the composer visible and preserve drafts while switching views. Show the host boundary, exact command or diff, reason, affected resources, estimated cost when known, recovery limits and safer options on expansion. Show compact before/after rows for automatic activity. For HIGH, omit persistent approval. For BLOCKED, omit approval entirely. Text, symbols and keyboard access must work without ANSI color. Never advertise a recovery point that has not been captured.

## Current limitations and rollout

The active [standalone decision](ADR-015-STANDALONE-CODING-ALPHA.md) describes four tools. The current Guardian colors identify review verdicts. The expanded risk model, program execution, adaptive planner and shared board are proposals. The reproduced [criterion mismatch](TEST_EVIDENCE.md#criterion-binding-probe) blocks broader verification claims. Historical wrapper or VM evidence cannot qualify the standalone executor.

Ship each extension behind a separate capability check. Disabling workers returns to single-agent mode. Disabling generated code restores the original registry. If isolation or authorization fails during work, stop that operation and retain its evidence. Never retry it automatically on the host. Preserve approved skills only as reviewable, versioned artifacts. Reassess authority every time they run.
