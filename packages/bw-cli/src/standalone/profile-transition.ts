import type { SessionRecord } from "./session.ts"
import type { StandaloneConfig, WireProtocol } from "./types.ts"

export interface DestinationIdentity {
  readonly endpointType: string
  readonly protocol: WireProtocol | string
  readonly origin: string
  readonly basePath: string
  readonly model: string
  readonly deployment: string | undefined
  readonly keyReference: string | undefined
  readonly headersDigest: string | undefined
}

export interface DestinationComparison {
  readonly changed: boolean
  readonly reasons: readonly string[]
  readonly previous?: DestinationIdentity
  readonly next: DestinationIdentity
}

function parseBaseUrl(raw: string): { origin: string; basePath: string } {
  try {
    const url = new URL(raw)
    return { origin: url.origin, basePath: url.pathname.replace(/\/+$/, "") || "/" }
  } catch {
    return { origin: raw, basePath: "" }
  }
}

function credentialReference(config: StandaloneConfig): string | undefined {
  const c = config.credential
  if (c.kind === "env") return `env:${c.variable}`
  if (c.kind === "file") return `file:${c.path}`
  return undefined
}

export function describeDestination(config: StandaloneConfig): DestinationIdentity {
  const { origin, basePath } = parseBaseUrl(config.baseURL)
  return {
    endpointType: config.endpointType,
    protocol: config.wireProtocol ?? "openai-chat",
    origin,
    basePath,
    model: config.model,
    deployment: config.providerId,
    keyReference: credentialReference(config),
    headersDigest: config.headers ? JSON.stringify(config.headers) : undefined,
  }
}

export function compareDestinations(
  previous: StandaloneConfig | undefined,
  next: StandaloneConfig,
): DestinationComparison {
  const nextIdentity = describeDestination(next)
  if (!previous) {
    return { changed: true, reasons: ["no-prior-destination"], next: nextIdentity }
  }
  const prevIdentity = describeDestination(previous)
  const reasons: string[] = []
  if (prevIdentity.origin !== nextIdentity.origin) reasons.push("origin")
  if (prevIdentity.basePath !== nextIdentity.basePath) reasons.push("base-path")
  if (prevIdentity.protocol !== nextIdentity.protocol) reasons.push("protocol")
  if (prevIdentity.endpointType !== nextIdentity.endpointType) reasons.push("endpoint-type")
  if (prevIdentity.model !== nextIdentity.model) reasons.push("model")
  if (prevIdentity.deployment !== nextIdentity.deployment) reasons.push("deployment")
  if (prevIdentity.keyReference !== nextIdentity.keyReference) reasons.push("key-reference")
  if (prevIdentity.headersDigest !== nextIdentity.headersDigest) reasons.push("headers")
  return { changed: reasons.length > 0, reasons, previous: prevIdentity, next: nextIdentity }
}

export function describeRecipient(identity: DestinationIdentity): string {
  const base =
    identity.basePath === "/" ? `${identity.origin}/` : `${identity.origin}${identity.basePath}`
  return [
    base,
    identity.protocol,
    identity.deployment ?? "default deployment",
    `model ${identity.model}`,
    identity.keyReference ?? "no stored key",
  ].join(" / ")
}

export interface SessionTransferSummary {
  readonly turns: number
  readonly approximateChars: number
  readonly categories: readonly string[]
}

export type TransitionChoice = "fresh" | "transfer" | "cancel"

export function summarizeSessionPayload(session: SessionRecord): SessionTransferSummary {
  const turns = session.turns.length
  const payload = {
    messages: session.messages,
    turns: session.turns,
    ...(session.historyArchive === undefined ? {} : { historyArchive: session.historyArchive }),
  }
  const approximateChars = JSON.stringify(payload).length
  const categories: string[] = []
  if (turns > 0 || session.messages.length > 0) {
    categories.push("conversation turns with prompts and tool outputs")
  }
  if (session.historyArchive !== undefined) categories.push("compaction history archive")
  if (session.turns.some((turn) => turn.checkpoints.length > 0)) categories.push("file checkpoints")
  return { turns, approximateChars, categories }
}

export interface SanitizedTransitionEvent {
  readonly kind: "destination-transition"
  readonly at: string
  readonly choice: TransitionChoice
  readonly reasons: readonly string[]
  readonly previousOrigin?: string
  readonly nextOrigin: string
  readonly previousModel?: string
  readonly nextModel: string
  readonly turns: number
  readonly approximateChars: number
}

export function buildTransitionEvent(
  comparison: DestinationComparison,
  summary: SessionTransferSummary,
  choice: TransitionChoice,
  at: string,
): SanitizedTransitionEvent {
  return {
    kind: "destination-transition",
    at,
    choice,
    reasons: comparison.reasons,
    ...(comparison.previous === undefined ? {} : { previousOrigin: comparison.previous.origin }),
    nextOrigin: comparison.next.origin,
    ...(comparison.previous === undefined ? {} : { previousModel: comparison.previous.model }),
    nextModel: comparison.next.model,
    turns: summary.turns,
    approximateChars: summary.approximateChars,
  }
}

export interface DestinationTransitionPlan {
  readonly changed: boolean
  readonly comparison: DestinationComparison
  readonly summary: SessionTransferSummary
}

export function planDestinationTransition(
  previous: StandaloneConfig | undefined,
  next: StandaloneConfig,
  session: SessionRecord,
): DestinationTransitionPlan {
  const comparison = compareDestinations(previous, next)
  return { changed: comparison.changed, comparison, summary: summarizeSessionPayload(session) }
}

export interface TransitionChoicePrompt {
  readonly write: (text: string) => void
  readonly askText: (prompt: string) => Promise<string | null>
}

export const TRANSITION_PROMPT =
  "Choose how to continue: [fresh] new session (default), transfer (send this session's history to the next recipient), or cancel (keep the current destination): "

export function parseTransitionChoiceAnswer(answer: string | null): TransitionChoice {
  if (answer === null) return "cancel"
  const clean = answer.trim().toLowerCase()
  if (clean === "" || clean === "fresh" || clean === "f" || clean === "y" || clean === "yes") {
    return "fresh"
  }
  if (clean === "transfer" || clean === "t") return "transfer"
  return "cancel"
}

export function transitionExplanation(
  comparison: DestinationComparison,
  summary: SessionTransferSummary,
): string {
  const previous =
    comparison.previous === undefined ? "(none)" : describeRecipient(comparison.previous)
  const next = describeRecipient(comparison.next)
  const categories = summary.categories.length > 0 ? ` (${summary.categories.join("; ")})` : ""
  const lines = [
    `Provider destination changed (${comparison.reasons.join(", ")}).`,
    `  Previous recipient: ${previous}`,
    `  Next recipient:     ${next}`,
    `  Current session: ${summary.turns} turn(s), ~${summary.approximateChars} characters of history${categories}`,
    "  A fresh session keeps this history local to the previous recipient; transferring sends it to the next one.",
  ]
  return lines.join("\n") + "\n"
}

export async function resolveTransitionChoice(
  prompt: TransitionChoicePrompt,
  comparison: DestinationComparison,
  summary: SessionTransferSummary,
): Promise<TransitionChoice> {
  prompt.write(transitionExplanation(comparison, summary))
  const answer = await prompt.askText(TRANSITION_PROMPT)
  return parseTransitionChoiceAnswer(answer)
}
