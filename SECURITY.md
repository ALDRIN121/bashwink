# Security policy

## Report a vulnerability

Please report it in private, with GitHub's form:
**[Report a vulnerability](https://github.com/ALDRIN121/bashwink/security/advisories/new)**.
Only the maintainer sees the report. Do not open a public issue or pull request for it.

Include:

- the version or commit, your operating system and your Node.js version;
- the steps to reproduce it, with made-up files and keys only;
- what someone could do with it.

Never send a real credential or other people's data. Bashwink is maintained by one person, so an answer
can take a few days. Please keep the details private until a fix is released.

## Supported versions

| Version | Fixes |
| --- | --- |
| `main` and the newest `0.2.0-alpha` | Yes |
| Older alphas, and `0.1.0-alpha.1` with `vendor/engine/` (kept for rollback only) | No, please update |

## What counts

These are vulnerabilities, for example:

- reading or changing files outside the trusted workspace without the question Bashwink promises;
- a command that runs without the approval its permission mode requires;
- a secret that is sent to the model or written to the evidence log although the documents say it is hidden;
- a run shown as `verified` without the evidence that `verified` requires.

These are known limits and not vulnerabilities: a command you approved can do whatever your user
account can do, and there is no operating-system sandbox outside macOS. See
[known limitations](release/npm/docs/KNOWN_LIMITATIONS.md) and the
[security notes for testers](release/npm/docs/SECURITY.md).
