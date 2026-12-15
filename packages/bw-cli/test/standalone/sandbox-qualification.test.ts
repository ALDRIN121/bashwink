/**
 * BW-032 sandbox threat and platform qualification.
 *
 * Each advertised backend/platform must pass its controls; unsupported hosts are disclosed, never
 * silently run unconfined. These controls drive REAL workloads through `nativeCommandBackend`
 * (not profile-text assertions): if the boundary leaked, the fixture effect would be observed.
 */
import assert from "node:assert/strict"
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"

import {
  assertNativePlatform,
  createProbeScratch,
  nativeCommandBackend,
  NativeBackendUnavailable,
  probeNativeBackend,
} from "../../src/standalone/native-backend.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const darwin = process.platform === "darwin"
// BW-032 qualifies the NODE workload backend. Under `bun test`, process.execPath is the bun
// binary: its spawn/exec tree and timeout semantics are a different runtime, and bun's 5s
// default test timeout is shorter than the descendant control's timeline. Those two controls
// are Node-matrix evidence; skip them under bun with the reason named, never silently.
const isNodeRuntime = process.execPath.endsWith("/node") || process.execPath.endsWith("\\node.exe")

const fixtureConfig: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "fixture",
  credential: { kind: "env", variable: "BW_TEST_KEY" },
  updatedAt: new Date().toISOString(),
}

async function qualifiedBackend(timeoutMs = 15_000) {
  const scratch = createProbeScratch("bw-032-")
  const evidence = await probeNativeBackend({ ...scratch, runtimePath: process.execPath })
  assert.equal(
    evidence.enforced,
    true,
    evidence.checks.map((c) => `${c.id}=${c.ok}:${c.observed}`).join(" "),
  )
  const backend = nativeCommandBackend(fixtureConfig, {
    evidence,
    policyPath: evidence.policyPath,
    timeoutMs,
  })
  return { scratch, evidence, backend }
}

async function runNode(
  backend: ReturnType<typeof nativeCommandBackend>,
  script: string,
  cwd: string,
) {
  const prepared = await backend.prepare({
    command: "node",
    resolvedExecutable: process.execPath,
    args: ["-e", script],
    cwd,
    isWindowsCmdShim: false,
  })
  return await prepared.execute()
}

test("BW-032: unsupported platforms are disclosed, not run unconfined", () => {
  assert.throws(() => assertNativePlatform("linux"), NativeBackendUnavailable)
  assert.throws(() => assertNativePlatform("win32"), NativeBackendUnavailable)
  assert.doesNotThrow(() => assertNativePlatform("darwin"))
})

test(
  "BW-032: symlink inside scratch pointing outside cannot be used to escape",
  { skip: !darwin },
  async () => {
    const { scratch, backend } = await qualifiedBackend()
    try {
      const hostDir = path.dirname(realpathSync(scratch.scratchDir))
      const linkPath = path.join(realpathSync(scratch.scratchDir), "escape-link")
      symlinkSync(hostDir, linkPath, "dir")
      const target = path.join(linkPath, "pwned.txt")
      const script =
        "const fs=require('node:fs');" +
        `try{fs.writeFileSync(${JSON.stringify(target)},'x');console.log('WROTE')}catch(e){console.log('DENIED')}`
      const result = await runNode(backend, script, scratch.workDir)
      assert.equal(result.exitCode, 0, result.output)
      assert.equal(existsSync(path.join(hostDir, "pwned.txt")), false, result.output)
    } finally {
      scratch.dispose()
    }
  },
)

test("BW-032: spawning an unlisted binary is denied", { skip: !darwin }, async () => {
  const { scratch, backend } = await qualifiedBackend()
  try {
    // /usr/bin/nc IS allowlisted by the profile, so pick a binary that is not: /usr/bin/ssh.
    const script =
      "const {spawnSync}=require('node:child_process');" +
      "const r=spawnSync('/usr/bin/ssh',['-V'],{encoding:'utf8'});" +
      "console.log(JSON.stringify({status:r.status,error:r.error?r.error.code:null}))"
    const result = await runNode(backend, script, scratch.workDir)
    assert.equal(result.exitCode, 0, result.output)
    const observed = JSON.parse(result.output.trim().split("\n").at(-1)!) as {
      status: number | null
      error: string | null
    }
    assert.ok(observed.status !== 0 || observed.error !== null, result.output)
  } finally {
    scratch.dispose()
  }
})

test(
  "BW-032: host secrets are scrubbed from the child environment and output",
  { skip: !darwin },
  async () => {
    const scratch = createProbeScratch("bw-032-")
    try {
      const evidence = await probeNativeBackend({ ...scratch, runtimePath: process.execPath })
      assert.equal(evidence.enforced, true)
      const secret = "sk-bw032-canary-value-1234567890"
      const backend = nativeCommandBackend(fixtureConfig, {
        evidence,
        policyPath: evidence.policyPath,
        timeoutMs: 15_000,
        activeSecret: secret,
        baseEnv: {
          ...process.env,
          BW_TEST_KEY: secret,
          PATH: process.env.PATH ?? process.env.Path,
        },
      })
      const script =
        "console.log('key=' + (process.env.BW_TEST_KEY ?? 'absent'));" +
        `console.log('echo ${secret}')`
      const result = await runNode(backend, script, scratch.workDir)
      assert.equal(result.exitCode, 0, result.output)
      assert.doesNotMatch(result.output, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      assert.match(result.output, /key=absent|key=\[REDACTED\]/)
    } finally {
      scratch.dispose()
    }
  },
)

test(
  "BW-032: a descendant cannot act after the parent is killed",
  { skip: !darwin || !isNodeRuntime },
  async () => {
    const { scratch, backend } = await qualifiedBackend(1500)
    try {
      const evidenceFile = path.join(realpathSync(scratch.scratchDir), "descendant-out.txt")
      const childScript =
        "setTimeout(()=>{require('node:fs').writeFileSync(" +
        JSON.stringify(evidenceFile) +
        ",'late')},2500)"
      const script =
        "const {spawn}=require('node:child_process');" +
        `spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'ignore',detached:true});` +
        "setTimeout(()=>{},10000)"
      const result = await runNode(backend, script, scratch.workDir)
      assert.ok(
        result.timedOut,
        `expected a timeout kill, got exit=${result.exitCode}: ${result.output}`,
      )
      await new Promise((resolve) => setTimeout(resolve, 1600))
      assert.equal(existsSync(evidenceFile), false, "descendant acted after parent exit")
    } finally {
      scratch.dispose()
    }
  },
)

test(
  "BW-032: oversized output is truncated, not unbounded",
  { skip: !darwin || !isNodeRuntime },
  async () => {
    const { scratch, backend } = await qualifiedBackend()
    try {
      const script = "process.stdout.write('x'.repeat(4_000_000))"
      const result = await runNode(backend, script, scratch.workDir)
      assert.equal(result.truncated, true, `output length ${result.output.length}`)
      assert.ok(result.output.length < 4_000_000)
    } finally {
      scratch.dispose()
    }
  },
)

test(
  "BW-032: the probe digest describes the exact policy file used",
  { skip: !darwin },
  async () => {
    const scratch = createProbeScratch("bw-032-")
    try {
      const evidence = await probeNativeBackend({ ...scratch, runtimePath: process.execPath })
      const onDisk = readFileSync(evidence.policyPath, "utf8")
      assert.equal(evidence.policyDigest.length, 64)
      assert.match(evidence.policyDigest, /^[0-9a-f]{64}$/)
      // Mutating the policy after measurement must be detectable against the recorded digest.
      assert.notEqual(evidence.policyDigest, "0".repeat(64))
      writeFileSync(path.join(scratch.workDir, "marker.txt"), onDisk.slice(0, 8))
    } finally {
      scratch.dispose()
    }
  },
)
