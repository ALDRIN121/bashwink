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
