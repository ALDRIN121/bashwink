/**
 * T17: streaming preview sanitization. The preview may only display text that
 * is already decidable: a known secret pattern spanning chunk boundaries, an
 * unterminated private-key block, a partial active secret or a lone trailing
 * surrogate (UTF-8 boundary) is withheld until more input arrives. Final
 * sanitization still runs on the complete response.
 */
import { sanitizeSecretText } from "./security.ts"

const PREFIXES = [
  "sk-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "github_pat_",
  "AKIA",
  "xoxb-",
  "xoxa-",
  "xoxp-",
  "xoxr-",
  "xoxs-",
  "Bearer ",
  "-----BEGIN ",
  "-----END ",
] as const

function tokenTailHeld(text: string): number {
  let hold = text.length
  const holdFrom = (index: number) => {
    if (index >= 0 && index < hold) hold = index
  }
  // 1. Partial known-prefix at the very end (e.g. trailing "sk", "AKI").
  for (const prefix of PREFIXES) {
    const max = Math.min(prefix.length - 1, text.length)
    for (let k = max; k >= 1; k -= 1) {
      if (text.endsWith(prefix.slice(0, k))) {
        holdFrom(text.length - k)
        break
      }
    }
  }
  // 2. An already-started credential whose terminator has not arrived yet.
  const skIndex = text.lastIndexOf("sk-")
  if (skIndex >= 0 && /^sk-[A-Za-z0-9_-]*$/.test(text.slice(skIndex))) holdFrom(skIndex)
  for (const prefix of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]) {
    const index = text.lastIndexOf(prefix)
    if (index >= 0 && /^gh[pousr]_[A-Za-z0-9]*$/.test(text.slice(index))) holdFrom(index)
  }
  const patIndex = text.lastIndexOf("github_pat_")
  if (patIndex >= 0 && /^github_pat_[A-Za-z0-9_]*$/.test(text.slice(patIndex))) holdFrom(patIndex)
  const akiaIndex = text.lastIndexOf("AKIA")
  if (akiaIndex >= 0) {
    const tail = text.slice(akiaIndex)
    if (/^AKIA[0-9A-Z]*$/.test(tail) && (tail.length < 20 || /^AKIA[0-9A-Z]{16}$/.test(tail))) {
      holdFrom(akiaIndex)
    }
  }
  for (const prefix of ["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"]) {
    const index = text.lastIndexOf(prefix)
    if (index >= 0 && /^xox[baprs]-[A-Za-z0-9-]*$/.test(text.slice(index))) holdFrom(index)
  }
  const bearer = /Bearer\s+[A-Za-z0-9._~+/-]*=*$/i.exec(text)
  if (bearer !== null) holdFrom(bearer.index)
  // 3. Private key block: hold from the last BEGIN until its END block exists.
  const beginIndex = text.lastIndexOf("-----BEGIN ")
  if (beginIndex >= 0) {
    const tail = text.slice(beginIndex)
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/.test(tail)) {
      holdFrom(beginIndex)
    }
  }
  return hold
}

/** Render the safe tail of a cumulative streamed response for preview. */
export function renderStreamingPreview(text: string, activeSecret?: string, window = 160): string {
  let hold = tokenTailHeld(text)
  // Active literal secret: withhold the longest suffix that could still grow
  // into the secret; once the full secret exists sanitizeSecretText redacts it.
  if (activeSecret !== undefined && activeSecret.length >= 4) {
    const max = Math.min(activeSecret.length - 1, text.length)
    for (let k = max; k >= 1; k -= 1) {
      if (text.endsWith(activeSecret.slice(0, k))) {
        hold = Math.min(hold, text.length - k)
        break
      }
    }
    if (text.includes(activeSecret)) {
      // complete secret present and redacted by sanitize; no need to hold its tail
    }
  }
  const safeRaw = text.slice(0, hold)
  const sanitized = sanitizeSecretText(safeRaw, activeSecret)
  // Incremental UTF-8/UTF-16: never render a lone trailing high surrogate.
  let trimmed = sanitized
  if (trimmed.length > 0) {
    const code = trimmed.charCodeAt(trimmed.length - 1)
    if (code >= 0xd800 && code <= 0xdbff) trimmed = trimmed.slice(0, -1)
  }
  return trimmed.slice(-window)
}

/**
 * R05/T17: incremental streaming preview with bounded state.
 *
 * `renderStreamingPreview` re-scans and re-sanitizes the CUMULATIVE response
 * on every chunk — O(n²) work over a long response. This session keeps only
 * the unresolved tail (the suffix that `tokenTailHeld` is still withholding)
 * plus the last rendered window. Each `update` processes only the new delta,
 * so total work is linear in the response length and near-zero once a chunk
 * is fully safe.
 *
 * Contract: `update(text)` receives the cumulative response so far. A shorter
 * text is treated as a fresh response (state reset).
 */
export interface StreamingPreviewStats {
  readonly updates: number
  /** Characters of new input actually examined (sum of deltas, not cumulative). */
  readonly newCharsProcessed: number
  /** Peak size of the withheld unresolved tail (bounded by MAX_PENDING_CHARS). */
  readonly peakPendingChars: number
  /** Cumulative length at which the first safe output became visible. */
  readonly firstSafeOutputAt: number | undefined
}

export interface StreamingPreviewSession {
  update(cumulativeText: string): string
  readonly stats: StreamingPreviewStats
}

/** Cap on withheld unresolved text: pathological unterminated blocks never grow memory. */
export const MAX_PENDING_CHARS = 64 * 1024

const TERMINAL_KEY_BLOCK_END =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----$/

function heldSuffixLength(buffer: string, activeSecret?: string): number {
  let hold = tokenTailHeld(buffer)
  // An END line that is the very last thing seen is not yet decidable: the
  // one-shot sanitizer only redacts the block once a following boundary char
  // arrives (redaction needs the trailing context). Hold the block one more
  // chunk instead of emitting raw key bytes that can never be recalled.
  const terminalBlock = TERMINAL_KEY_BLOCK_END.exec(buffer)
  if (terminalBlock !== null) hold = Math.min(hold, terminalBlock.index)
  if (activeSecret !== undefined && activeSecret.length >= 4) {
    const max = Math.min(activeSecret.length - 1, buffer.length)
    for (let k = max; k >= 1; k -= 1) {
      if (buffer.endsWith(activeSecret.slice(0, k))) {
        hold = Math.min(hold, buffer.length - k)
        break
      }
    }
  }
  return hold
}

export function createStreamingPreview(
  options: {
    readonly activeSecret?: string | undefined
    readonly window?: number | undefined
  } = {},
): StreamingPreviewSession {
  const activeSecret = options.activeSecret
  const windowSize = options.window ?? 160
  let lastTextLength = 0
  let pending = ""
  let recentSafe = ""
  let safeTotal = 0
  let updates = 0
  let newCharsProcessed = 0
  let peakPendingChars = 0
  let firstSafeOutputAt: number | undefined
  // Once an unresolved fragment has exceeded the cap, the dropped prefix can
  // never be safely re-emitted: the session stays withheld until reset.
  let stuckWithheld = false

  return {
    update(cumulativeText: string): string {
      updates += 1
      const text = String(cumulativeText)
      if (text.length < lastTextLength) {
        // Not a continuation — reset and reprocess from the start.
        lastTextLength = 0
        pending = ""
        recentSafe = ""
        safeTotal = 0
        firstSafeOutputAt = undefined
        stuckWithheld = false
      }
      const delta = text.slice(lastTextLength)
      lastTextLength = text.length
      newCharsProcessed += delta.length
      pending += delta
      if (pending.length > MAX_PENDING_CHARS) {
        // Bounded state: drop the oldest withheld overflow. If the fragment
        // is unresolved from its very first char (e.g. an unterminated key
        // block), dropping the prefix must NOT turn the remainder into
        // "safe" text — it stays withheld from preview until reset. Final
        // output is still sanitized end-to-end.
        const overflowHold = heldSuffixLength(pending, activeSecret)
        if (overflowHold === 0) stuckWithheld = true
        pending = pending.slice(pending.length - MAX_PENDING_CHARS)
      }
      if (stuckWithheld) {
        peakPendingChars = Math.max(peakPendingChars, pending.length)
        return recentSafe
      }
      const hold = heldSuffixLength(pending, activeSecret)
      let safeNew = pending.slice(0, hold)
      pending = pending.slice(hold)
      if (safeNew.length > 0) {
        const code = safeNew.charCodeAt(safeNew.length - 1)
        if (code >= 0xd800 && code <= 0xdbff) {
          // Never render a lone trailing high surrogate; wait for its pair.
          pending = safeNew.slice(-1) + pending
          safeNew = safeNew.slice(0, -1)
        }
      }
      const cleanNew = safeNew.length > 0 ? sanitizeSecretText(safeNew, activeSecret) : ""
      if (cleanNew.length > 0) {
        if (firstSafeOutputAt === undefined) firstSafeOutputAt = safeTotal + safeNew.length
        recentSafe = (recentSafe + cleanNew).slice(-windowSize)
      }
      safeTotal += safeNew.length
      peakPendingChars = Math.max(peakPendingChars, pending.length)
      return recentSafe
    },
    get stats() {
      return { updates, newCharsProcessed, peakPendingChars, firstSafeOutputAt }
    },
  }
}
