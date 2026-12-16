import type { ChatMessage } from "./types.ts"

export interface ContextWindowResult {
  readonly messages: readonly ChatMessage[]
  readonly beforeTokens: number
  readonly afterTokens: number
  readonly changed: number
}

function lastUserIndex(messages: readonly ChatMessage[]): number {
  let found = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]!.role === "user") found = i
  }
  return found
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

  const activeIndex = lastUserIndex(current)
  const shrinkBoundary = activeIndex < 0 ? current.length : activeIndex
  for (let i = 1; i < shrinkBoundary; i += 1) {
    const next = shrinkPayload(current[i]!)
    if (next !== undefined) {
      current[i] = next
      changed += 1
    }
  }

  while (estimate(current) > maxContextTokens) {
    const active = lastUserIndex(current)
    const end = active < 0 ? current.length : active
    if (end <= 1) break
    const groups = buildGroups(current, 1, end)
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
