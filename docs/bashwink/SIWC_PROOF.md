# #134 Sign in with ChatGPT: local proof, not a release implementation

This source-only experiment follows [the approved scope on #134](https://github.com/ALDRIN121/bashwink/issues/134#issuecomment-7459075996). It does not add an installed command, alter a saved profile, or claim that live service qualification is complete. Verification commands and results are in the pull request.

## What it exercises

- Bashwink's own initial dynamic registration (`dynamic_agent_client`, actual name `Bashwink`, a host ID stable for one process), user-controlled browser authorization, a bound HTTP `127.0.0.1:<port>/auth/callback` listener, state/nonce/PKCE S256, and exchange with the **issued** client ID. The listener starts before browser handoff and closes on success, rejection, timeout or cancellation.
- Fixed OpenAI auth/token/JWKS origins. Native RS256 verification checks the signing key, issuer, issued-client audience, authorized party when applicable, expiration, nonce and subject. Token response scopes—not callback scopes—must authorize `resource.invoke` and `chatgpt.tokens.use.direct` as well as `openid`.
- Account-specific `https://api.openai.com/v1/models`: `models[]`, `visibility: "list"`, server ordering, display name and selected `slug`.
- `POST https://api.openai.com/v1/responses`, always `stream: true`, `store: false`, array input, system context translated to `instructions`, a `bashwink` function namespace, and explicit tool-call/result history. No backend-api route, API-key credentials, billing fallback, server conversation state or provider retries.
- A real Responses adapter injected through the **existing** `runTask` `completeImpl` seam. Normal prepared edit/trust/approve-once, scope checks and hash-chained evidence remain in the existing loop. Nothing in the existing loop, provider, default CLI or profiles is changed.
- Exactly one possible tool: `edit_file`, changing the synthetic `proof.txt` from `before\n` to `after\n`, in a fresh disposable workspace with a new sibling profile. Other paths, extra arguments, other tools, multiple calls or a second edit are refused before dispatch. Approval is never inferred from a missing/invalid callback result. No shell tool, guardian inference or production workspace is used. Existing baseline inspection can invoke Git; tokens are never placed in child environment or arguments.

## Hard cap policy: refuse, never silently omit

The preview lists `max_output_tokens` as unsupported. `createResponsesAdapter` rejects **any supplied** `maxOutputTokens` before calling the token getter or network. `runProofTask` also rejects `maxOutputTokens`, `maxTotalTokens`, and any inherited `BASHWINK_MAX_OUTPUT_TOKENS`, `BASHWINK_MAX_TOTAL_TOKENS` or `BASHWINK_MAX_TOKENS` setting before credential access. It never clears an inherited cap. Unknown CLI options—including output-cap flags—are refused, not ignored.

At base `675257e8419f00193ad7bb36d8e43662e3c3bbe3`, `DEFAULT_TASK_BUDGETS` does not set output/total tokens. `resolveEnvTaskBudgets` and the normal CLI apply those caps only when explicitly supplied. A requested total-token budget is converted to a per-request output cap by `checkPreRequestBudget`; therefore it is also incompatible with this preview. No production default or requested budget has been removed to make the experiment run.

Inference requires the explicit proof-only `acceptNoHardOutputCap` policy; the live driver additionally requires `NO-HARD-CAP` typed by the user. It bounds the run to at most **3 inference requests, 120 seconds and one tool call**, honors smaller supplied or inherited request/time limits, keeps request timeouts and abort propagation, and performs no retries. One extra verification-prompt turn may occur in the existing loop; it remains inside the three-request ceiling. No verification command is advertised or executed. Request cancellation, elapsed time and a transport byte safety limit are **not** hard output-token or monetary caps. Remote generation might continue after local cancellation.

The complete bounded SSE body is read before anything can execute. If the response has no Content-Type header, the same strict SSE parser must still validate the entire body; an explicitly incompatible type is rejected. Only the authoritative `response.completed` snapshot with completed status can return tools. Chunk boundaries are handled normally; truncated frames/transport, invalid UTF-8/JSON, incomplete/failed/error events, duplicate completion, data after completion, unsafe tools/arguments and unexpected output structures fail closed. Diagnostics use only known event types and allowlisted reason codes, not remote error bodies or exception text. Credential echoes in model catalog or inference responses are refused before they enter evidence.

## Running it against a real account

From a checkout of this branch, with Node 22.13.0+ (no dependencies needed):

```bash
node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/standalone/siwc-proof.mjs --help

# Registration and consent only:
node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/standalone/siwc-proof.mjs --consent-only

# Model discovery plus one approved edit, with no hard output-token cap:
node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/standalone/siwc-proof.mjs --proof --accept-no-hard-output-cap
```

Consent-only performs registration and validates identity/plan permission, then disposes the session; it does not list models or infer. The proof variant asks for an explicit model choice, no-hard-cap acknowledgement, and normal scoped edit approval. The driver creates its synthetic workspace, profile and evidence under the system temp directory and intentionally does not delete them, so the evidence can be inspected afterwards. It never uses the current directory as the model's workspace.

Press Enter to open the default browser, then review and approve the request there. If the launcher fails, the proof prints a link for the same attempt. If the launcher reports success but no browser appears, cancel and rerun with `--no-browser` for a manual link. Ctrl+C cancels in the terminal. Do not share authorization or callback URLs. The program never logs the token response or callback request.

## Deliberate limits / NOT_RUN

- **Evidence limits:** Proof success checks a completed task, the expected file contents, a user-approved edit in the run action record, and the matching pre/post edit entries in the verified hash chain. Approval is not a separate chain entry. The chain and its anchor are unsigned and local; a party with write access can recompute them. This is a run-local consistency check, not independent proof against a same-user attacker.
- **Live proof, not release qualification:** A native Windows local run with GPT-6.2-Sol completed sign-in, listed models, and applied one approved disposable edit. The file and saved evidence were checked independently. It did not measure plan charges or qualify other models, accounts, or platforms; see the pull request for the tested revision and commands.
- **Durable registration/host-ID/credential storage, token refresh/rotation, returning-account identity binding and account switching: NOT_IMPLEMENTED.** Each invocation is a first-registration experiment with a new in-memory host ID. It must not be used as a repeatable production login. The browser-side registration may remain after process exit; disposal is not revocation. No sign-out/revocation flow is implemented.
- Tokens stay in this process only. `dispose` drops the session's active access-token reference; it is not a secure memory-erasure guarantee. No credential file, environment variable, child argument, log or evidence token storage is added. The proof cannot protect its memory against a same-user debugger, crash dump or hostile process.
- No Codex CLI import (even opt-in), device-code/headless login, SDK install, full auth UI, ordinary provider selection, production file tasks or API-billing fallback.
- Only tool/text history is replayed; encrypted reasoning continuation and model-specific reasoning behavior are unqualified. Unsupported output is refused rather than guessed. Issued client IDs are conservatively restricted to `oaiapp_` identifiers for this proof.
- No Windows strong process isolation or OS sandbox is claimed. The existing best-effort path boundary and human approval are not containment; the process still has the user's host privileges.
- macOS and full release qualification: **NOT_RUN**. The revised path needs its own release-platform verification before it ships.

## Documentation basis

Read during this task (2026-12-07 IST):

- [Registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [Preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Responses request/output namespace reference](https://developers.openai.com/api/reference/resources/responses/methods/create)

The auth issuer/authorize/token/JWKS endpoints are fixed to the verified OpenID metadata supplied for this task, not endpoints from a model response, arbitrary saved profile or JWT header. Dependency-injected fetch and clock are test seams; the live driver does not expose endpoint overrides or synthetic identity-validation shortcuts.
