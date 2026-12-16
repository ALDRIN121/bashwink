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
export function renderStreamingPreview(
  text: string,
  activeSecret?: string,
  window = 160,
): string {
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
