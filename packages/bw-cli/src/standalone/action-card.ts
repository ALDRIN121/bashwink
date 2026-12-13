/**
 * Accessible pre-execution risk notices (BW-096).
 *
 * Renders one action card BEFORE dispatch/approval: a level token (LOW / MEDIUM /
 * HIGH / BLOCKED), the tool and target, purpose, scope, and policy reasons.
 * The card is plain text by construction — no ANSI — so identical content is
 * readable at any width, with NO_COLOR, or in redirected output. Color is the
 * caller's decoration of the level token only; meaning never depends on it.
 *
 * Semantics (docs/bashwink/HARNESS_ROADMAP.md, Guardian and user control):
 * - LOW: announce compactly.
 * - MEDIUM: explain impact; the mode table decides.
 * - HIGH: pause for an explicit single-use decision; no Always grant.
 * - BLOCKED: no execution and NO approval affordance — the card says why and
 *   offers no acceptance keys. Blocked actions never reach a prompt at runtime;
 *   this rendering exists for event/log surfaces and defense in depth.
 */

export type ActionCardLevel = "green" | "yellow" | "red" | "blocked"

export interface ActionCardInput {
  readonly level: ActionCardLevel
  readonly risk?: "low" | "medium" | "high"
  readonly tool: string
  readonly target?: string
  readonly purpose?: string
  /** Who/what authorized this action (user, saved rule, policy auto-allow). */
  readonly actor?: string
  /** What will happen / what can be undone. */
  readonly impact?: string
  /** How to recover or stop (undo hint, cancel key). */
  readonly recovery?: string
  /** Policy boundary aperture (workspace scope label). */
  readonly boundary?: string
  readonly scope?: string
  readonly reasons?: readonly string[]
  /** Exact safe-to-display command line for run_command actions. */
  readonly commandLine?: string
  readonly cwd?: string
}

const LEVEL_LABEL: Record<ActionCardLevel, string> = {
  green: "LOW",
  yellow: "MEDIUM",
  red: "HIGH",
  blocked: "BLOCKED",
}

function wrapText(text: string, width: number, indent: string): string[] {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean === "") return []
  const budget = Math.max(8, width - indent.length)
  const lines: string[] = []
  let current = ""
  for (const word of clean.split(" ")) {
    const next = current === "" ? word : `${current} ${word}`
    if (next.length <= budget) {
      current = next
    } else {
      if (current !== "") lines.push(indent + current)
      // Hard-truncate a single over-long token rather than overflow the column.
      current = word.length > budget ? word.slice(0, budget) : word
    }
  }
  if (current !== "") lines.push(indent + current)
  return lines
}

export function levelLabel(level: ActionCardLevel): string {
  return LEVEL_LABEL[level]
}

/**
 * Render the card as plain-text lines fitting `width` columns (40/80/120 all
 * supported; narrower budgets wrap rather than overflow). No ANSI escapes.
 */
export function renderActionCard(input: ActionCardInput, width: number): string[] {
  const w = Math.max(24, Math.floor(width))
  const label = LEVEL_LABEL[input.level]
  const targetPart = input.target !== undefined && input.target !== "" ? `  ${input.target}` : ""
  const header = `${label}  ${input.tool}${targetPart}`

  const lines: string[] = [header.length > w ? header.slice(0, w) : header]

  const purpose = input.purpose?.trim() ? input.purpose : "Purpose not provided"
  lines.push(...wrapText(`Purpose  ${purpose}`, w, "         "))
  if (input.actor !== undefined && input.actor.trim() !== "") {
    lines.push(...wrapText(`Actor    ${input.actor}`, w, "         "))
  }
  if (input.impact !== undefined && input.impact.trim() !== "") {
    lines.push(...wrapText(`Impact   ${input.impact}`, w, "         "))
  }
  if (input.scope !== undefined && input.scope.trim() !== "") {
    lines.push(...wrapText(`Scope    ${input.scope}`, w, "         "))
  }
  if (input.boundary !== undefined && input.boundary.trim() !== "") {
    lines.push(...wrapText(`Boundary ${input.boundary}`, w, "         "))
  }
  if (input.recovery !== undefined && input.recovery.trim() !== "") {
    lines.push(...wrapText(`Recovery ${input.recovery}`, w, "         "))
  }
  if (input.commandLine !== undefined && input.commandLine.trim() !== "") {
    lines.push(...wrapText(`$ ${input.commandLine}`, w, "  "))
  }
  if (input.cwd !== undefined && input.cwd.trim() !== "") {
    lines.push(...wrapText(`Dir      ${input.cwd}`, w, "         "))
  }
  for (const reason of input.reasons ?? []) {
    lines.push(...wrapText(`Why      ${reason}`, w, "         "))
  }
  if (input.level === "blocked") {
    lines.push(...wrapText("Blocked: no approval is available for this action.", w, "         "))
  } else if (input.level === "red") {
    lines.push(...wrapText("High risk: a fresh single-use decision is required.", w, "         "))
  }
  return lines
}

/** True when the level must never present an approval affordance. */
export function levelAllowsApproval(level: ActionCardLevel): boolean {
  return level !== "blocked"
}
