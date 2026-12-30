# Known limitations: 0.2.0-alpha.4 (standalone Node 22+ alpha)

## Security model

- **Standard mode is not an OS sandbox.** Approved commands run with your user permissions. Bashwink enforces workspace trust, path scope boundaries, symlink escape blocking, `.git` write denial, diff previews, command confirmations, env scrubbing, and literal secret redaction in `evidence.jsonl`, but an approved command can still read or modify anything your OS user can access.
- Untrusted repository context (`README.md`, `AGENTS.md`, workspace config files) and `ContextProvider` chunks are tagged in nonce-escaped `<trust_zone>` delimiters and never override `trust.json`, `permissions.json`, or `BoundaryContext`.
- `TestGuard` detects deleted test blocks, `.skip`/`.only`, reduced/trivial assertions, weakened `package.json` scripts, and shell-tampered protected test hashes, blocking auto-approval — though an interactive human user can still explicitly override with `once`.
- Shell argument inspection resolves every command argument that names something on disk, plus `--flag=path`, short-flag attached values (`-f~/.aws/credentials`) and `file:` URLs, and follows links. It refuses credential roots (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker/config.json`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`), recursive reads of a folder that contains one, and `/proc/<pid>/environ`. A path outside the workspace always asks, once per command. This remains best-effort checking of the arguments, not kernel sandboxing: a program you approve can still build a path itself.
- The hash chain (`evidence.jsonl`) detects in-place corruption or reordering, not malicious rewriting by the same OS user.
- `bashwink --sandbox` is not shipped in the standalone package and fails closed with exit code 3.

## Platforms

- **Verified target:** **macOS Apple Silicon (`darwin-arm64`)** on Node.js `v22.13.0+` / `v22.23.2` — including 39 unit/widget/PTY tests, 12/12 real PTY adversarial + lifecycle E2E scenarios, install lifecycle checks, and zero-`vendor/`/`node_modules/`/`bun` independence checks.
- **UNVERIFIED:** `darwin-x64`, `linux-x64`, `linux-arm64`, `linux-*-musl`, and `win32-x64` have not been executed locally or in live Phase 2 CI runners for this build, and no live paid-provider session has been executed against the Phase 2 build yet (scripted/loopback mock HTTP + real PTY only).

## Product scope

- Foreground single-task terminal loop with 6 fixed built-in tools (`list_files`, `read_file`, `search_code`, `edit_file`, `run_command`, `execute_code`); `search_code` is literal-only and read-only; `execute_code` requires a qualified native sandbox backend.
- Speaks OpenAI-compatible Chat Completions and Anthropic native Messages framing over HTTPS (hosted) or loopback HTTP/HTTPS (local); does not manage background daemons, multi-agent workers, or MCP servers in the standalone alpha.
- The standalone runtime bounds each task by model requests and configured token or elapsed-time limits. It estimates token usage when the provider omits it. Dollar caps belong in the provider account. Remove the obsolete `--max-cost-usd` flag or `BASHWINK_MAX_COST_USD` setting when upgrading, since standalone Bashwink rejects them before running a task.
- `verified` needs at least one test that was seen passing, a manual review, or the exact command that an approved contract criterion names. Lint and type checks are listed as such and do not count as tests. A test file that only uses `assert`, without declaring a test, exits 0 whether or not it checked anything, so it leaves a change `done_unverified`. A test command that exits 0 without a summary Bashwink can read is shown as `not parsed`: it neither passes nor fails. `go test` without `-v` reports packages and not tests, so a Go package whose tests all call `t.Skip` counts as passing; use `go test -v` when that matters.
