# Current status

This page is the source for "where is Bashwink now". Other documents link here instead of repeating it.
Task status itself lives in the [task register](BASHWINK_TASKS_90.csv).

**Last checked:** 30 December 2026, `main` at `d0d859b`.

| Question | Answer |
| --- | --- |
| Product | The standalone Node.js CLI, `0.2.0-alpha.4`. It has no runtime npm dependency and does not use OpenCode or Bun ([ADR-015](ADR-015-STANDALONE-CODING-ALPHA.md)). |
| Release | alpha.4 is a [draft](releases/v0.2.0-alpha.4/RELEASE_NOTES_DRAFT.md). Its archive predates the latest fixes on `main` and has to be rebuilt. |
| Phases | 0, 1 and 2: all tasks done. 3 and 4: in progress, gates open. 5 to 7: not started, apart from one task in 7. |
| Older line | `0.1.0-alpha.1` on the OpenCode engine is kept for rollback only (`e4d6751`, `vendor/engine/`). |
| Limits | [Known limitations of the standalone alpha](../../release/npm/docs/KNOWN_LIMITATIONS.md) |

## Platforms

"Hosted" means GitHub's machines ran the unit, install, end-to-end and independence gates on this code.
It is not a sign-off: that needs the exact release archive
([#121](https://github.com/ALDRIN121/bashwink/issues/121), [#140](https://github.com/ALDRIN121/bashwink/issues/140)).

| Platform | Hosted, on `d0d859b` or the same tree | By hand |
| --- | --- | --- |
| macOS Apple silicon | Pass, Node 22.13.0, 22 and 24 | Pass on earlier candidates, with the sandbox measured |
| macOS Intel | Pass, Node 22.13.0 and 22 | Not run |
| Linux x64 | Pass, Node 22.13.0, 22 and 24 | WSL2: partial pass at `f8e86ca` (#140) |
| Linux ARM64 | Pass, Node 22.13.0 and 22 | Not run |
| Windows x64 | Pass, Node 22.13.0, 22 and 24 | Windows 11: partial pass at `f8e86ca` (#140) |
| Linux with musl, Windows ARM64 | Not run | Not run |

Isolation for generated programs and for the independent verifier exists on macOS only. No live paid
provider session has been recorded for this build ([#122](https://github.com/ALDRIN121/bashwink/issues/122)).
