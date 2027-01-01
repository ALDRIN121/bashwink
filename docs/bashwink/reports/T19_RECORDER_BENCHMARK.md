# T19 evidence-recorder append benchmark (measurement only)

Date: 2026-12-16 · Host: macOS (`darwin`) · Node `v22.13.0` · production `EvidenceRecorder` JSONL path.

Workload: 25 sequential 1,000-character events after histories of 0, 1,000, 5,000 and 10,000 entries (`historyAfterSeed` is the count before the 25 measured appends). Command:

```sh
node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/standalone/bench-evidence.mjs
```

Second run (also added uncontended lock acquire/release and complete `verify()` timing):

| entries before measured appends | cold-open ms | median append ms | p95 append ms | lock release ms (uncontended) | complete verify ms | file size before (bytes) |
|---:|---:|---:|---:|---:|---:|---:|
| 0 | 3.84 | 3.89 | 5.62 | 5.25 | 1.07 (25 entries) | 0 |
| 975 | 28.66 | 7.88 | 9.04 | 4.68 | 20.51 (1,000 entries) | 1,289,707 |
| 4,975 | 50.39 | 10.88 | 11.22 | 4.50 | 53.53 (5,000 entries) | 6,589,658 |
| 9,975 | 98.03 | 17.21 | 18.08 | 4.25 | 96.36 (10,000 entries) | 13,214,658 |

First run (same host/workload, before adding lock/verify columns): median append 5.04 / 8.48 / 10.97 / 17.97 ms; p95 6.10 / 9.07 / 11.11 / 18.24 ms; cold open 5.76 / 37.43 / 49.20 / 100.61 ms. Complete verification scales linearly with history (~9.6 µs/entry at 10k); locking is uncontended here and is not a contention measurement.

Observation: append time rises with history length because the current recorder re-hashes the shared file before and after extension (~2× file bytes read per append; inferred bytes read column in the JSON output). Cold reopen also verifies the existing log.

## T19 status

- Measurement item (1) partly covered by this legacy-path probe: cold open, uncontended lock acquire/release, active append and complete verification are measured; contended lock wait, sealing and proof export are not separately profiled yet.
- Items 2–4 (bounded per-run/per-actor segments, head/descriptor rotation and recovery, integrity constraint) are **not implemented**. Under the plan's integrity constraint the optimized segmented writer stays disabled until equivalent historical-mutation detection is demonstrated or a changed guarantee is explicitly accepted.
- No ledger format or integrity contract was changed. These numbers are local observations, not service-level guarantees, and cannot be compared directly with the kit's Linux/Node 22.24 numbers.

## R10 decision — five-run host benchmark + deferral (2026-12-17)

Host: `darwin-arm64`, Node v22.13.0, n=10,000 events (13,998,894 bytes ledger).
Five independent runs of the follow-up kit recorder benchmark:

| Run | open p50 (ms) | append p50 (ms) | append p95 (ms) | verify (ms) | verified entries |
|---|---|---|---|---|---|
| 1 | 95.8 | 18.62 | 19.17 | 88.0 | 10,025 |
| 2 | 96.5 | 18.56 | 19.41 | 104.4 | 10,025 |
| 3 | 94.0 | 18.21 | 18.99 | 86.7 | 10,025 |
| 4 | 94.3 | 18.61 | 19.07 | 90.3 | 10,025 |
| 5 | 96.1 | 18.35 | 19.10 | 89.8 | 10,025 |

Median append p50 **18.56 ms**, median open p50 95.8 ms, median verify 89.8 ms.
Verify counts are identical in every run (25 / 1,025 / 5,025 / 10,025 as the
workload grows), which is the integrity invariant the decision below protects.

**Decision: segments-v2 stays deferred; no recorder format change in this
pass.** The full-hash validation on append and verify is the property that
detects edits to an already-closed prefix; a rolling-hash segment writer cannot
provide that without a protected append-only backing store (the constraint
recorded in T19 status above). The measured cost (≈18.6 ms per append at 10k
events, ≈90 ms verify) is acceptable for the single-operator alpha; the
deferral is explicit and revisited only when either (a) a protected backing
store exists, or (b) the measured append cost exceeds the interactive budget
on the reference host. Re-run this benchmark before changing the decision.

## Remeasured at `fed1911` (2027-01-02)

`4ec71f8` changed the append path: after writing, only the new line is hashed, not the whole log. Same kit
benchmark, host and Node version (v22.13.0) as the five-run table above, n=10,000, with nothing else running:

| Run | open p50 (ms) | append p50 (ms) | append p95 (ms) | verify (ms) | verified entries |
|---|---|---|---|---|---|
| 1 | 95.3 | 12.24 | 13.21 | 85.3 | 10,025 |
| 2 | 93.2 | 12.30 | 13.09 | 83.8 | 10,025 |
| 3 | 94.9 | 12.05 | 12.99 | 84.7 | 10,025 |
| 4 | 94.6 | 12.05 | 13.19 | 84.6 | 10,025 |
| 5 | 95.2 | 12.05 | 13.05 | 85.0 | 10,025 |

Median append p50 is **12.05 ms** (was 18.56). The check before each append still reads the whole log, so the
cost still grows with its length. The deferral decision stands.
