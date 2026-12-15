# Agent rules for agent-collab

These rules apply to every agent (Claude, Codex, Antigravity) that works in this repository.

## What this repository is

The source of the agent-collab setup: the guard runtime, the docs, the shared instruction blocks, the native agent files, the bundled skills, and the installer. It is a public repository. Read `README.md` for the purpose and the install steps.

## Source and installed copy

- This repository is the source. The installed copy is `~/.agent-collab` (plus the hook, agent and instruction files that the installer writes in `~/.claude`, `~/.codex`, and `~/.gemini/config`).
- Make every change here first. Do not edit `~/.agent-collab` directly. If a fix was made there, copy it back here in the same task.
- To deploy a change to this machine: run the tests, then `node install/install.mjs` (dry run), read the plan, then `node install/install.mjs --apply --keep-docs`. `--keep-docs` keeps the local `AGENT_WORKFLOW.md` and `PROTOCOL.md` of this machine, which can hold notes that are not in the public docs.
- A change to Codex hooks makes Codex disable the changed hooks until the user trusts them again with `/hooks`. Tell the user when a deploy changes `~/.codex/hooks.json`.

## Commands

- All tests: `npm test`
- Installer tests: `node --test test/install.test.mjs`
- Runtime tests: `node runtime/coord.test.mjs`
- Dry run of the installer on this machine: `node install/install.mjs --skills`

## Rules for changes

- Add or update a test for every change to `runtime/` or `install/`. Run both test files before a commit.
- Keep the installer safe: dry run by default, a backup before every write, no change to user hooks or text outside the marked blocks, and no failure when an agent is not installed.
- This is a public repository. Never add personal paths, user names, email addresses, session IDs, project names of the owner, tokens, or keys. Use `{{COLLAB_DIR}}` and `{{SKILLS_DIR}}` in templates. Before a commit, search the staged files for the owner's home path and for secret patterns.
- Third-party skills keep their own license. Copy a skill into `skills/` only when its license allows it, keep its license file, and add it to `THIRD_PARTY_NOTICES.md`. Otherwise give its install command in `README.md` and in the installer notes.
- Keep `README.md` (English) and `README.id.md` (Indonesian) in step: a change to one is a change to both.
- Technical text (code, comments, docs, commit messages) is in English, except `README.id.md`. Chat with the user is in Indonesian.

## Versioning

Bump `version` in `package.json` in the same change: major for a breaking change to the installer options or hook format, minor for a new feature, patch for a fix or cleanup. Docs-only changes need no bump.

## Git

- Commit under the auto-commit rule in `docs/AGENT_WORKFLOW.md` ("Commit rules") or when the user asks. Push only when the user asks; this repository is public.
- Do not commit files from other sessions that you did not change.
