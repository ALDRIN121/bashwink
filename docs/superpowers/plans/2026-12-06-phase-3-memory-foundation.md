# Phase 3 memory foundation implementation plan

**Goal:** Begin BW-021 with a private, versioned repository-scoped memory store for the standalone runtime.

**Architecture:** A Node SQLite database stores candidates with explicit type and provenance. Git common-directory identity groups linked worktrees and distinguishes clones; identity is local to the filesystem. It does not inject memory into prompts or implement approval. Further lifecycle and privacy work remains required before BW-021 can be marked done.

**Tech stack:** Node 22 built-ins, Git, TypeScript, node:test.

**Specification:** `docs/bashwink/PHASE-03-MEMORY-VERIFIER.md` (BW-021).

1. Test separate clones, linked worktrees and renames using real temporary Git repositories.
2. Test candidate persistence, conflicting values, repository isolation, database version refusal and private storage.
3. Implement the minimal store and run focused and standalone regression tests.
4. Record actual results and remaining work in the task register and handoff documents; leave the phase gate open.
