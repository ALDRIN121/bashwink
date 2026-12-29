import assert from "node:assert/strict"
import test from "node:test"
import { RawTerminalSession } from "../../src/standalone/tui-widgets.ts"

/** Runs `body` with a stand-in for a real terminal and returns every raw-mode switch it made. */
function withFakeTerminal(body: () => void): boolean[] {
  const switches: boolean[] = []
  const saved = [
    [process.stdin, "isTTY"],
    [process.stdin, "setRawMode"],
    [process.stdout, "isTTY"],
    [process.stdout, "write"],
  ].map(([target, key]) => ({
    target: target as object,
    key: key as string,
    own: Object.getOwnPropertyDescriptor(target as object, key as string),
  }))
  const define = (target: object, key: string, value: unknown) =>
    Object.defineProperty(target, key, { value, configurable: true, writable: true })
  try {
    define(process.stdin, "isTTY", true)
    define(process.stdin, "setRawMode", (on: boolean) => {
      switches.push(on)
      return process.stdin
    })
    define(process.stdout, "isTTY", true)
    define(process.stdout, "write", () => true)
    body()
  } finally {
    for (const { target, key, own } of saved) {
      if (own) Object.defineProperty(target, key, own)
      else Reflect.deleteProperty(target, key)
    }
  }
  return switches
}

const openAndClose = (session: RawTerminalSession, times: number): void => {
  for (let i = 0; i < times; i += 1) session.beginCapture(() => undefined)()
}

test("#118: Windows switches raw mode on once and off only at the end", () => {
  const switches = withFakeTerminal(() => {
    const session = new RawTerminalSession("win32")
    openAndClose(session, 3)
    session.dispose()
  })
  assert.deepEqual(switches, [true, false])
})

test("#118: other platforms still leave raw mode between prompts", () => {
  const switches = withFakeTerminal(() => {
    const session = new RawTerminalSession("linux")
    openAndClose(session, 2)
    session.dispose()
  })
  assert.deepEqual(switches, [true, false, true, false])
})

test("#118: Ctrl+C with no prompt open still interrupts on Windows", () => {
  let interrupts = 0
  const onSigint = () => {
    interrupts += 1
  }
  process.on("SIGINT", onSigint)
  try {
    withFakeTerminal(() => {
      const session = new RawTerminalSession("win32")
      const keys: string[] = []
      const close = session.beginCapture((ev) => keys.push(ev.kind))
      process.stdin.emit("data", "\x03")
      assert.deepEqual(keys, ["ctrl"], "an open prompt handles Ctrl+C itself")
      assert.equal(interrupts, 0)
      close()
      process.stdin.emit("data", "\x03")
      session.dispose()
    })
  } finally {
    process.off("SIGINT", onSigint)
  }
  assert.equal(interrupts, 1)
})
