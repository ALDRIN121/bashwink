import assert from "node:assert/strict"
import test from "node:test"
import {
  levelAllowsApproval,
  levelLabel,
  renderActionCard,
} from "../../src/standalone/action-card.ts"

test("BW-096: card renders level, tool, target and purpose at 40/80/120 columns", () => {
  for (const width of [40, 80, 120]) {
    const lines = renderActionCard(
      {
        level: "yellow",
        risk: "medium",
        tool: "edit_file",
        target: "src/csv.ts",
        purpose: "Quote multiline fields containing commas or newlines",
        scope: "One tracked file, no new dependency",
        reasons: ["Reversible in-scope edit"],
      },
      width,
    )
    assert.ok(lines[0]!.startsWith("MEDIUM"), `width ${width}: ${lines[0]}`)
    assert.ok(
      lines.some((l) => l.includes("src/csv.ts")),
      `width ${width} target`,
    )
    assert.ok(
      lines.some((l) => l.includes("Quote multiline")),
      `width ${width} purpose`,
    )
    for (const line of lines) {
      assert.ok(line.length <= width, `width ${width} overflow: ${line.length} ${line}`)
      assert.ok(!line.includes(String.fromCharCode(27)), "card must be plain text (no ANSI)")
    }
  }
})

test("BW-096: levels map to LOW/MEDIUM/HIGH/BLOCKED labels", () => {
  assert.equal(levelLabel("green"), "LOW")
  assert.equal(levelLabel("yellow"), "MEDIUM")
  assert.equal(levelLabel("red"), "HIGH")
  assert.equal(levelLabel("blocked"), "BLOCKED")
})

test("BW-096: card renders actor, impact, boundary, recovery fields", () => {
  const lines = renderActionCard(
    {
      level: "yellow",
      tool: "run_command",
      target: "node --test a.test.cjs",
      purpose: "run the bound suite",
      actor: "policy auto-allow (no prompt in this mode)",
      impact: "executes without a prompt in the current permission mode",
      boundary: "workspace scope fence",
      recovery: "switch permission mode to manual to require prompts",
      reasons: ["known test runner"],
    },
    80,
  )
  const text = lines.join("\n")
  assert.match(text, /Actor\s+policy auto-allow/)
  assert.match(text, /Impact\s+executes without/)
  assert.match(text, /Boundary workspace scope fence/)
  assert.match(text, /Recovery switch permission mode/)
})

test("BW-096: BLOCKED offers no approval; HIGH states the single-use requirement", () => {
  const blocked = renderActionCard(
    { level: "blocked", tool: "run_command", commandLine: "rm -rf /", reasons: ["destructive"] },
    80,
  )
  assert.ok(blocked[0]!.startsWith("BLOCKED"))
  assert.ok(blocked.some((l) => l.includes("no approval is available")))
  assert.equal(levelAllowsApproval("blocked"), false)
  assert.equal(levelAllowsApproval("red"), true)

  const high = renderActionCard(
    { level: "red", risk: "high", tool: "run_command", commandLine: "node -e process.exit(0)" },
    80,
  )
  assert.ok(high[0]!.startsWith("HIGH"))
  assert.ok(high.some((l) => l.includes("single-use")))
})

test("BW-096: missing purpose is stated, never silently omitted", () => {
  const lines = renderActionCard({ level: "green", tool: "read_file", target: "a.txt" }, 40)
  assert.ok(lines.some((l) => l.includes("Purpose not provided")))
})

test("BW-096: long tokens wrap or truncate within the column budget", () => {
  const lines = renderActionCard(
    {
      level: "yellow",
      tool: "run_command",
      commandLine: `node --test ${"a".repeat(200)}.test.cjs`,
      purpose: "x".repeat(200),
    },
    40,
  )
  for (const line of lines) assert.ok(line.length <= 40, `${line.length}: ${line}`)
})
