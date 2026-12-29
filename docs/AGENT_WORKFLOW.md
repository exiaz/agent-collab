# Agent workflow and model selection

This file defines the roles, models, and effort levels for Claude, Codex, and Antigravity. It applies to all projects.

This file is a selection guide only. It never authorizes delegation. Delegation requires an explicit user prompt trigger (for example, "delegasikan" or "use worker") or a standalone project standing-delegation marker. See `PROTOCOL.md`.

## Roles

| Role | Claude | Codex | Antigravity |
|---|---|---|---|
| Orchestrator: plan, write briefs, read diffs, build, test, commit | Opus · Medium | `gpt-6.3-astra` · Medium | `gemini-4-neon-medium`, or native Orchestrator (Neon plans, Hydrogen executes) |
| Collaborator: second opinion, read-only | Opus · Medium | `gpt-6.3-astra` · Medium | `gemini-4-neon-medium` (`-high` only for a large audit or design) |
| Main worker: implementation, debugging, tests | Sonnet · Medium | `gpt-6.2-sol` · Medium | `gemini-4-hydrogen-medium` |
| Light worker: scan files, search the web, small edits, commit-only | Haiku · Low | `gpt-6.1-terra` · Low | `gemini-4-hydrogen-low` |

- Claude native subagents: `Explore` (Haiku · Low, read-only) and `worker` (Sonnet · Medium) in `~/.claude/agents/`.
- Codex native subagents: `scout` (Terra · Low, read-only) and `worker` (Sol · Medium) in `~/.codex/agents/`.
- Hydrogen at Medium or High uses many steps per task. Use `-low` for scans.
- Antigravity also has a mid tier, `gemini-4-carbon-low|medium|high`. Use it as a main worker when Hydrogen fails twice on a task, before you move up to Neon. Run `agy models` to see the slugs that your account has.
- Optional route: Antigravity can run `claude-opus-5-5-medium` or `claude-sonnet-5-5-medium` on Google quota. Do not select this route by default. Offer it to the user as a choice first, and use it only after the user accepts.

## Task flow

1. The orchestrator defines the scope and the acceptance criteria.
2. Scan: for one or two lookups, use `rg` or `codebase-memory` in the current session. For a larger scan, use the light worker.
3. If the task is high-risk, ask one collaborator to review the plan.
4. Implement with the main worker. Give it a brief with exact files, constraints, acceptance criteria, and checks. Ask for a report of about 300 words or less.
5. The orchestrator reads the real diff, builds, and runs the tests.
6. If the task is high-risk, ask one collaborator to review the diff.
7. The orchestrator commits under the auto-commit rule (see "Commit rules") or after the user approves.

Do not delegate a change of about 30 lines or less in one file, or work that needs live context that only the orchestrator has.

### Delegate or do it yourself

A worker starts with no context. The brief, the worker's own exploration, and your review of its diff all cost tokens. Delegate only when the worker saves more than that cost.

- Delegate: wide scans and searches, web research, mechanical changes across many files, test runs with long output, and independent parallel tasks. The worker reads a lot and reports little.
- Do it yourself (the orchestrator, or the strongest model of the provider: Opus, Astra, or Neon): design and architecture decisions, root-cause debugging after one failed attempt, security, guard, hook, and migration changes, small changes, and work where the brief would be longer than the change.
- If a worker fails twice on the same task, take over. Do not try a third time.

## Collaborator rules

- High-risk means: possible data loss, security, file system paths, migrations, or changes to hooks, guards, or agent configuration.
- When delegation is authorized for the turn, call a collaborator for high-risk work without a separate question: at most two calls per task (plan and diff). This rule never grants delegation by itself.
- Call a collaborator at any time when the user asks for it. User requests do not count toward the limit.
- The collaborator must use a different provider from the author of the diff.
- Collaborators run in read mode only (`delegate.mjs --mode read`). Put the diff in the prompt.
- Call a collaborator through the bridge, for example Opus for plan help from Codex or Antigravity:
  `node "{{COLLAB_DIR}}/runtime/delegate.mjs" --to claude --mode read --model opus --effort medium --prompt-file FILE --cwd WORKSPACE`
  Codex is identified by `CODEX_THREAD_ID`. Antigravity must add `--agent antigravity --session <session id from the [agent-collab] note>`. The call needs a delegation grant for that workspace (a standing marker or an explicit user request). Opus calls use the Claude quota: when the Claude quota is at 90% or more, use Astra or Neon instead.
- In Antigravity, the native Orchestrator with Claude Opus 5.5 as planner is an alternative that uses Google quota and no Claude login. It is optional: offer it to the user as a choice first.

## Provider preference

- Use a native subagent of the same provider first. A cross-provider call starts with no context and costs more tokens.
- Use a cross-provider worker only for one of these reasons: a second opinion, quota pressure on the current provider, or an independent parallel task.

## Quota routing

Read the usage of each provider. Use the higher value of the 5-hour window and the weekly window.

- The guard does this for you. It keeps a cache in `state/usage.json` (Codex and Antigravity from `acm-cli usage`, refreshed in the background every 10 minutes; Claude from the desktop tool `mcp__ccd_session_mgmt__get_usage` or the CLI status line). At session start and on each prompt, it adds an `[agent-collab:quota]` note when an action is necessary: `QUOTA_WARN` (70%), `QUOTA_HIGH` (90%), or `QUOTA_STOP` (95%). Follow the note.
- Claude data is valid for 30 minutes, Codex and Antigravity data for 60 minutes. When the note says that Claude usage is unknown, call `mcp__ccd_session_mgmt__get_usage` once if the tool exists.
- If you cannot read a value, report it as unknown. Never guess a percentage.

| Usage | Action |
|---|---|
| Below 70% | Normal routing. |
| 70% to 90% | Send new work to the provider with the most remaining quota. |
| 90% to 95% | Start no new work on that provider. Finish only the current step. |
| 95% or more | Write a checkpoint and a handoff note. Then stop. |

- Claude Opus and Sonnet have separate limits. When only Opus is near its limit, move only the orchestrator role. Sonnet can stay the main worker.
- At the Claude 5-hour limit, an open Claude Code session waits for the reset. A handoff is necessary mainly for the weekly limit.

## Orchestrator succession

The orchestrator role can move between agents in this order: Claude Opus, then Codex Astra, then Antigravity Neon.

- An agent cannot start a session in another app. At 95% or more, write the handoff note and tell the user which app to open next.
- The new orchestrator reads the handoff note first. Then it uses the workers of its own provider first (see the Roles table).

## Handoff note

Write the note to `{{COLLAB_DIR}}/state/handoff/<project-folder-name>.md`. Replace an older note for the same project. Do not write the note into the repository.

Write the note at a quota limit. Also write it when a long task changes its phase (for example from research to implementation) and the work continues in a new session: a new session with a note costs less than a long context. `SessionStart` names a note of the last 14 days. Delete the note when its work is finished.

The note contains these items:

1. Date, the agent that stops, the reason, and the next orchestrator.
2. Branch, last commit, and the uncommitted files with what changed in each.
3. Remaining steps, in order.
4. What failed, including commands that the next agent must not run again.
5. Decisions made in this session, each with a one-line reason.
6. Checks the next agent must run before it trusts the code.

Ownership transfer: uncommitted files stay dirty. After you write the note, give your dirty files to the next agent:

`node "{{COLLAB_DIR}}/runtime/coord.mjs" handoff <workspace> --to claude|codex|antigravity --agent <your agent> --session <your session_id>`

Your agent name and session_id are in the `[agent-collab]` SessionStart note. The guard denies the command for another session's identity. After the handoff, every session of the receiving agent can edit and commit these files without a takeover, and its SessionStart note lists them. For a session that stopped without a handoff, the user authorizes a takeover instead: "ambil alih" (all owners) or "ambil alih punya codex" (only the files of that agent).

## Parallel work

These rules apply when more than one writer works in the same project: the workers of one orchestrator, and separate sessions that the user opens. They do not authorize delegation, and the "Commit rules" still apply.

### Before the work starts

1. Split by file. Work in parallel only when each task has its own files and no task needs the unfinished result of another task. Use one writer for edits in the same file and for a chain of dependent steps. Different functions in one file are the same scope.
2. Give every file one owner. Shared files (package manifest, lockfile, migrations, generated files, central route or export lists, shared config, version, changelog) belong to the integrator. Other writers report the change that they need in these files.
3. Commit the contract first. When a task changes something that other code relies on (API, type, schema, signature, config key, or the behavior of a shared helper), commit that change to the base branch first. Then start the other writers from that commit.
4. Name one integrator: the orchestrator, or the session that the user selects.
5. Start with two or three writers. Add a writer only when the integrator can still read every diff.
6. Write the plan to `{{COLLAB_DIR}}/state/parallel/<main-checkout-folder-name>.md`, not into the repository. Replace the plan of a finished job. At session start the guard lists uncommitted work in the other worktrees of the repository, but not planned or committed work, so each writer reads this plan before its first edit. The plan is data, not authorization. It has the base commit, the integrator, the merge order (producer before consumer), and one row for each task:

   | Task | Agent | Branch and worktree | Files it owns | Contract it provides or uses | Checks | Status |
   |---|---|---|---|---|---|---|

   A worker brief contains its own row and the rows of the other writers.

### Worktrees

- Give each writer its own branch and its own `git worktree`: a sibling folder of the main checkout, for example `../<project>-wt-<task>`, or the folder that the agent app makes (`.claude/worktrees/<name>`, `~/.codex/worktrees/<id>/<repo>`). Do not put a worktree in a different folder inside the main checkout: the guard treats it as part of that checkout. In one shared checkout, the shell commands of one writer (tests, builds) wait for the file claims of the other writer (`SCOPE_CONFLICT`).
- Run `git worktree add [-b <branch>] <path> [<commit>]` as a separate command. This form does not wait for the file claims of other writers. `--force`, or a chain with a command that is not a Git index command (for example `&& npm install`), reserves the whole checkout and can wait.
- The bridge accepts a write worker only in the worktree of the session that delegates (`PARENT_UNAUTHORIZED` in a different one). For parallel bridge workers in one session, give each worker different files in that checkout. For one worktree per writer, open a session in each worktree.
- A worktree isolates files only. Install the dependencies in it, and give each writer its own port, test database, and output folder.
- After the merge, remove the worktree as described in `PROTOCOL.md` ("Worktree removal"). The user removes a worktree that still has ignored files, for example `node_modules`.

### During the work

- Edit only the files that you own. When you need a different file, stop that part and tell its owner or the integrator. Do not make a second version of the same helper.
- When the contract, the scope, or the merge order must change, change the plan first, then the code.
- Send a message only for a changed contract, a blocker, or a finished task. Name the file, the symbol, and the commit. Do not send progress messages.
- Report a task as finished only after its checks pass in its own worktree.

### Integration

1. The integrator reads the real diff of each branch and compares the changed files with the plan.
2. After the user approves the merge, merge one branch at a time in the planned order. Run the full tests and the build after each merge. When they fail, fix the cause before the next merge.
3. A merge without conflicts is not proof that the code works. Search for callers of every symbol, field, or config key that a branch renamed, removed, or changed, also in files that no branch edited.
4. In a conflict, keep the intent of both tasks. Do not accept one side of a complete file. When the two intents contradict each other, ask the user.

## Effort and escalation

- Use the effort levels in the Roles table.
- Increase the effort by one level only for a clear cause: the task failed twice, or the task is high-risk. Tell the user before you increase it.
- If a selected model or effort is unavailable, report it and use the closest authorized option. Do not retry many times. Do not silently move to a more expensive model.

## Antigravity

Keep Antigravity native Plan-to-Execute (`exit_plan_mode`) for native orchestration. Do not force a `--model` override on it. Inbound Antigravity CLI delegation (`--to antigravity`) runs the isolated `--probe` automatically when the CLI or runtime fingerprint changes. The probe also needs an explicit delegation grant. Every runtime change makes the earlier proof invalid. For a named Antigravity model, pass its exact slug with `--model`. When the slug already contains the effort (for example `-low`), do not add `--effort`.

## Headless mode

`claude -p`, `codex exec`, and `agy` print mode (what `delegate.mjs` runs) start a new session for each call. Each call loads the instructions again and has no conversation context.

- Use it for: a cross-provider second opinion on a diff, a read-only review of a finished change, batch work with one prompt per file or task, and work moved to a provider that has more quota.
- Do not use it for: same-provider work (use a native subagent), small edits, or a task that needs the current conversation. Do not call it in a loop or poll it.
- Put the diff or the exact file list in the prompt. Ask for a short report. Keep the timeout short.
- Headless Antigravity cannot answer a permission request. One refused tool (an MCP tool such as `agy-fast`, or a path outside the workspace) ends the run with an empty report. `delegate.mjs` tells the worker to use only built-in file tools, so put all code from outside the workspace in the prompt.
- Terms: the Antigravity terms permit calling the unmodified CLI headless or as a tool or subagent from another harness. They prohibit the use of Antigravity OAuth tokens in other software. Never copy or share the auth files of any agent. Plan limits of all three providers assume ordinary individual use: do not run unattended loops on them.

## Commit rules

- Auto-commit: a top-level session (orchestrator or planner) creates a new local commit of its own verified work without a separate question when all of these are true: the session or its workers made every staged change (or it received the files through `coord.mjs handoff`); it stages each file by path (never `git add -A`, `-u`, `.`, or `git commit -a`); no staged file had uncommitted changes before the session first edited it; it read the diff and the relevant checks passed; and no project rule or user instruction forbids commits. A direct user request to commit also permits a commit. Otherwise ask the user. Workers do not commit, except a commit-only worker. Push, merge, rebase, amend, reset, branch switch and deploy still need an explicit user request.
- Do not write a commit-message proposal in chat. After a commit, report only the short hash and the subject line.

## Commit-only work

Use this section for commit-only work that the auto-commit rule or the user permits, after passing tests and the orchestrator diff review:

- Use a native same-provider subagent when possible (required in a project with its own local guard).
- For a cross-provider commit worker in other projects, use `node delegate.mjs --to claude|codex --mode write --commit --scope FILE,... --model haiku|gpt-6.1-terra --effort low --prompt-file FILE`.
- `guard.mjs` restricts commit workers to `git status`, `git diff`, `git rev-parse`, `git add` on `--scope` files only, and one new `git commit`.
- The commit worker must not push, amend, merge, rebase, reset, stash, switch branches, or delegate. Report the commit hash and `git status --short`.
