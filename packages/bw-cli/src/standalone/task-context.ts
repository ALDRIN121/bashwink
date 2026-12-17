// R05 / T17: context builder helpers extracted from runTask (behavior-preserving).
// One place owns how task context is assembled, capped and compacted so the
// loop body only sequences provider turns, tool dispatch and settlement.
import { compactContextWindow } from "./context-window.ts"
import type { ChatMessage } from "./types.ts"

/** Default provider context window when neither env nor config sets one. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000

/**
 * Token target for the request context: an explicit env override wins over
 * the configured window; both unset means the 256k default; the usable
 * target is 60% of the window (headroom for the response and tool schemas).
 */
export function contextTokenCap(
  configuredContextWindow: number | undefined,
  configContextWindow: number | undefined,
): number {
  const contextWindow = configuredContextWindow ?? configContextWindow
  return contextWindow === undefined
    ? DEFAULT_CONTEXT_WINDOW_TOKENS
    : Math.max(1, Math.floor(contextWindow * 0.6))
}

/**
 * Initial conversation for a task: system prompt, prior non-system history and
 * the true task pinned by stable identity (`task:<runId>`) so compaction
 * protects it ahead of any later system-generated user-role notice.
 */
export function initialTaskMessages(input: {
  readonly systemPrompt: string
  readonly history?: readonly ChatMessage[] | undefined
  readonly prompt: string
  readonly runId: string
}): ChatMessage[] {
  return [
    { role: "system", content: input.systemPrompt },
    ...(input.history ?? []).filter((msg) => msg.role !== "system"),
    { role: "user", content: input.prompt, messageId: `task:${input.runId}` },
  ]
}

export interface ContextCompactionSummary {
  readonly beforeTokens: number
  readonly afterTokens: number
}

export interface FittedContext {
  readonly compaction?: ContextCompactionSummary
  /** True when the protected core alone still exceeds the cap after compaction. */
  readonly overCap: boolean
}

/**
 * Bound the request context to `contextCap`: compact in place (evicting
 * complete older turns, never the protected core) and re-estimate the final
 * request. `overCap` tells the caller to stop visibly instead of dispatching.
 */
export function fitContextToCap(input: {
  readonly messages: ChatMessage[]
  readonly contextCap: number
  readonly estimate: (messages: readonly ChatMessage[]) => number
}): FittedContext {
  const result = compactContextWindow(input.messages, input.contextCap, input.estimate)
  if (result !== undefined) {
    input.messages.splice(0, input.messages.length, ...result.messages)
  }
  const overCap = input.estimate(input.messages) > input.contextCap
  return {
    ...(result === undefined
      ? {}
      : { compaction: { beforeTokens: result.beforeTokens, afterTokens: result.afterTokens } }),
    overCap,
  }
}
