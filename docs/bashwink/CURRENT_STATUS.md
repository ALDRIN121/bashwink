# Current status

This page is the source for "where is Bashwink now". Other documents link here instead of repeating it.
Task status itself lives in the [task register](BASHWINK_TASKS_90.csv).

**Last checked:** 2 January 2027, `main` at `fed1911`.

| Question | Answer |
| --- | --- |
| Product | The standalone Node.js CLI, `0.2.0-alpha.4`. It has no runtime npm dependency and does not use OpenCode or Bun ([ADR-015](ADR-015-STANDALONE-CODING-ALPHA.md)). |
| Release | alpha.4 is a [draft](releases/v0.2.0-alpha.4/RELEASE_NOTES_DRAFT.md). The archive was rebuilt from `fed1911` on 2 January 2027 and passed every local gate on macOS Apple silicon ([matrix](reports/T24_RELEASE_CANDIDATE_MATRIX.md)). General release is still blocked. |
| Phases | 0, 1 and 2: all tasks done. 3 and 4: in progress, gates open. 5 to 7: not started, apart from one task in 7. |
| Older line | `0.1.0-alpha.1` on the OpenCode engine is kept for rollback only (`e4d6751`, `vendor/engine/`). |
| Limits | [Known limitations of the standalone alpha](../../release/npm/docs/KNOWN_LIMITATIONS.md) |

## Platforms

"Hosted" means GitHub's machines ran the unit, install, end-to-end and independence gates on this code.
It is not a sign-off: that needs the exact release archive
([#121](https://github.com/ALDRIN121/bashwink/issues/121), [#140](https://github.com/ALDRIN121/bashwink/issues/140)).

| Platform | Hosted | By hand |
| --- | --- | --- |
| macOS Apple silicon | Pass at `fed1911`, Node 22.13.0, 22 and 24 | Pass on the `fed1911` archive, with the sandbox measured |
| macOS Intel | Pass on the tree of `d0d859b`, Node 22.13.0 and 22. Needs a rerun | Not run |
| Linux x64 | Pass at `fed1911`, Node 22.13.0, 22 and 24 | WSL2: partial pass at `f8e86ca` (#140) |
| Linux ARM64 | Pass on the tree of `d0d859b`, Node 22.13.0 and 22. Needs a rerun | Not run |
| Windows x64 | Pass at `fed1911`, Node 22.13.0, 22 and 24. Its terminal check is shorter and informational | Windows 11: partial pass at `f8e86ca` (#140) |
| Linux with musl, Windows ARM64 | Not run | Not run |

Isolation for generated programs and for the independent verifier exists on macOS only. No live paid
provider session has been recorded for this build ([#122](https://github.com/ALDRIN121/bashwink/issues/122)).
