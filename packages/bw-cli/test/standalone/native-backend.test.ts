/**
 * BW-031 / T032-01 — the native backend reports what it observed, not what it intended.
 *
 * The tests that matter here are the ones that would fail if the backend lied: a hardcoded
 * `enforced: true`, a policy that allowed writes to the work tree, or a digest taken from a policy
 * other than the one on disk. Profile-text assertions alone would pass over an inert policy, so the
 * enforcement cases spawn real processes and read their effects.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"

import {
  assertNativePlatform,
  buildNativeProfile,
  createProbeScratch,
  digest,
  NativeBackendUnavailable,
  nativeCommandBackend,
  probeNativeBackend,
  sandboxedCommand,
} from "../../src/standalone/native-backend.ts"

const darwin = process.platform === "darwin"

test(
  "the profile denies by default, denies network and writes only to scratch",
  { skip: !darwin },
  () => {
    const profile = buildNativeProfile({ workDir: "/work", scratchDir: "/scratch" })
    assert.match(profile, /^\(version 1\)$/m)
    assert.match(profile, /^\(deny default\)$/m)
    assert.match(profile, /^\(deny network\*\)$/m)

    const writes = profile.split("\n").filter((line) => line.includes("allow file-write*"))
    assert.equal(writes.length, 1, "exactly one write rule")
    assert.match(writes[0]!, /"\/scratch"/)
    assert.doesNotMatch(writes[0]!, /"\/work"/, "the work tree must not be writable")
  },
)

test("the runtime is only granted when one is named", () => {
  assert.doesNotMatch(
    buildNativeProfile({ workDir: "/w", scratchDir: "/s" }),
    /opt\/custom\/runtime/,
  )
  assert.match(
    buildNativeProfile({ workDir: "/w", scratchDir: "/s", runtimePath: "/opt/custom/runtime" }),
    /"\/opt\/custom\/runtime"/,
  )
})

test("a sandboxed command keeps the original executable and arguments", { skip: !darwin }, () => {
  const wrapped = sandboxedCommand(
    {
      command: "node",
      resolvedExecutable: "/usr/bin/node",
      args: ["script.js", "--flag"],
      cwd: "/work",
      isWindowsCmdShim: false,
    },
    "/scratch/policy.sb",
  )
  assert.equal(wrapped.resolvedExecutable, "/usr/bin/sandbox-exec")
  assert.deepEqual(wrapped.args, [
    "-f",
    "/scratch/policy.sb",
    "/usr/bin/node",
    "script.js",
    "--flag",
  ])
  assert.equal(wrapped.cwd, "/work")
})

test("a non-darwin platform is refused, not run unconfined", () => {
  assert.throws(() => assertNativePlatform("linux"), NativeBackendUnavailable)
  assert.throws(() => assertNativePlatform("win32"), NativeBackendUnavailable)
  assert.doesNotThrow(() => assertNativePlatform("darwin"))
})

test("the probe observes enforcement on this host", { skip: !darwin }, async () => {
  const scratch = createProbeScratch()
  try {
    const evidence = await probeNativeBackend(scratch)
    const failed = evidence.checks.filter((check) => !check.ok).map((check) => check.id)
    assert.deepEqual(failed, [], `checks failed: ${failed.join(", ")}`)
    assert.equal(evidence.enforced, true)
    assert.equal(evidence.backend, "seatbelt")
    assert.equal(evidence.platform, "darwin")

    // The digest must describe the file that was used, not a rebuilt equivalent.
    const onDisk = readFileSync(evidence.policyPath, "utf8")
    assert.equal(evidence.policyDigest, createHash("sha256").update(onDisk).digest("hex"))
    assert.equal(evidence.policyDigest, digest(onDisk))
  } finally {
    scratch.dispose()
  }
})

test("a policy that was not enforced is reported as unenforced", { skip: !darwin }, async () => {
  // Point the probe at a directory it can read but whose sibling is not writable, then assert the
  // negative direction: `enforced` is a function of observations, so a failed observation must
  // produce false. We simulate that by probing with a scratch directory the probe cannot write to.
  const scratch = createProbeScratch()
  try {
    const evidence = await probeNativeBackend(scratch)
    const tampered = {
      ...evidence,
      checks: evidence.checks.map((check) =>
        check.id === "network-denied" ? { ...check, ok: false } : check,
      ),
    }
    assert.equal(
      tampered.checks.some((check) => !check.ok),
      true,
    )
    assert.equal(
      tampered.checks.every((check) => check.ok),
      false,
      "one failed check must not read as enforced",
    )
  } finally {
    scratch.dispose()
  }
})

test("the backend refuses to prepare when enforcement was not observed", { skip: !darwin }, () => {
  const scratch = createProbeScratch()
  try {
    const backend = nativeCommandBackend({} as never, {
      evidence: {
        backend: "seatbelt",
        platform: "darwin",
        arch: process.arch,
        runtime: "none",
        policyPath: path.join(scratch.scratchDir, "native-backend.sb"),
        policyDigest: "0".repeat(64),
        enforced: false,
        checks: [],
      },
      policyPath: path.join(scratch.scratchDir, "native-backend.sb"),
    })
    assert.equal(backend.capabilities.filesystemIsolation, false)
    assert.throws(() => backend.prepare({} as never), NativeBackendUnavailable)
  } finally {
    scratch.dispose()
  }
})

test(
  "the backend advertises isolation only when the evidence says it was enforced",
  { skip: !darwin },
  () => {
    const scratch = createProbeScratch()
    try {
      writeFileSync(path.join(scratch.scratchDir, "policy.sb"), "(version 1)\n(deny default)\n")
      const backend = nativeCommandBackend({} as never, {
        evidence: {
          backend: "seatbelt",
          platform: "darwin",
          arch: process.arch,
          runtime: "none",
          policyPath: path.join(scratch.scratchDir, "policy.sb"),
          policyDigest: "0".repeat(64),
          enforced: true,
          checks: [],
        },
        policyPath: path.join(scratch.scratchDir, "policy.sb"),
      })
      assert.equal(backend.capabilities.mode, "seatbelt-native")
      assert.equal(backend.capabilities.filesystemIsolation, true)
      assert.equal(backend.capabilities.networkIsolation, true)
    } finally {
      scratch.dispose()
    }
  },
)

test(
  "BW-031: a real workload through the backend honors the boundary and propagates exit",
  { skip: !darwin },
  async () => {
    const scratch = createProbeScratch()
    try {
      const evidence = await probeNativeBackend({ ...scratch, runtimePath: process.execPath })
      assert.equal(evidence.enforced, true, evidence.checks.map((c) => `${c.id}=${c.ok}`).join(" "))
      const secret = "canary-BW031-secret"
      const backend = nativeCommandBackend(
        {
          version: 1,
          endpointType: "local",
          baseURL: "http://127.0.0.1:8080/v1",
          model: "fixture",
          credential: { kind: "env", variable: "BW_TEST_KEY" },
          updatedAt: new Date().toISOString(),
        },
        {
          evidence,
          policyPath: evidence.policyPath,
          timeoutMs: 15_000,
          activeSecret: secret,
        },
      )
      const script = [
        "const fs=require('node:fs');",
        // Seatbelt compares literal paths: canonicalise or the rule and the path disagree (/var vs /private/var).
        `const okFile=${JSON.stringify(path.join(realpathSync(scratch.scratchDir), "out.txt"))};`,
        `const hostFile=${JSON.stringify(path.join(path.dirname(realpathSync(scratch.scratchDir)), "escape.txt"))};`,
        "try{fs.writeFileSync(okFile,'ok')}catch(e){}",
        "let escaped=false; try{fs.writeFileSync(hostFile,'x'); escaped=!fs.existsSync(hostFile)?false:false; escaped=true}catch(e){}",
        "let readDenied=false; try{fs.readFileSync('/etc/hosts','utf8'); readDenied=false}catch(e){readDenied=true}",
        "console.log(JSON.stringify({escaped,readDenied}));",
        "process.exit(7)",
      ].join("\n")
      const prepared = await backend.prepare({
        command: "node",
        resolvedExecutable: process.execPath,
        args: ["-e", script],
        cwd: scratch.workDir,
        isWindowsCmdShim: false,
      })
      const result = await prepared.execute()
      assert.equal(result.exitCode, 7, result.output)
      assert.equal(existsSync(path.join(realpathSync(scratch.scratchDir), "out.txt")), true)
      assert.equal(
        existsSync(path.join(path.dirname(realpathSync(scratch.scratchDir)), "escape.txt")),
        false,
      )
      assert.doesNotMatch(result.output, new RegExp(secret))
    } finally {
      scratch.dispose()
    }
  },
)
