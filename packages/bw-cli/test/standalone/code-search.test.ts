import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import type { BoundaryContext } from "../../src/standalone/security.ts"
import { searchWorkspaceCode } from "../../src/standalone/code-search.ts"
import { BUILTIN_TOOL_DEFINITIONS } from "../../src/standalone/tools.ts"

function workspace(files: Record<string, string | Buffer>): {
  root: string
  boundary: BoundaryContext
  cleanup: () => void
} {
  const root = mkdtempSync(path.join(tmpdir(), "bw-search-"))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return {
    root,
    boundary: {
      workspace: realpathSync(root),
      trusted: true,
      forbiddenWriteRoots: [],
      forbiddenReadRoots: [],
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

test("T18: search_code is a registered built-in tool", () => {
  const def = BUILTIN_TOOL_DEFINITIONS.find((d) => d.name === "search_code")
  assert.ok(def)
  assert.ok(def!.description.includes("Read-only"))
})

test("T18: literal matches report path, line, column and bounded excerpt in sorted order", () => {
  const ws = workspace({
    "b.ts": "const x = 1\nconst needle = 2\n",
    "a.ts": "needle at line one\nplain\n",
    "sub/c.md": "text needle here\n",
  })
  try {
    const result = searchWorkspaceCode(ws.boundary, { query: "needle" })
    assert.equal(result.ok, true)
    assert.equal(result.matches?.length, 3)
    assert.deepEqual(
      result.matches?.map((m) => m.path),
      ["a.ts", "b.ts", "sub/c.md"],
    )
    assert.deepEqual(result.matches?.[0], {
      path: "a.ts",
      line: 1,
      column: 1,
      excerpt: "needle at line one",
    })
    assert.equal(result.matches?.[1]?.line, 2)
    assert.match(result.output, /a\.ts:1:1/)
  } finally {
    ws.cleanup()
  }
})

test("T18: root escape and empty query are refused", () => {
  const ws = workspace({ "a.ts": "needle\n" })
  try {
    const empty = searchWorkspaceCode(ws.boundary, { query: "   " })
    assert.equal(empty.ok, false)
    const escaped = searchWorkspaceCode(ws.boundary, { query: "needle", root: ".." })
    assert.equal(escaped.ok, false)
    assert.match(escaped.output, /outside workspace/)
    const missing = searchWorkspaceCode(ws.boundary, { query: "needle", root: "does-not-exist" })
    assert.equal(missing.ok, false)
  } finally {
    ws.cleanup()
  }
})

test("T18: include filters narrow files and binary files are skipped", () => {
  const ws = workspace({
    "src/a.ts": "needle in ts\n",
    "docs/a.md": "needle in md\n",
    "bin/blob.bin": Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]),
  })
  try {
    const result = searchWorkspaceCode(ws.boundary, { query: "needle", include: [".ts"] })
    assert.equal(result.ok, true)
    assert.deepEqual(
      result.matches?.map((m) => m.path),
      ["src/a.ts"],
    )
  } finally {
    ws.cleanup()
  }
})

test("T18: cursor continues after the match limit with an incomplete reason", () => {
  const ws = workspace({
    "a.ts": "needle\n",
    "b.ts": "needle\n",
    "c.ts": "needle\n",
  })
  try {
    const first = searchWorkspaceCode(ws.boundary, { query: "needle", maxMatches: 1 })
    assert.equal(first.ok, true)
    assert.equal(first.matches?.length, 1)
    assert.equal(first.matches?.[0]?.path, "a.ts")
    assert.match(first.incomplete ?? "", /match limit/)
    // R04/C06: v2 cursor resumes at (file 0, next unread line 1).
    assert.match(first.cursor ?? "", /^v2:[0-9a-f]{16}:0:1:[0-9a-f]{12}$/)
    assert.match(first.output, /cursor: v2:/)
    const second = searchWorkspaceCode(ws.boundary, {
      query: "needle",
      maxMatches: 1,
      cursor: first.cursor,
    })
    assert.equal(second.matches?.[0]?.path, "b.ts")
    const badCursor = searchWorkspaceCode(ws.boundary, { query: "needle", cursor: "bogus" })
    assert.equal(badCursor.ok, false)
  } finally {
    ws.cleanup()
  }
})

test("R04/C06: pagination resumes within a single file without losing matches", () => {
  const ws = workspace({ "a.txt": "needle one\nneedle two\nneedle three\n" })
  try {
    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 6; page += 1) {
      const r = searchWorkspaceCode(ws.boundary, {
        query: "needle",
        maxMatches: 1,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      assert.equal(r.ok, true)
      seen.push(...(r.matches ?? []).map((m) => `${m.path}#${m.line}`))
      cursor = r.cursor
      if (cursor === undefined) break
    }
    assert.deepEqual(seen, ["a.txt#1", "a.txt#2", "a.txt#3"])
  } finally {
    ws.cleanup()
  }
})

test("T18: cursors are bound to request and tree identity", () => {
  const ws = workspace({ "a.ts": "needle\n", "b.ts": "needle\n" })
  try {
    const first = searchWorkspaceCode(ws.boundary, { query: "needle", maxMatches: 1 })
    assert.ok(first.cursor !== undefined)
    const changedRequest = searchWorkspaceCode(ws.boundary, {
      query: "other",
      maxMatches: 1,
      cursor: first.cursor,
    })
    assert.equal(changedRequest.ok, false)
    assert.match(changedRequest.output, /request changed/)
    writeFileSync(path.join(ws.root, "z-new.ts"), "added later\n")
    const changedTree = searchWorkspaceCode(ws.boundary, {
      query: "needle",
      maxMatches: 1,
      cursor: first.cursor,
    })
    assert.equal(changedTree.ok, false)
    assert.match(changedTree.output, /workspace tree changed/)
    // Restart after the change works without a cursor.
    const restarted = searchWorkspaceCode(ws.boundary, { query: "needle", maxMatches: 1 })
    assert.equal(restarted.ok, true)
    assert.notEqual(restarted.cursor, first.cursor)
  } finally {
    ws.cleanup()
  }
})

test("R04: cancellation is lossless — partial matches return a cursor that resumes", () => {
  const ws = workspace({ "a.txt": "needle 1\nneedle 2\nneedle 3\n" })
  try {
    const controller = new AbortController()
    controller.abort()
    const cancelled = searchWorkspaceCode(
      ws.boundary,
      { query: "needle", maxMatches: 50 },
      undefined,
      { signal: controller.signal },
    )
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.incomplete, "cancelled")
    assert.equal(cancelled.matches?.length ?? 0, 0)
    assert.ok(cancelled.cursor, "cancelled search must return a resume cursor")
    // Resume with no cancellation: nothing was skipped.
    const resumed = searchWorkspaceCode(ws.boundary, {
      query: "needle",
      maxMatches: 50,
      cursor: cancelled.cursor,
    })
    assert.deepEqual(
      (resumed.matches ?? []).map((m) => m.line),
      [1, 2, 3],
    )
  } finally {
    ws.cleanup()
  }
})

test("R04: binary inputs are charged against the byte budget and reported as skipped", () => {
  const ws = workspace({
    "a.bin": Buffer.from([0, 1, 2, 3, 0, 0, 0, 0]),
    "b.txt": "needle here\n",
  })
  try {
    // Budget fits the binary file's bytes: the text file after it is NOT
    // reachable — binary data counts, so it cannot be free work.
    const squeezed = searchWorkspaceCode(
      ws.boundary,
      { query: "needle", maxMatches: 50 },
      undefined,
      { limits: { maxReadBytesTotal: 8 } },
    )
    assert.equal(squeezed.ok, true)
    assert.equal(squeezed.matches?.length ?? 0, 0, "binary cost must consume the budget")
    assert.match(squeezed.incomplete ?? "", /byte budget/)
    assert.ok((squeezed.skipped ?? []).some((s) => /a\.bin \(binary\)/.test(s)))
    assert.match(squeezed.output, /skipped: /)
  } finally {
    ws.cleanup()
  }
})

test("R04: unreadable/oversized inputs are reported, not silently dropped", () => {
  const ws = workspace({ "big.txt": "x".repeat(64), "ok.txt": "needle\n" })
  try {
    const r = searchWorkspaceCode(ws.boundary, { query: "needle", maxMatches: 50 }, undefined, {
      limits: { maxFileBytes: 16 },
    })
    assert.deepEqual(
      (r.matches ?? []).map((m) => m.path),
      ["ok.txt"],
    )
    assert.ok((r.skipped ?? []).some((s) => /big\.txt \(over per-file size limit\)/.test(s)))
  } finally {
    ws.cleanup()
  }
})
