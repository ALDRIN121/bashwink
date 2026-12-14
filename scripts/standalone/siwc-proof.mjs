#!/usr/bin/env node
// Deliberately separate from the installed CLI and its saved profiles.
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline/promises"
import { paths } from "../../packages/bw-cli/src/paths.ts"
import { listenForRegistration } from "../../packages/bw-cli/src/standalone/siwc-listener.ts"
import { discoverModels } from "../../packages/bw-cli/src/standalone/siwc-responses.ts"
import {
  runProofTask,
  validateProofPolicy,
} from "../../packages/bw-cli/src/standalone/siwc-proof.ts"

function handOffToBrowser(url, noBrowser, signal) {
  const manual = () => console.log(`Open this URL to authorize Bashwink in your browser:\n${url}`)
  if (noBrowser) return manual()

  let command
  let args = [url]
  let env = process.env
  if (process.platform === "win32" && process.env.SystemRoot) {
    command = path.join(
      process.env.SystemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    )
    // Keep the URL out of PowerShell code: characters such as '&' are URL data, not operators.
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Start-Process -FilePath $env:BASHWINK_SIWC_OPEN_URL -ErrorAction Stop",
    ]
    env = { ...env, BASHWINK_SIWC_OPEN_URL: url }
  } else if (process.platform === "darwin") command = "/usr/bin/open"
  else if (process.platform === "linux") command = "xdg-open"

  const failed = () => {
    console.log("Could not confirm the browser opened automatically.")
    manual()
  }
  if (!command) return failed()
  execFile(
    command,
    args,
    { env, shell: false, windowsHide: true, timeout: 5000, signal },
    (err) => {
      if (signal.aborted) return
      if (err) failed()
      else
        console.log(
          "Opened your default browser. If it didn't appear, rerun with --no-browser for the link.",
        )
    },
  )
}

const rawArgs = process.argv.slice(2)
const noBrowser = rawArgs.includes("--no-browser")
const args = noBrowser ? rawArgs.toSpliced(rawArgs.indexOf("--no-browser"), 1) : rawArgs
if (rawArgs.length === 0 || (rawArgs.length === 1 && rawArgs[0] === "--help")) {
  console.log(
    "#134 source-only proof (live service NOT_RUN until you explicitly consent).\n" +
      "Consent/registration only: --consent-only\n" +
      "Disposable one-edit proof: --proof --accept-no-hard-output-cap\n" +
      "After you press Enter, the proof opens your browser for consent. Add --no-browser to print the link instead.\n" +
      "No token import, API billing fallback, credential persistence, refresh, headless flow or production workspace.\n" +
      "The proof cannot enforce a hard output-token cap; request/time/abort limits remain.\n" +
      "No Windows OS-level process isolation is claimed.\n" +
      "Run with Node 22.13.0+ --experimental-strip-types.",
  )
} else {
  const consentOnly = args.length === 1 && args[0] === "--consent-only"
  const proof =
    args.length === 2 && args.includes("--proof") && args.includes("--accept-no-hard-output-cap")
  if (!consentOnly && !proof) {
    console.error("Unsupported proof arguments (no requested cap is ever omitted). See --help.")
    process.exitCode = 1
  } else {
    let session
    let rl
    const ac = new AbortController()
    const abort = () => {
      ac.abort()
      rl?.close()
    }
    process.once("SIGINT", abort)
    try {
      // Before listener, account access or network; refuses all inherited hard token caps.
      if (proof) validateProofPolicy({ acceptNoHardOutputCap: true })
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw new Error("Interactive terminal required; headless sign-in is not supported")
      rl = createInterface({ input: process.stdin, output: process.stdout })
      rl.once("SIGINT", abort)
      const answer = await rl.question(
        "Press Enter to continue to ChatGPT sign-in, or Ctrl+C to cancel: ",
        { signal: ac.signal },
      )
      if (answer !== "") throw new Error("No consent; stopped without sign-in")
      // This host ID is stable only for this single proof process. Nothing is saved for reuse.
      const hostId = `urn:uuid:${randomUUID()}`
      session = await listenForRegistration({
        hostId,
        signal: ac.signal,
        onAuthorization: (url) => {
          console.log("Waiting up to five minutes for browser approval. Press Ctrl+C to cancel.")
          handOffToBrowser(url, noBrowser, ac.signal)
        },
      })
      console.log("Bashwink registration, identity and ChatGPT plan permission validated.")
      if (proof) {
        const models = await discoverModels(session.getAccessToken, { signal: ac.signal })
        if (!models.length) throw new Error("No visible models available to this account")
        // Avoid terminal control characters from remote model metadata.
        const safe = (value) => value.replace(/[^\x20-\x7E]/g, "?").slice(0, 120)
        models.forEach((model, index) =>
          console.log(`${index + 1}. ${safe(model.displayName)} (${safe(model.slug)})`),
        )
        const selected = await rl.question("Choose a model number (no default): ", {
          signal: ac.signal,
        })
        if (!/^[1-9]\d*$/.test(selected) || !models[Number(selected) - 1])
          throw new Error("Invalid model choice")
        const budgetConsent = await rl.question(
          "This preview has NO hard output-token cap. At most 3 requests / 120 seconds / one scoped edit; cancellation is NOT a token cap. Type NO-HARD-CAP to permit this proof: ",
          { signal: ac.signal },
        )
        if (budgetConsent !== "NO-HARD-CAP")
          throw new Error("No no-cap policy acceptance; inference refused")
        const root = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "bw-siwc-proof-"))
        const workspace = path.join(root, "workspace")
        const proofFile = path.join(workspace, "proof.txt")
        const model = models[Number(selected) - 1].slug
        mkdirSync(workspace)
        writeFileSync(proofFile, "before\n")
        const p = paths({ BASHWINK_HOME: path.join(root, "profile") })
        console.log(`Running the one-edit test with ${safe(model)}…`)
        const result = await runProofTask({
          workspace,
          paths: p,
          model,
          getAccessToken: session.getAccessToken,
          acceptNoHardOutputCap: true,
          signal: ac.signal,
          confirmAction: async (req) => {
            if (req.kind !== "edit_file") return false
            console.log(
              "Trust this disposable workspace and apply this one edit?\n" +
                req.prepared.diffPreview,
            )
            return (
              (await rl.question("Approve once? Type YES (anything else rejects): ", {
                signal: ac.signal,
              })) === "YES"
            )
          },
        })
        console.log(
          JSON.stringify(
            {
              outcome: result.outcome,
              claimStatus: result.claimStatus,
              model: safe(model),
              requests: result.requests,
              commands: result.commands.length,
              stopReason: result.stopReason,
              proofSuccess: result.proofSuccess,
              proofReason: result.proofReason,
              proofFileChanged: readFileSync(proofFile, "utf8") === "after\n",
              workspace,
              evidence: path.join(p.evidence, "evidence.jsonl"),
            },
            null,
            2,
          ),
        )
        if (!result.proofSuccess) process.exitCode = 1
      }
    } catch {
      // Do not expose provider, callback, token, or environment-derived exception text.
      if (ac.signal.aborted) {
        console.log("\nCancelled.")
        process.exitCode = 130
      } else {
        console.error(
          "Proof stopped or refused; no credentials recorded. Check scope, budget policy, consent and network; no fallback was attempted.",
        )
        process.exitCode = 1
      }
    } finally {
      session?.dispose()
      ac.abort()
      rl?.close()
      process.removeListener("SIGINT", abort)
    }
  }
}
