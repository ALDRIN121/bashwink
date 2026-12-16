/**
 * R06: explicit, per-endpoint capability profile.
 *
 * A preset in the catalog is NOT a capability claim. This module states what
 * Bashwink actually implements for each transport family, with four distinct
 * states: "supported", "unknown" (implemented but not measured for this
 * endpoint/model), "unsupported", and (for text-only mode) a separate flag.
 * Never infer agent capability from a successful text exchange alone.
 */
import type { WireProtocol } from "./types.ts"
import { modelUsesMaxCompletionTokens } from "./provider.ts"

export type CapabilityState = "supported" | "unknown" | "unsupported"

export interface ProviderCapabilityProfile {
  /** Wire family actually used by the request builder. */
  readonly transport: "chat-completions" | "anthropic-messages"
  readonly wireProtocol: WireProtocol
  /** Tool selection + argument round-trip implemented for this wire family. */
  readonly toolRoundTrip: CapabilityState
  /** Streaming response parsing implemented. */
  readonly streaming: CapabilityState
  /** Usage trailer parsed from a streaming response. */
  readonly streamUsageTrailer: CapabilityState
  /** Field name the request builder sends for the output-token cap. */
  readonly outputLimitParam: "max_tokens" | "max_completion_tokens"
  /** Context window of this specific model: never assumed from a preset. */
  readonly contextLimit: CapabilityState
  /** Sampling/decoding fields the request builder may send. */
  readonly samplingOptions: readonly string[]
  /** True when the profile is text-only (no tool round trip advertised). */
  readonly textOnly: boolean
}

export const TRANSPORT_CAPABILITIES = {
  "openai-chat": {
    transport: "chat-completions",
    toolRoundTrip: "supported",
    streaming: "supported",
    streamUsageTrailer: "unknown",
    contextLimit: "unknown",
    samplingOptions: ["temperature"],
  },
  "anthropic-messages": {
    transport: "anthropic-messages",
    toolRoundTrip: "supported",
    streaming: "supported",
    streamUsageTrailer: "supported",
    contextLimit: "unknown",
    samplingOptions: ["temperature"],
  },
} as const satisfies Record<
  WireProtocol,
  {
    readonly transport: ProviderCapabilityProfile["transport"]
    readonly toolRoundTrip: CapabilityState
    readonly streaming: CapabilityState
    readonly streamUsageTrailer: CapabilityState
    readonly contextLimit: CapabilityState
    readonly samplingOptions: readonly string[]
  }
>

/**
 * Capability profile for a concrete endpoint/model pair. The output-limit
 * field is model-specific for Chat Completions (o-series/gpt-5 need
 * `max_completion_tokens`); Anthropic always keeps `max_tokens`.
 */
export function providerCapabilityProfile(input: {
  readonly wireProtocol?: WireProtocol | undefined
  readonly model: string
  readonly textOnly?: boolean | undefined
}): ProviderCapabilityProfile {
  const wireProtocol: WireProtocol = input.wireProtocol ?? "openai-chat"
  const base = TRANSPORT_CAPABILITIES[wireProtocol]
  const outputLimitParam: ProviderCapabilityProfile["outputLimitParam"] =
    wireProtocol === "anthropic-messages"
      ? "max_tokens"
      : modelUsesMaxCompletionTokens(input.model)
        ? "max_completion_tokens"
        : "max_tokens"
  const textOnly = input.textOnly === true
  return {
    wireProtocol,
    transport: base.transport,
    toolRoundTrip: textOnly ? "unsupported" : base.toolRoundTrip,
    streaming: base.streaming,
    streamUsageTrailer: base.streamUsageTrailer,
    outputLimitParam,
    contextLimit: base.contextLimit,
    samplingOptions: base.samplingOptions,
    textOnly,
  }
}
