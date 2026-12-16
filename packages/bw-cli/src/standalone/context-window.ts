import type { ChatMessage } from "./types.ts"

export interface ContextWindowResult {
  readonly messages: readonly ChatMessage[]
  readonly beforeTokens: number
  readonly afterTokens: number
  readonly changed: number
}

const SYNTHETIC_RETRY_PREFIX = "Diagnosis authorized one revised attempt:"

function isSyntheticRetryNotice(message: ChatMessage): boolean {
  return (
    message.role === "user" &&
    message.content.startsWith(SYNTHETIC_RETRY_PREFIX) &&
    (message as { messageId?: string }).messageId === undefined
  )
}

function lastUserIndex(messages: readonly ChatMessage[]): number {
  let found = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]!.role === "user") found = i
  }
  return found
}

/**
 * R05/C11: indices that must survive compaction — every user message with a
 * stable messageId (the true task + amendments), plus the last unlabelled
 * user message when no ids exist (legacy fallback). Synthetic retry notices
 * are never protected merely for being last.
 */
function protectedIndices(messages: readonly ChatMessage[]): ReadonlySet<number> {
  const protectedSet = new Set<number>()
  let sawId = false
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!
    if (m.role === "user" && (m as { messageId?: string }).messageId !== undefined) {
      protectedSet.add(i)
      sawId = true
    }
  }
  if (!sawId) {
    // Legacy shape (incl. the C11 helper fixture): pin the last NON-synthetic
    // user message, so a trailing diagnosis reminder cannot displace the task.
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!
      if (m.role === "user" && !isSyntheticRetryNotice(m)) {
        protectedSet.add(i)
        break
      }
    }
  }
  return protectedSet
}

function shrinkPayload(message: ChatMessage): ChatMessage | undefined {
  if (message.role === "tool" && message.content.length > 500) {
    const head = message.content.slice(0, 140).replace(/\s+/g, " ")
    return {
      ...message,
      content: `[compacted prior tool output: ${message.name} (${message.isError ? "error" : "ok"}, ${message.content.length} chars; head: ${head}...)]`,
    }
  }
  if (message.role === "assistant" && message.content.length > 1000) {
    return {
      ...message,
      content: `${message.content.slice(0, 400)}\n...[compacted prior assistant response]`,
    }
  }
  return undefined
}

function buildGroups(
  messages: readonly ChatMessage[],
  start: number,
  end: number,
): Array<[number, number]> {
  const groups: Array<[number, number]> = []
  let i = start
  while (i < end) {
    const message = messages[i]!
    if (message.role === "assistant" && (message.toolCalls?.length ?? 0) > 0) {
      let j = i + 1
      while (j < end && messages[j]!.role === "tool") j += 1
      groups.push([i, j])
      i = j
    } else {
      groups.push([i, i + 1])
      i += 1
    }
  }
  return groups
}

export function compactContextWindow(
  messages: readonly ChatMessage[],
  maxContextTokens: number,
  estimate: (messages: readonly ChatMessage[]) => number,
): ContextWindowResult | undefined {
  if (estimate(messages) <= maxContextTokens) return undefined
  const beforeTokens = estimate(messages)
  const current: ChatMessage[] = [...messages]
  let changed = 0

  const protectedSet = protectedIndices(current)
  const firstProtected = protectedSet.size === 0 ? -1 : Math.min(...protectedSet)
  const shrinkBoundary = firstProtected < 0 ? current.length : firstProtected
  for (let i = 1; i < shrinkBoundary; i += 1) {
    const next = shrinkPayload(current[i]!)
    if (next !== undefined) {
      current[i] = next
      changed += 1
    }
  }

  // R05: precompute group costs once, then drop a prefix of evictable
  // groups in one pass (was: rescan+splice per eviction).
  while (estimate(current) > maxContextTokens) {
    const prot = protectedIndices(current)
    const boundary = prot.size === 0 ? current.length : Math.min(...prot)
    if (boundary <= 1) break
    const groups = buildGroups(current, 1, boundary)
    if (groups.length === 0) break
    const first = groups[0]!
    const start = first[0]
    const stop = first[1]
    current.splice(start, stop - start)
    changed += stop - start
  }

  if (estimate(current) > maxContextTokens) {
    for (let i = lastUserIndex(current) + 1; i < current.length; i += 1) {
      if (estimate(current) <= maxContextTokens) break
      const next = shrinkPayload(current[i]!)
      if (next !== undefined) {
        current[i] = next
        changed += 1
      }
    }
  }
  if (changed === 0) return undefined
  return { messages: current, beforeTokens, afterTokens: estimate(current), changed }
}
