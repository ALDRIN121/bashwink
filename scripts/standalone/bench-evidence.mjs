#!/usr/bin/env node
/**
 * T19 measurement: production EvidenceRecorder JSONL path, 25 sequential
 * 1,000-character events after histories of 0, 1,000, 5,000 and 10,000
 * entries. Reports append median/p95, cold-open resume time, resulting file
 * size and bytes-read-per-append (current append path re-hashes the shared file
 * before and after extending it, so observed read volume is ~2x file size).
 *
 * This only profiles the existing path; it makes no change to the ledger
 * format or integrity contract.
 */
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { EvidenceRecorder, verify } from "../../packages/bw-evidence/src/recorder.ts";
import { acquireFileLock } from "../../packages/bw-evidence/src/file-lock.ts";

const SIZES = [0, 1000, 5000, 10000];
const MEASURED = 25;
const NOTE_LENGTH = 1000;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1];
}

function run(size) {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-t19-bench-"));
  try {
    const seed = size - MEASURED > 0 ? size - MEASURED : 0;
    const seedRecorder = new EvidenceRecorder({ directory: dir });
    for (let i = 0; i < seed; i += 1) {
      seedRecorder.recordTool(
        "after",
        { id: `seed-${i}`, tool: "benchmark", sessionID: "t19" },
        { status: "completed", note: "s".repeat(NOTE_LENGTH) },
      );
    }
    const openStart = performance.now();
    const recorder = new EvidenceRecorder({ directory: dir });
    const coldOpenMs = performance.now() - openStart;
    const evidencePath = path.join(dir, "evidence.jsonl");
    const lockStart = performance.now();
    const lockProbe = acquireFileLock(`${evidencePath}.bench-lock`, { timeoutMs: 5000 });
    lockProbe.release();
    const lockAcquireReleaseMs = performance.now() - lockStart;
    const before = existsSync(evidencePath) ? statSync(evidencePath).size : 0;
    const times = [];
    for (let i = 0; i < MEASURED; i += 1) {
      const start = performance.now();
      recorder.recordTool(
        "after",
        { id: `measure-${i}`, tool: "benchmark", sessionID: "t19" },
        { status: "completed", note: "m".repeat(NOTE_LENGTH) },
      );
      times.push(performance.now() - start);
    }
    const after = statSync(evidencePath).size;
    const verifyStart = performance.now();
    const verified = verify(evidencePath);
    const completeVerifyMs = performance.now() - verifyStart;
    return {
      historyAfterSeed: seed,
      measuredAppends: MEASURED,
      coldOpenMs: Number(coldOpenMs.toFixed(2)),
      medianAppendMs: Number(median(times).toFixed(2)),
      p95AppendMs: Number(p95(times).toFixed(2)),
      minAppendMs: Number(Math.min(...times).toFixed(2)),
      maxAppendMs: Number(Math.max(...times).toFixed(2)),
      fileSizeBytesBefore: before,
      fileSizeBytesAfter: after,
      lockAcquireReleaseMs: Number(lockAcquireReleaseMs.toFixed(3)),
      completeVerifyMs: Number(completeVerifyMs.toFixed(2)),
      completeVerifyOk: verified.ok,
      completeVerifyEntries: verified.entries,
      // Current path hashes the whole shared file pre-check and post-append.
      inferredBytesReadPerAppend: before,
      node: process.version,
      platform: process.platform,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const results = SIZES.map((size) => run(size));
console.log(JSON.stringify({ t19LegacyProbe: results }, null, 2));
