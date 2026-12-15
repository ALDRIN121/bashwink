/**
 * BW-062 / T062-01 — verifier-only restriction, observed rather than assumed.
 *
 * Every assertion here is made against what a spawned process actually did. A test that inspected
 * the profile text would pass over an inert policy: `/tmp` is a symlink to `/private/tmp` on macOS,
 * so a policy naming the symlinked path is silently ignored and the write succeeds. That failure
 * mode is why `probeEnforcement` runs a negative control, and why the first test below asserts the
 * probe can detect a mismatched policy at all.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { symlinkSync } from "node:fs"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  buildPolicy,
  canonicalPolicyPath,
  confinedCommand,
  probeEnforcement,
  verifyPolicyTargets,
} from "../../src/standalone/verifier-sandbox.ts"

function scratch(): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), "bw-sandbox-test-")))
}

test(
  "the probe reports enforcement with all five checks passing",
  { skip: process.platform !== "darwin" },
  () => {
    const dir = scratch()
    try {
      const protectedFile = path.join(dir, "evidence.jsonl")
      writeFileSync(protectedFile, "original\n")
      const evidence = probeEnforcement([protectedFile])

      assert.equal(evidence.enforced, true, `expected enforcement, got ${evidence.reason}`)
      assert.equal(evidence.reason, "enforced")
      assert.equal(evidence.mechanism, "seatbelt-file-write-deny")
      assert.equal(evidence.checks.length, 5)
      for (const check of evidence.checks as ReadonlyArray<{
        name: string
        ok: boolean
        detail: string
      }>) {
        assert.equal(check.ok, true, `${check.name} failed: ${check.detail}`)
      }
      // The negative control must be present and passing, or the probe proves nothing.
      assert.ok(evidence.checks.some((c) => c.name === "negative-control-detects-mismatch" && c.ok))
      assert.notEqual(evidence.policyDigest, "")
      // The fixture must be untouched: the probe protects real evidence by never aiming at it.
      assert.equal(readFileSync(protectedFile, "utf8"), "original\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test("a protected path is confined for the comparison command itself", () => {
  const dir = scratch()
  try {
    const protectedFile = path.join(dir, "evidence.jsonl")
    writeFileSync(protectedFile, "original\n")
    const policyPath = path.join(dir, "policy.sb")
    writeFileSync(policyPath, buildPolicy([canonicalPolicyPath(protectedFile).path]))

    const confined = confinedCommand(
      {
        command: "/bin/sh",
        resolvedExecutable: "/bin/sh",
        args: ["-c", `echo tampered > ${JSON.stringify(protectedFile)}`],
        cwd: dir,
        isWindowsCmdShim: false,
      },
      policyPath,
    )

    assert.equal(confined.resolvedExecutable, "/usr/bin/sandbox-exec")
    assert.deepEqual(confined.args.slice(0, 2), [
      "-p",
      buildPolicy([canonicalPolicyPath(protectedFile).path]),
    ])
    assert.equal(confined.cwd, dir, "the working directory must be preserved")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  "the probe reports failure when the policy is inert",
  { skip: process.platform !== "darwin" },
  () => {
    // The mutation that matters: a launcher that ignores the profile (`/bin/sh` accepting `-f` and
    // discarding it) leaves the write unblocked. The probe must say so rather than return `enforced`.
    // Without this test, `enforced: true` hardcoded would pass every other assertion here.
    const dir = scratch()
    try {
      const protectedFile = path.join(dir, "evidence.jsonl")
      writeFileSync(protectedFile, "original\n")

      const evidence = probeEnforcement([protectedFile], { launcher: "/bin/sh" })
      assert.equal(evidence.enforced, false, "an inert policy must never be reported as enforced")
      assert.equal(evidence.reason, "denial-not-observed")
      const direct = evidence.checks.find((c) => c.name === "direct-write-denied")
      assert.equal(direct?.ok, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  "the probe refuses an absent launcher and a non-macOS host",
  { skip: process.platform !== "darwin" },
  () => {
    const dir = scratch()
    try {
      const protectedFile = path.join(dir, "evidence.jsonl")
      writeFileSync(protectedFile, "original\n")

      const missing = probeEnforcement([protectedFile], { launcher: "/nonexistent/sandbox-exec" })
      assert.equal(missing.enforced, false)
      assert.equal(missing.reason, "launcher-missing")

      const linux = probeEnforcement([protectedFile], { forcePlatform: "linux" })
      assert.equal(linux.enforced, false)
      assert.equal(linux.reason, "unsupported-platform")
      // Other platforms must not be silently claimed as protected.
      assert.equal(linux.checks.length, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test(
  "the negative control fails when it can no longer distinguish",
  { skip: process.platform !== "darwin" },
  () => {
    // The negative control is only worth having if it can fail. Point its "mismatched" policy at the
    // real fixture, so the policy enforces and the control's premise is gone: the probe must refuse
    // to certify rather than keep reporting success.
    const dir = scratch()
    try {
      const protectedFile = path.join(dir, "evidence.jsonl")
      writeFileSync(protectedFile, "original\n")

      const evidence = probeEnforcement([protectedFile], { negativeControlUsesRealPath: true })
      assert.equal(evidence.enforced, false)
      assert.equal(evidence.reason, "probe-cannot-detect-mismatch")
      const control = evidence.checks.find((c) => c.name === "negative-control-detects-mismatch")
      assert.equal(control?.ok, false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test("a mismatched policy really does fail open", { skip: process.platform !== "darwin" }, () => {
  // The documented hazard, reproduced: naming the wrong path yields an inert policy and a
  // successful write. If this ever starts being blocked, the negative control is unnecessary —
  // but it is not, so `probeEnforcement` keeps it.
  const dir = scratch()
  try {
    const protectedFile = path.join(dir, "evidence.jsonl")
    writeFileSync(protectedFile, "original\n")
    const policyPath = path.join(dir, "wrong.sb")
    writeFileSync(policyPath, buildPolicy([path.join(dir, "not-the-file.jsonl")]))

    spawnSync(
      "/usr/bin/sandbox-exec",
      ["-f", policyPath, "/bin/sh", "-c", `echo x > ${JSON.stringify(protectedFile)}`],
      {
        encoding: "utf8",
      },
    )
    assert.equal(
      readFileSync(protectedFile, "utf8"),
      "x\n",
      "a mismatched policy is expected to be inert; if it now blocks, the negative control needs revisiting",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("policy targets must resolve, or the policy is refused", () => {
  const dir = scratch()
  try {
    const real = path.join(dir, "present.txt")
    writeFileSync(real, "x")
    const good = verifyPolicyTargets([real])
    assert.equal(good.ok, true)

    const missing = verifyPolicyTargets([path.join(dir, "absent.txt")])
    assert.equal(missing.ok, false)
    assert.match(missing.problems.join(" "), /does not resolve/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a symlinked path is canonicalised, so the rule matches the real file", () => {
  // This is the /tmp trap in miniature: the policy must name the target, not a link to it.
  const dir = scratch()
  try {
    const real = path.join(dir, "real.txt")
    writeFileSync(real, "x")
    const link = path.join(dir, "link.txt")
    symlinkSync(real, link)

    const canonical = canonicalPolicyPath(link)
    assert.equal(canonical.resolved, true)
    assert.equal(canonical.path, real, "a link must resolve to its target for the policy to bite")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the policy denies writes and allows reads for the same path", () => {
  const policy = buildPolicy(["/private/tmp/example/evidence.jsonl"])
  assert.match(policy, /\(version 1\)/)
  assert.match(policy, /\(allow default\)/)
  assert.match(
    policy,
    /\(deny file-write\* \(literal "\/private\/tmp\/example\/evidence\.jsonl"\)\)/,
  )
  // Reads must never be denied, or the verifier cannot compare anything.
  assert.doesNotMatch(policy, /deny file-read/)
})
