/**
 * T18: bounded read-only code search. Literal text only — no shell, no regex,
 * no writes. Reuses the workspace read boundary and git-ignore-aware listing
 * (T18: "Reuse workspace read scope and ignore rules").
 */
import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  checkWorkspaceReadPath,
  isSecretsFile,
  sanitizeSecretText,
  type BoundaryContext,
} from "./security.ts"
import { collectWorkspaceFilesBFS } from "./tools.ts"

export const CODE_SEARCH_LIMITS = {
  maxMatches: 50,
  maxResultBytes: 32 * 1024,
  maxFilesScanned: 2000,
  maxFileBytes: 512 * 1024,
  maxReadBytesTotal: 4 * 1024 * 1024,
  maxElapsedMs: 1500,
  maxExcerptChars: 240,
} as const

export interface CodeSearchInput {
  readonly query: string
  readonly root?: string
  readonly include?: readonly string[]
  readonly cursor?: string
  readonly maxMatches?: number
}

export interface CodeSearchMatch {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly excerpt: string
}

export interface CodeSearchResult {
  readonly ok: boolean
  readonly output: string
  readonly matches?: readonly CodeSearchMatch[]
  readonly cursor?: string
  readonly incomplete?: string
  /** R04: inputs that were skipped or inaccessible (policy/binary/size). */
  readonly skipped?: readonly string[]
}

export interface CodeSearchOptions {
  /** R04: cooperative cancellation — stops before the next file/line and
   * returns the matches so far with a cursor to resume (nothing lost). */
  readonly signal?: AbortSignal
  /** Test hook: override the bounded limits for small deterministic fixtures. */
  readonly limits?: Partial<typeof CODE_SEARCH_LIMITS>
}

interface ParsedCursor {
  readonly fileIndex: number
  /** 0-based next unread line within files[fileIndex]; 0 = file start. */
  readonly lineIndex: number
  readonly treeId: string
  readonly requestId: string
}

function parseCursor(raw: unknown): ParsedCursor | { error: string } {
  if (raw === undefined || raw === "") {
    return { fileIndex: 0, lineIndex: 0, treeId: "", requestId: "" }
  }
  if (typeof raw !== "string") {
    return {
      error: "cursor must be an opaque continuation value from a previous search_code result",
    }
  }
  // R04/C06 v2: resume at (file, next unread line) so a page break inside
  // one file never drops its remaining matches. v1 cursors (file only) are
  // refused explicitly — restart the search.
  const v2 = /^v2:([0-9a-f]{16}):(\d+):(\d+):([0-9a-f]{12})$/.exec(raw)
  if (v2 !== null) {
    const fileIndex = Number(v2[2])
    const lineIndex = Number(v2[3])
    if (
      !Number.isSafeInteger(fileIndex) ||
      fileIndex < 0 ||
      !Number.isSafeInteger(lineIndex) ||
      lineIndex < 0
    ) {
      return { error: "cursor offset is invalid" }
    }
    return { fileIndex, lineIndex, treeId: v2[1]!, requestId: v2[4]! }
  }
  if (raw.startsWith("v1:")) {
    return {
      error:
        "cursor is from an older search format (v1) that cannot resume within a file; restart the search",
    }
  }
  return { error: "cursor must be an opaque continuation value from a previous search_code result" }
}

function excerptOf(line: string, column: number, queryLength: number, maxChars: number): string {
  const start = Math.max(0, column - 1 - Math.floor((maxChars - queryLength) / 2))
  const slice = line.slice(start, start + maxChars)
  const prefix = start > 0 ? "..." : ""
  const suffix = start + maxChars < line.length ? "..." : ""
  return prefix + slice + suffix
}

export function searchWorkspaceCode(
  boundary: BoundaryContext,
  input: Record<string, unknown>,
  activeSecret?: string,
  options: CodeSearchOptions = {},
): CodeSearchResult {
  const limits = { ...CODE_SEARCH_LIMITS, ...options.limits }
  const cancelled = (): boolean => options.signal?.aborted === true
  const queryRaw = input["query"]
  if (typeof queryRaw !== "string" || queryRaw.trim() === "") {
    return { ok: false, output: "search_code: 'query' must be a non-empty string." }
  }
  const query = queryRaw
  if (Buffer.byteLength(query, "utf8") > 1024) {
    return { ok: false, output: "search_code: 'query' is limited to 1024 bytes." }
  }
  const rootRaw = input["root"] === undefined ? "." : input["root"]
  if (typeof rootRaw !== "string" || rootRaw.trim() === "") {
    return { ok: false, output: "search_code: 'root' must be a relative path string." }
  }
  const rootCheck = checkWorkspaceReadPath(boundary, rootRaw)
  if (!rootCheck.allow) {
    return {
      ok: false,
      output: `search_code: ${rootCheck.reason ?? "root is outside the workspace"}`,
    }
  }
  const rootAbs = rootCheck.resolvedPath ?? path.resolve(boundary.workspace, rootRaw)
  try {
    if (!statSync(rootAbs).isDirectory()) {
      return { ok: false, output: "search_code: 'root' must be a directory inside the workspace." }
    }
  } catch {
    return { ok: false, output: "search_code: 'root' does not exist inside the workspace." }
  }
  let include: readonly string[] | undefined
  const includeRaw = input["include"]
  if (includeRaw !== undefined) {
    if (
      !Array.isArray(includeRaw) ||
      includeRaw.some((entry) => typeof entry !== "string" || entry.trim() === "")
    ) {
      return {
        ok: false,
        output: "search_code: 'include' must be an array of non-empty path substrings.",
      }
    }
    include = includeRaw as readonly string[]
  }
  const maxMatchesInput = input["maxMatches"]
  let maxMatches: number = limits.maxMatches
  if (maxMatchesInput !== undefined) {
    if (
      typeof maxMatchesInput !== "number" ||
      !Number.isInteger(maxMatchesInput) ||
      maxMatchesInput < 1 ||
      maxMatchesInput > 200
    ) {
      return {
        ok: false,
        output: "search_code: 'maxMatches' must be an integer between 1 and 200.",
      }
    }
    maxMatches = maxMatchesInput
  }
  const cursor = parseCursor(input["cursor"])
  if ("error" in cursor) return { ok: false, output: `search_code: ${cursor.error}` }

  const listed = collectWorkspaceFilesBFS(boundary.workspace, {
    startDirAbs: rootAbs,
    maxDepth: 8,
    maxCollect: limits.maxFilesScanned,
  })
  let incomplete: string | undefined
  if (listed.hasMore) incomplete = "scan limit reached: file listing truncated"
  const paths = [...listed.entries].sort()
  // Continuation is bound to this exact request and workspace tree identity
  // (path + size + mtime); a changed request/tree refuses the old cursor.
  const requestId = createHash("sha256")
    .update(
      JSON.stringify({
        query,
        root: rootAbs,
        include: include === undefined ? null : [...include].sort(),
        maxMatches,
      }),
    )
    .digest("hex")
    .slice(0, 12)
  const treeHasher = createHash("sha256")
  for (const rel of paths) {
    let stamp = "missing"
    try {
      const stat = statSync(path.join(boundary.workspace, rel))
      stamp = `${stat.size}:${Math.floor(stat.mtimeMs)}`
    } catch {
      stamp = "missing"
    }
    treeHasher.update(rel + "\u0000" + stamp + "\n")
  }
  const treeId = treeHasher.digest("hex").slice(0, 16)
  if (cursor.fileIndex > 0 || cursor.lineIndex > 0) {
    if (cursor.treeId !== treeId) {
      return {
        ok: false,
        output:
          "search_code: cursor is stale because the workspace tree changed; restart the search.",
      }
    }
    if (cursor.requestId !== requestId) {
      return {
        ok: false,
        output: "search_code: cursor is stale because the request changed; restart the search.",
      }
    }
  }

  const deadline = Date.now() + limits.maxElapsedMs
  const matches: CodeSearchMatch[] = []
  const skipped: string[] = []
  let resultBytes = 0
  let scannedBytes = 0
  let scannedFiles = 0
  // R04/C06: resume point is (file, next unread line). stoppedAt/stoppedLine
  // describe the next unread position; every stop guarantees progress.
  let stoppedAt: number | undefined
  let stoppedLine = 0

  for (let index = cursor.fileIndex; index < paths.length; index += 1) {
    if (cancelled()) {
      // R04: cancellation is lossless — resume position = this file's next
      // unread line; anything already matched stays in this result.
      incomplete = "cancelled"
      stoppedAt = index
      stoppedLine = index === cursor.fileIndex ? cursor.lineIndex : 0
      break
    }
    if (Date.now() > deadline) {
      incomplete = "time limit reached while scanning"
      stoppedAt = index
      stoppedLine = index === cursor.fileIndex ? cursor.lineIndex : 0
      break
    }
    if (scannedFiles >= limits.maxFilesScanned) {
      incomplete = "scan limit reached: file count capped"
      stoppedAt = index
      break
    }
    const rel = paths[index]!
    if (include !== undefined && !include.some((filter) => rel.includes(filter))) continue
    // R04: same canonical per-file read policy as read_file, immediately
    // before opening — a validated start dir + ignore rules never substitute
    // for a per-file authorization decision (symlink escapes, protected roots).
    const fileCheck = checkWorkspaceReadPath(boundary, rel)
    if (!fileCheck.allow) {
      skipped.push(`${rel} (read policy denied)`)
      incomplete ??= `read policy skipped: ${rel} (${fileCheck.reason ?? "denied"})`
      continue
    }
    const abs = fileCheck.resolvedPath ?? path.join(boundary.workspace, rel)
    // A search never asks, so it leaves these to read_file, which does.
    if (isSecretsFile(rel) || isSecretsFile(abs)) {
      skipped.push(`${rel} (holds secrets; read_file asks the user first)`)
      incomplete ??= `secrets file skipped: ${rel}`
      continue
    }
    let content: string
    try {
      const stat = statSync(abs)
      if (!stat.isFile()) continue
      if (stat.size > limits.maxFileBytes) {
        skipped.push(`${rel} (over per-file size limit)`)
        incomplete ??= `file size limit skipped: ${rel}`
        // R04: an attempted-but-refused read is still charged against the
        // total byte budget (bounded work even when files are skipped).
        scannedBytes += Math.min(stat.size, limits.maxReadBytesTotal)
        continue
      }
      if (scannedBytes + stat.size > limits.maxReadBytesTotal) {
        incomplete = "scan limit reached: byte budget"
        stoppedAt = index
        break
      }
      const buffer = readFileSync(abs)
      // R04: binary data is charged against the byte budget BEFORE it is
      // skipped — it costs the same read as text and must not be free work.
      scannedBytes += buffer.length
      scannedFiles += 1
      if (buffer.includes(0)) {
        skipped.push(`${rel} (binary)`)
        incomplete ??= `skipped binary input: ${rel}`
        continue
      }
      content = buffer.toString("utf8")
    } catch {
      skipped.push(`${rel} (unreadable)`)
      continue
    }
    const lines = content.split("\n")
    let matchedHere = false
    const startLine = index === cursor.fileIndex ? cursor.lineIndex : 0
    for (let lineIndex = startLine; lineIndex < lines.length; lineIndex += 1) {
      if (cancelled()) {
        incomplete = "cancelled"
        stoppedAt = index
        stoppedLine = lineIndex
        break
      }
      const rawLine = lines[lineIndex]!.replace(/\r$/, "")
      const offset = rawLine.indexOf(query)
      if (offset < 0) continue
      matchedHere = true
      const clean = sanitizeSecretText(rawLine, activeSecret)
      const excerpt = sanitizeSecretText(
        excerptOf(clean, offset + 1, query.length, limits.maxExcerptChars),
        activeSecret,
      )
      const match: CodeSearchMatch = { path: rel, line: lineIndex + 1, column: offset + 1, excerpt }
      const rendered = `${match.path}:${match.line}:${match.column}: ${match.excerpt}`
      if (resultBytes + Buffer.byteLength(rendered) + 1 > limits.maxResultBytes) {
        incomplete = "result byte limit reached"
        // Resume AT this (unemitted) match — never skip to the next file.
        stoppedAt = index
        stoppedLine = lineIndex
        break
      }
      matches.push(match)
      resultBytes += Buffer.byteLength(rendered) + 1
      if (matches.length >= maxMatches) {
        incomplete = "match limit reached"
        // Resume at the FOLLOWING line in the same file.
        stoppedAt = index
        stoppedLine = lineIndex + 1
        break
      }
    }
    if (stoppedAt !== undefined) break
    if (matchedHere) {
      // first match per line is reported; all matching lines are scanned
    }
  }

  const header = `search_code: ${matches.length} match(es) for literal ${JSON.stringify(query)}`
  const footer: string[] = []
  if (incomplete !== undefined) footer.push(`incomplete: ${incomplete}`)
  // R04: stoppedAt is always the index of the next UNREAD file (or the
  // current file at stoppedLine), so any stoppedAt < paths.length has work
  // left — including the last file when it was never opened.
  const hasMore = stoppedAt !== undefined && stoppedAt < paths.length
  const nextCursor =
    hasMore && stoppedAt !== undefined
      ? `v2:${treeId}:${stoppedAt}:${stoppedLine}:${requestId}`
      : undefined
  if (nextCursor !== undefined) footer.push(`cursor: ${nextCursor}`)
  if (skipped.length > 0) {
    const shown = skipped.slice(0, 10).join(", ")
    const more = skipped.length > 10 ? `, +${skipped.length - 10} more` : ""
    footer.push(`skipped: ${shown}${more}`)
  }
  if (matches.length === 0 && incomplete === undefined) footer.push("no matches")
  const outputLines = [
    header,
    ...matches.map((m) => `${m.path}:${m.line}:${m.column}: ${m.excerpt}`),
    ...footer,
  ]
  const result: CodeSearchResult = {
    ok: true,
    output: sanitizeSecretText(outputLines.join("\n"), activeSecret),
    matches,
    ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
    ...(incomplete !== undefined ? { incomplete } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
  }
  return result
}
