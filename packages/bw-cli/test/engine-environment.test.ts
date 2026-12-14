/**
 * The engine Bashwink ships must not make network contacts of its own.
 *
 * Bashwink owns the model catalog: the engine boots from the pinned snapshot compiled into the
 * binary, and catalog changes arrive as Bashwink updates. Upstream also refreshes that catalog from
 * models.opencode.ai on a timer, and carries an updater that reaches its own release channel. Those
 * are not features of this product, and leaving them on would make the shipped install phone home
 * for things it does not need.
 *
 * Tested by execution: a fake engine records the environment it is actually handed, and the
 * assertions are made against that recording. A test that inspected the source or called the helper
 * that builds the environment would still pass if the wiring were dropped — which is exactly the
 * bug this caught. `OPENCODE_DISABLE_MODELS_FETCH` was set in the sandbox and VM backends but not in
 * the standard native path, the one the npm launcher and source install use.
 */
import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../src/bin.ts", import.meta.url))

interface Probe {
  readonly exitCode: number
  readonly stderr: string
  readonly env: Record<string, string> | undefined
  readonly cleanup: () => void
}

/**
 * Write the fake engine and return the executable Bashwink should be pointed at.
 *
 * The payload is JavaScript launched by the runtime running this test, because Windows cannot
 * execute a `#!` script: a `/bin/sh` fake handed to `BASHWINK_OPENCODE_BIN` starts fine on POSIX and
 * fails on Windows. The executable is therefore a thin launcher — `opencode.cmd` on Windows, a
 * POSIX `opencode` elsewhere — over one payload, so both platforms record the same environment.
 */
function writeFakeEngine(root: string, dump: string): string {
  const windows = process.platform === "win32"
  const payload = path.join(root, "fake-engine.js")
  writeFileSync(
    payload,
    [
      'const fs = require("node:fs")',
      "const args = process.argv.slice(2)",
      'if (args.includes("--version")) {',
      '  process.stdout.write("2.3.2\\n")',
      "  process.exit(0)",
      "}",
      'if (!args.includes("serve")) {',
      '  process.stderr.write("unsupported: " + args.join(" ") + "\\n")',
      "  process.exit(1)",
      "}",
      `fs.writeFileSync(${JSON.stringify(dump)}, Object.entries(process.env).map(([k, v]) => k + "=" + v).join("\\n"))`,
      'process.stdout.write("server listening on http://127.0.0.1:47999\\n")',
      "setTimeout(() => process.exit(0), 300)",
      "",
    ].join("\n"),
  )
  const executable = path.join(root, windows ? "opencode.cmd" : "opencode")
  writeFileSync(
    executable,
    windows
      ? `@echo off\r\n"${process.execPath}" "${payload}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${payload}" "$@"\n`,
  )
  if (!windows) chmodSync(executable, 0o755)
  return executable
}

/**
 * Run a standalone session against a fake engine that dumps its environment.
 *
 * The fake answers `--version` and `serve` and writes the environment on the serve call, because
 * the engine's environment is finalized at the serve launch. It advertises a non-loopback-free
 * endpoint on purpose: the run cannot get past readiness with a fake server, and that is fine —
 * the environment has already been recorded by then, which is the only thing under test here.
 */
function envSeenByEngine(extraEnv: Record<string, string> = {}): Probe {
  const root = mkdtempSync(path.join(tmpdir(), "bw-engine-env-"))
  const home = path.join(root, "home")
  const workspace = path.join(root, "workspace")
  const dump = path.join(root, "engine-env.txt")
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const fake = writeFakeEngine(root, dump)
  const result = Bun.spawnSync([process.execPath, cli, "run", "--standalone", "--auto", "say OK"], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: root,
      BASHWINK_HOME: home,
      BASHWINK_OPENCODE_BIN: fake,
      ...extraEnv,
    },
    timeout: 30_000,
  })
  let env: Record<string, string> | undefined
  if (existsSync(dump)) {
    env = {}
    for (const line of readFileSync(dump, "utf8").split("\n")) {
      const at = line.indexOf("=")
      if (at > 0) env[line.slice(0, at)] = line.slice(at + 1)
    }
  }
  return {
    exitCode: result.exitCode ?? -1,
    stderr: result.stderr.toString(),
    env,
    // The CLI child and the fake engine can still hold handles for a moment after the run on
    // Windows, where an open handle makes the delete fail with EBUSY.
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  }
}

// Each probe starts the real CLI, which can take longer than Bun's 5 s default on a cold Windows
// run. Allow the same 30 s as the probe's own process timeout.
const PROBE_TIMEOUT_MS = 30_000

test(
  "the engine is started with its autonomous catalog refresh and updater disabled",
  () => {
    const probe = envSeenByEngine()
    try {
      expect(probe.env, `engine never started: ${probe.stderr.slice(0, 300)}`).toBeDefined()
      // Absent would mean the upstream default, which is an active network refresh.
      expect(probe.env!["OPENCODE_DISABLE_MODELS_FETCH"]).toBe("1")
      expect(probe.env!["OPENCODE_DISABLE_AUTOUPDATE"]).toBe("1")
      expect(probe.env!["OPENCODE_DISABLE_FREE_MODELS"]).toBe("1")
    } finally {
      probe.cleanup()
    }
  },
  PROBE_TIMEOUT_MS,
)

test(
  "an inherited setting cannot re-enable the upstream catalog fetch or free gateway",
  () => {
    // The product decides this, not the ambient shell. An inherited 0 would otherwise silently
    // restore the refresh or free-model gateway the previous test proves is off.
    const probe = envSeenByEngine({
      OPENCODE_DISABLE_MODELS_FETCH: "0",
      OPENCODE_DISABLE_FREE_MODELS: "0",
    })
    try {
      expect(probe.env, `engine never started: ${probe.stderr.slice(0, 300)}`).toBeDefined()
      expect(probe.env!["OPENCODE_DISABLE_MODELS_FETCH"]).toBe("1")
      expect(probe.env!["OPENCODE_DISABLE_FREE_MODELS"]).toBe("1")
    } finally {
      probe.cleanup()
    }
  },
  PROBE_TIMEOUT_MS,
)

test(
  "no upstream account credential is handed to the engine",
  () => {
    const probe = envSeenByEngine({
      OPENCODE_API_KEY: "not-a-real-key",
      OPENCODE_SESSION_TOKEN: "not-a-real-token",
    })
    try {
      expect(probe.env, `engine never started: ${probe.stderr.slice(0, 300)}`).toBeDefined()
      // Upstream account/session concepts. Bashwink routes credentials to the provider the user
      // selected, so these must not survive into the engine's environment.
      expect(probe.env!["OPENCODE_API_KEY"]).toBeUndefined()
      expect(probe.env!["OPENCODE_SESSION_TOKEN"]).toBeUndefined()
    } finally {
      probe.cleanup()
    }
  },
  PROBE_TIMEOUT_MS,
)
