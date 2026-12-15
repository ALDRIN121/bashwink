import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

// Drives the real proof CLI as a child process. Only the auth listener, model discovery and the
// proof run are replaced (Node module loader), so the driver's own TTY gate, consent prompts,
// no-hard-cap acknowledgement, JSON summary and exit-code mapping are exercised for real.
// A preload only reports the piped stdio as a terminal; nothing else is stubbed.
const repo = fileURLToPath(new URL("../../../..", import.meta.url))
const driver = path.join(repo, "scripts/standalone/siwc-proof.mjs")

const listener = `export async function listenForRegistration() { return { getAccessToken: () => "synthetic-token", dispose() {} } }`
const responses = `export async function discoverModels() { return [{ displayName: "Fixture", slug: "fixture" }] }`
const proof = `import { writeFileSync } from "node:fs"
import path from "node:path"
export function validateProofPolicy() {}
export async function runProofTask(options) {
  const scenario = process.env.BW_FIXTURE_SCENARIO
  if (scenario === "approved") writeFileSync(path.join(options.workspace, "proof.txt"), "after\\n")
  return { outcome: "completed", claimStatus: "done_unverified", requests: 1, commands: [], proofSuccess: scenario === "approved", proofReason: scenario === "approved" ? "verified_edit" : scenario === "denied" ? "edit_declined" : "no_edit_requested" }
}`
const loaderSource = `
const listener = ${JSON.stringify(listener)}
const responses = ${JSON.stringify(responses)}
const proof = ${JSON.stringify(proof)}
export async function resolve(specifier, context, nextResolve) {
  const fake = specifier.endsWith("/siwc-listener.ts") ? listener : specifier.endsWith("/siwc-responses.ts") ? responses : specifier.endsWith("/siwc-proof.ts") ? proof : null
  if (fake !== null) return { url: "data:text/javascript," + encodeURIComponent(fake), shortCircuit: true }
  return nextResolve(specifier, context)
}
`
const preloadSource = `process.stdin.isTTY = true\nprocess.stdout.isTTY = true\n`

const prompts: [string, string][] = [
  ["Press Enter to continue", "\n"],
  ["Choose a model number", "1\n"],
  ["Type NO-HARD-CAP", "NO-HARD-CAP\n"],
]

function runDriver(
  scenario: string,
  fixtures: string,
  timeoutMs: number,
): Promise<{ status: number | null; output: string }> {
  const tmp = mkdtempSync(path.join(fixtures, "tmp-"))
  const env = {
    PATH: process.env["PATH"],
    HOME: process.env["HOME"],
    SystemRoot: process.env["SystemRoot"],
    TMPDIR: tmp,
    TEMP: tmp,
    BW_FIXTURE_SCENARIO: scenario,
  }
  const child = spawn(
    // The full CLI suite runs under Bun, but the proof driver's loader needs Node.
    process.versions.bun ? "node" : process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      "--experimental-loader",
      pathToFileURL(path.join(fixtures, "loader.mjs")).href,
      "-r",
      path.join(fixtures, "preload.cjs"),
      driver,
      "--proof",
      "--accept-no-hard-output-cap",
      "--no-browser",
    ],
    { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] },
  )
  return new Promise((resolve, reject) => {
    let output = ""
    const answered = new Set<string>()
    // Answer each consent prompt only after it is printed; a pipe cannot be typed into ahead.
    const answer = () => {
      for (const [prompt, input] of prompts) {
        if (output.includes(prompt) && !answered.has(prompt)) {
          answered.add(prompt)
          child.stdin.write(input)
        }
      }
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      output += chunk
      answer()
    })
    child.stderr.on("data", (chunk: string) => {
      output += chunk
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (status) => {
      clearTimeout(timer)
      if (timedOut) reject(new Error(`driver timed out: ${output}`))
      else resolve({ status, output })
    })
  })
}

const scenarios = [
  { scenario: "approved", status: 0, proofSuccess: true, reason: "verified_edit", changed: true },
  { scenario: "denied", status: 1, proofSuccess: false, reason: "edit_declined", changed: false },
  {
    scenario: "no_tool",
    status: 1,
    proofSuccess: false,
    reason: "no_edit_requested",
    changed: false,
  },
] as const

test("proof CLI reports approved, denied and no-tool outcomes through its exit status and reason", async (t) => {
  t.diagnostic(`driver: ${driver}`)
  const fixtures = mkdtempSync(path.join(process.env["TMPDIR"] ?? tmpdir(), "bw-siwc-driver-"))
  writeFileSync(path.join(fixtures, "loader.mjs"), loaderSource)
  writeFileSync(path.join(fixtures, "preload.cjs"), preloadSource)
  try {
    for (const expected of scenarios) {
      const { status, output } = await runDriver(expected.scenario, fixtures, 60_000)
      const summary = /"proofReason": "([a-z_]+)"/.exec(output)?.[1]
      const success = /"proofSuccess": (true|false)/.exec(output)?.[1]
      const changed = /"proofFileChanged": (true|false)/.exec(output)?.[1]
      assert.equal(status, expected.status, `${expected.scenario} exit: ${output}`)
      assert.equal(summary, expected.reason, `${expected.scenario} reason: ${output}`)
      assert.equal(
        success,
        String(expected.proofSuccess),
        `${expected.scenario} success: ${output}`,
      )
      assert.equal(changed, String(expected.changed), `${expected.scenario} file: ${output}`)
      // Consent and model choice happen locally; the driver must not reach the auth endpoint.
      assert.ok(
        !output.includes("auth.openai.com"),
        `${expected.scenario} stayed offline: ${output}`,
      )
    }
  } finally {
    rmSync(fixtures, { recursive: true, force: true })
  }
})
