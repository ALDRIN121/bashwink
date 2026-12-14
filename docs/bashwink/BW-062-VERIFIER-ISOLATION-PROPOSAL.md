# BW-062 / T062-01 — verifier isolation: the contradiction and the options

**Status:** proposal for reviewer ruling. Not implemented.
**Date:** 2026-12-14
**Branch:** `phase3-audit-fixes-2026-12-14`, from `c0abd24`.
**Reviewer finding:** R3-001, priority P0, unresolved across rounds 1–4.
**Phase 3 gate:** OPEN on this item alone in the isolation dimension.

---

## 1. The two documents disagree

The gate criterion and the plan's task wording do not say the same thing:

**`PHASE_GATE_CHECKLIST.md`, Phase 3:**
> Verifier cannot **silently** modify author evidence or protected baseline.

**`docs/superpowers/plans/2026-12-13-bashwink-harness.md:233`, T062-01:**
> T062-01 must demonstrate that attempts to alter author evidence or protected tests **fail**.

"Silently modify" is satisfied by **detection**: tamper, then re-hash and refuse to issue a verdict.
"Attempts fail" requires **prevention**: the write does not happen.

The implementation currently detects. Digests are captured before and after, protected artefacts are
re-hashed, and a mismatch refuses verification. That satisfies the gate checklist's wording and does
not satisfy the plan's. Round 4 held the gate open on the stricter reading, which is the correct
reading of the plan.

The plan also supplies its own escape hatch — "If separation cannot be enforced, report the
limitation and keep the gate open" — while placing the enforcement in **BW-031, a Phase 4 task**.
The same paragraph says the restricted backend is "supplied under BW-030", which is Phase 3. So the
plan simultaneously requires Phase 3 to demonstrate prevention, provides the mechanism in Phase 4,
and forbids closing the gate without it.

That is the deadlock. It is a defect in the plan, not in the implementation.

---

## 2. Prevention is available on macOS today — measured

The open question was whether an enforcing backend is reachable at all, given the repo's own
BW-031/BW-032 record marks `/usr/bin/sandbox-exec` deprecated. Deprecation is not removal, so it was
tested rather than assumed. macOS 27.0.1, arm64, absolute paths under `/private/tmp`:

| Control | Command outcome | Evidence |
| --- | --- | --- |
| Write to protected file | `Operation not permitted` | file unchanged |
| Child process inherits restriction | `Operation not permitted` | file unchanged |
| Symlink indirection to protected file | `Operation not permitted` | file unchanged |
| `rm` the protected file | `Operation not permitted` | file still exists |
| Read the protected file | succeeds, prints content | reads unaffected |
| Write to an unprotected sibling | succeeds | no over-restriction |

**Seatbelt still enforces.** A verifier-only restricted backend is feasible in Phase 3; it is not a
Phase 4 worker-isolation project. The reviewer's R3-001 instruction — "implement the Phase 3
restricted checker needed for T062-01 without starting general Phase 4 worker work" — is achievable
as written.

### 2.1 A misconfigured profile fails **open**, silently

The first attempt in this investigation used the literal path `/tmp/bw-sb/author-evidence.txt`. It
did not block the write. It exited `0`, printed no error, and the file was **tampered**. `/tmp` is a
symlink to `/private/tmp`, so the literal never matched and the profile simply did not apply.

This is the single most important engineering constraint on the fix:

> A Seatbelt profile that names the wrong path does not fail closed. It yields a normal, successful,
> unprotected process with exit code 0.

Therefore an implementation may not treat "the profile loaded" as "the verifier is restricted". Every
enforcing backend must carry a **positive denial control executed at runtime** — attempt the
protected write, require `EPERM`, and refuse to issue any verification verdict if the attempt
succeeds. That control is the evidence, not the profile file.

---

## 3. Options

### A — Defer T062-01 to Phase 4

Amend the Phase 3 plan and gate: T062-01 moves to Phase 4 alongside BW-031; Phase 3 closes on
detection only, with the limitation recorded.

- **Cost:** near zero — three documents.
- **Gives up:** the v0.2 gate ships claiming independent QA that a hostile verifier can defeat. The
  published claim would have to be softened to "detects tampering", which contradicts the product's
  evidence-integrity premise.
- **Ruling:** this is the only option that lets Phase 3 close without new code.

### B — Implement the verifier-only restricted backend in Phase 3

A profile generator plus a spawn wrapper, applied **only** to the verifier process: deny writes to
the author's evidence directory and to protected baseline artefacts, allow everything else. No
general worker isolation, no arbitrary-program containment — that stays Phase 4.

- **Cost:** moderate. Profile construction, absolute-path canonicalisation, runtime denial control,
  refusal wiring into the verifier, and tests for each control in §2.
- **Platforms:** macOS enforcing and proven. Linux would need `bwrap` and is **not** verified here.
  Windows has no in-box equivalent; the repo already treats Windows TUI as unqualified, so the
  criterion would be recorded as met on darwin-arm64 only, with the other platforms named unsupported.
- **Risk:** depends on a deprecated binary. It works today and is the only in-box mechanism available;
  relying on it should be recorded as a known platform risk with a Phase 4 migration path.

### C — Narrow the criterion to the gate's own wording

Restate T062-01 as the gate checklist already words it — the verifier cannot **silently** modify —
and move "cannot modify" to Phase 4. Detection plus recorded limitation closes Phase 3.

- **Cost:** documentation only.
- **Honest?** Yes, if written plainly: the answer becomes "tampering is detected and refused, not
  prevented, on the local backend". It is a weaker product claim than B and a stronger one than A,
  because it states the actual property.
- **Ruling:** requires the reviewer to accept that the gate checklist's wording governs, not the
  plan's.

---

## 4. Recommendation

**B, with C's wording discipline.** Implement the verifier-only restricted backend — it is proven
feasible on this host, it is the reviewer's own instruction, and it makes the strongest true claim.
Where enforcement is unavailable (Linux unverified, Windows absent), record the platform as
unsupported rather than silently widening the claim.

Option A should be rejected: it closes a gate by removing the requirement the gate exists to enforce.

Option C alone is defensible only if the product is willing to say "detected, not prevented" in the
same breath as every other verification claim. That is a product decision, not an engineering one.

---

## 5. What the reviewer needs to rule on

1. Does the **gate checklist's** "silently" wording govern, or the **plan's** "attempts fail"?
2. If "attempts fail": is a **darwin-arm64-only** enforcement acceptable evidence for T062-01, with
   Linux and Windows named unsupported, given the plan's separate statement that cross-platform
   qualification remains open?
3. Is dependence on a deprecated `/usr/bin/sandbox-exec` acceptable for v0.2, with migration recorded
   as a Phase 4 item?
4. Given §2.1, does the reviewer accept a **runtime denial control** as the evidence of enforcement —
   the verifier attempting the protected write and requiring `EPERM` — rather than the presence of a
   profile file?

Until those are answered, the gate stays OPEN and no merge is performed.
