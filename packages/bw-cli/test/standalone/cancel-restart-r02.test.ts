import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { runStandalone, type TerminalIO } from "../../src/standalone/terminal.ts"
import { loadStandaloneConfig, saveStandaloneConfig } from "../../src/standalone/config.ts"
import { createSession } from "../../src/standalone/session.ts"
import { confirmDestinationTransition } from "../../src/standalone/terminal.ts"
import type { StandaloneConfig } from "../../src/standalone/types.ts"

function scriptedIO(answers: readonly (string | null)[]): { io: TerminalIO; errors: string[] } {
  let i = 0
  const errors: string[] = []
  const io = {
    isTTY: false,
    write: () => {},
    writeError: (t: string) => errors.push(t),
    ask: async () => answers[i++] ?? null,
    close: () => {},
  } as unknown as TerminalIO
  return { io, errors }
}

const base: StandaloneConfig = {
  version: 1,
  providerId: "ollama",
  endpointType: "local",
  baseURL: "http://127.0.0.1:11434/v1",
  model: "model-a",
  credential: { kind: "none" },
  updatedAt: "2026-12-17T00:00:00.000Z",
}

test("R02: picker cancel leaves persisted config unchanged across a restart (reload)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bw-r02-restart-"))
  try {
    saveStandaloneConfig(dir, base)
    const next: StandaloneConfig = { ...base, model: "model-b" }
    const session = {
      ...createSession(dir),
      messages: [{ role: "user" as const, content: "prior turn" }],
    }
    // confirmDestinationTransition with "cancel" must not touch disk; the
    // staged draft is simply never committed (commitDestinationDraft is the
    // only writer, reachable only on proceed). Simulate the kit C07 flow:
    // picker stages model-b, user cancels the transition, then a fresh
    // process reloads config from disk.
    const { io } = scriptedIO(["cancel"])
    const transition = await confirmDestinationTransition(io, base, next, session)
    assert.equal(transition.proceed, false)
    const reloaded = loadStandaloneConfig(dir)
    assert.equal(reloaded.status, "ok")
    if (reloaded.status === "ok") assert.equal(reloaded.config.model, "model-a")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R07: --digest-policy validates its value and refuses unknowns", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "bw-r07-"))
  try {
    const { io, errors } = scriptedIO([])
    const code = await runStandalone(["--digest-policy", "bogus"], {
      io,
      env: { BASHWINK_HOME: home },
    })
    assert.equal(code, 2)
    assert.ok(errors.some((e) => /--digest-policy/.test(e)))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
