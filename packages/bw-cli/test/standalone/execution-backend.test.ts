import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  localCommandBackend,
  runWithBackend,
  type ExecutionBackend,
} from "../../src/standalone/execution-backend.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

const config: StandaloneConfig = {
  version: 1,
  endpointType: "local",
  baseURL: "http://127.0.0.1:8080/v1",
  model: "test",
  credential: { kind: "env", variable: "UNUSED_TEST_KEY" },
  updatedAt: "2026-12-07T00:00:00Z",
}

test("policy denial and pre-cancellation never prepare a backend", async () => {
  let preparations = 0
  const backend: ExecutionBackend<string, number> = {
    capabilities: {
      mode: "test",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare() {
      preparations++
      throw new Error("must not prepare")
    },
  }
  const denied = await runWithBackend(backend, "danger", { authorize: () => false, timeoutMs: 500 })
  assert.equal(denied.outcome, "denied")
  const abort = new AbortController()
  abort.abort()
  const cancelled = await runWithBackend(backend, "danger", {
    authorize: () => true,
    timeoutMs: 500,
    signal: abort.signal,
  })
  assert.equal(cancelled.outcome, "cancelled")
  assert.equal(preparations, 0)
})

test("backend completes with exact result and disposes once", async () => {
  const events: string[] = []
  const backend: ExecutionBackend<string, number> = {
    capabilities: {
      mode: "test",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare() {
      events.push("prepare")
      return {
        async execute() {
          events.push("execute")
          return 7
        },
        async sync() {
          events.push("sync")
        },
        async cancel() {
          events.push("cancel")
        },
        async dispose() {
          events.push("dispose")
        },
      }
    },
  }
  const result = await runWithBackend(backend, "safe", {
    authorize: () => {
      events.push("policy")
      return true
    },
    timeoutMs: 500,
  })
  assert.equal(result.outcome, "completed")
  if (result.outcome === "completed") assert.equal(result.value, 7)
  assert.deepEqual(events, ["policy", "prepare", "execute", "sync", "dispose"])
})

test("timeout cancels and awaits workload and disposes without syncing", async () => {
  const events: string[] = []
  let release: (() => void) | undefined
  const backend: ExecutionBackend<string, number> = {
    capabilities: {
      mode: "test",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare() {
      return {
        async execute() {
          events.push("execute")
          await new Promise<void>((resolve) => {
            release = resolve
          })
          events.push("stopped")
          return 0
        },
        async sync() {
          events.push("sync")
        },
        async cancel() {
          events.push("cancel")
          release?.()
        },
        async dispose() {
          events.push("dispose")
        },
      }
    },
  }
  const result = await runWithBackend(backend, "slow", { authorize: () => true, timeoutMs: 20 })
  assert.equal(result.outcome, "timed_out")
  assert.deepEqual(events, ["execute", "cancel", "stopped", "dispose"])
})

test("real local backend runs approved commands and reports no isolation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-local-backend-"))
  try {
    const marker = path.join(dir, "marker")
    const request = {
      command: process.execPath,
      resolvedExecutable: process.execPath,
      args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)},'ok');process.exit(7)`],
      cwd: dir,
      isWindowsCmdShim: false,
    }
    assert.equal(localCommandBackend(config).capabilities.filesystemIsolation, false)
    const result = await runWithBackend(localCommandBackend(config), request, {
      authorize: () => true,
      timeoutMs: 5000,
    })
    assert.equal(result.outcome, "completed")
    if (result.outcome === "completed") assert.equal(result.value.exitCode, 7)
    assert.equal(existsSync(marker), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a real local workload is terminated on deadline", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-local-timeout-"))
  try {
    const marker = path.join(dir, "late")
    const request = {
      command: process.execPath,
      resolvedExecutable: process.execPath,
      args: [
        "-e",
        `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)},'late'), 400)`,
      ],
      cwd: dir,
      isWindowsCmdShim: false,
    }
    const result = await runWithBackend(localCommandBackend(config), request, {
      authorize: () => true,
      timeoutMs: 50,
    })
    assert.equal(result.outcome, "timed_out")
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("abort while approval is pending prevents backend preparation", async () => {
  const abort = new AbortController()
  let preparations = 0
  const backend: ExecutionBackend<string, number> = {
    capabilities: {
      mode: "test",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare() {
      preparations++
      throw new Error("unexpected preparation")
    },
  }
  const result = await runWithBackend(backend, "cmd", {
    authorize: async () => {
      abort.abort()
      return true
    },
    timeoutMs: 500,
    signal: abort.signal,
  })
  assert.equal(result.outcome, "cancelled")
  assert.equal(preparations, 0)
})

test("cleanup failure cannot be reported as successful execution", async () => {
  const backend: ExecutionBackend<string, number> = {
    capabilities: {
      mode: "test",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare() {
      return {
        async execute() {
          return 0
        },
        sync() {},
        cancel() {},
        dispose() {
          throw new Error("cleanup failed")
        },
      }
    },
  }
  const result = await runWithBackend(backend, "cmd", { authorize: () => true, timeoutMs: 500 })
  assert.equal(result.outcome, "cleanup_failed")
})

test("interrupted execution preserves observed result after cancellation", async () => {
  const abort = new AbortController()
  let finish: ((value: number) => void) | undefined
  const backend: ExecutionBackend<string, number> = {
    capabilities: {
      mode: "test",
      workspace: "direct",
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
    prepare() {
      return {
        async execute() {
          return await new Promise<number>((resolve) => {
            finish = resolve
            abort.abort()
          })
        },
        sync() {},
        cancel() {
          finish?.(7)
        },
        dispose() {},
      }
    },
  }
  const result = await runWithBackend(backend, "cmd", {
    authorize: () => true,
    timeoutMs: 500,
    signal: abort.signal,
  })
  assert.equal(result.outcome, "cancelled")
  if (result.outcome === "cancelled") assert.equal(result.value, 7)
})

test("backend preparation and execution errors are reported and prepared executions disposed", async () => {
  let disposals = 0
  const base = {
    capabilities: {
      mode: "test",
      workspace: "direct" as const,
      filesystemIsolation: false,
      networkIsolation: false,
      processIsolation: false,
    },
  }
  const prepareError: ExecutionBackend<string, number> = {
    ...base,
    prepare() {
      throw new Error("prepare failed")
    },
  }
  const executionError: ExecutionBackend<string, number> = {
    ...base,
    prepare() {
      return {
        async execute(): Promise<number> {
          throw new Error("execute failed")
        },
        sync() {},
        cancel() {},
        dispose() {
          disposals++
        },
      }
    },
  }
  const options = { authorize: () => true, timeoutMs: 500 }
  assert.equal((await runWithBackend(prepareError, "cmd", options)).outcome, "failed")
  const result = await runWithBackend(executionError, "cmd", options)
  assert.equal(result.outcome, "failed")
  assert.equal(disposals, 1)
})

test("task loop denies command before backend prepare and executes an approved command", async () => {
  const { paths } = await import("../../src/paths.ts")
  const { grantWorkspaceTrust } = await import("../../src/standalone/security.ts")
  const { runTask } = await import("../../src/standalone/task-loop.ts")
  const root = mkdtempSync(path.join(tmpdir(), "bw-backend-loop-"))
  const workspace = path.join(root, "workspace")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(workspace)
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, workspace, "test")
  let preparations = 0
  const underlying = localCommandBackend(config)
  const backend = {
    capabilities: underlying.capabilities,
    prepare(request: Parameters<typeof underlying.prepare>[0]) {
      preparations++
      return underlying.prepare(request)
    },
  }
  try {
    for (const approve of [false, true]) {
      let turn = 0
      const result = await runTask(
        { workspace, prompt: "check", config, trusted: true, permissionMode: "manual" },
        {
          paths: dirs,
          env: { ...process.env, UNUSED_TEST_KEY: "key" },
          commandBackend: backend,
          confirmAction: async () => approve,
          completeImpl: async () =>
            turn++ === 0
              ? {
                  text: "",
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: "run",
                      name: "run_command",
                      input: { command: process.execPath, args: ["-e", "process.exit(7)"] },
                    },
                  ],
                  toolInputErrors: [],
                }
              : { text: "done", finishReason: "stop", toolCalls: [], toolInputErrors: [] },
        },
      )
      assert.equal(preparations, approve ? 1 : 0)
      assert.equal(result.commands[0]?.decision, approve ? "approved" : "denied")
      assert.equal(result.commands[0]?.exitCode, approve ? 7 : null)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("task loop stops uncertain when backend disposal fails after a command", async () => {
  const { paths } = await import("../../src/paths.ts")
  const { grantWorkspaceTrust } = await import("../../src/standalone/security.ts")
  const { runTask } = await import("../../src/standalone/task-loop.ts")
  const root = mkdtempSync(path.join(tmpdir(), "bw-backend-uncertain-"))
  const workspace = path.join(root, "workspace")
  const { mkdirSync } = await import("node:fs")
  mkdirSync(workspace)
  const dirs = paths({ BASHWINK_HOME: path.join(root, "home") })
  grantWorkspaceTrust(dirs.config, workspace, "test")
  const underlying = localCommandBackend(config)
  const backend = {
    capabilities: underlying.capabilities,
    async prepare(request: Parameters<typeof underlying.prepare>[0]) {
      const p = await underlying.prepare(request)
      return {
        ...p,
        async dispose() {
          await p.dispose()
          throw new Error("cleanup failed")
        },
      }
    },
  }
  let calls = 0
  try {
    const result = await runTask(
      { workspace, prompt: "check", config, trusted: true, permissionMode: "manual" },
      {
        paths: dirs,
        env: { ...process.env, UNUSED_TEST_KEY: "key" },
        commandBackend: backend,
        confirmAction: async () => true,
        completeImpl: async () => {
          calls++
          return {
            text: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "run",
                name: "run_command",
                input: { command: process.execPath, args: ["-e", "process.exit(0)"] },
              },
            ],
            toolInputErrors: [],
          }
        },
      },
    )
    assert.equal(result.outcome, "uncertain")
    assert.equal(result.commands[0]?.exitCode, 0)
    assert.equal(result.commands[0]?.executionUncertain, true)
    assert.notEqual(result.claimStatus, "verified")
    assert.match(result.stopReason ?? "", /cleanup/i)
    assert.equal(calls, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
