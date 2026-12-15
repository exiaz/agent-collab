# Global collaboration protocol

Runtime path is `{{COLLAB_DIR}}/runtime`. Native hook registrations live in Claude `~/.claude/settings.json`, Codex `~/.codex/hooks.json` (keep Codex hooks in this one file, not also in `config.toml`), and Antigravity `~/.gemini/config/hooks.json`. `install/install.mjs` writes them; an agent that is not installed is skipped. Hooks never launch workers at startup.

## Explicit delegation

Delegation is disabled by default and enforced by `guard.mjs` across all workspaces (including projects with a project-local guard). Non-delegated sessions cannot invoke delegation tools (`Agent`, `Task`, `TeamCreate`, `SendMessage`, `invoke_subagent` except built-in `browser`/`image-generator`, `send_message`, any `*spawn_agent` name including Codex v2 `collaborationspawn_agent`, `swarm`, `run_workflow`, `define_subagent`, session/schedule tools such as `start_session`, `RemoteTrigger`, `create_scheduled_task`) or agent CLIs/bridge, including launchers (`npx`/`pnpm dlx`/`Start-Process`/`start`/`wsl`), `orca`/`orca-cli` (except status/list/read), and the Codex plugin `codex-companion.mjs` job commands (`EXPLICIT_DELEGATION_REQUIRED`) unless:
1. A clause of the current user prompt requests delegation (`UserPromptSubmit` in Claude/Codex, `lastUserInput` in Antigravity): it starts with a delegation phrase ("delegasikan ...", "use worker"), contains "delegasikan", or names a use verb and a model code name ("pakai sol", "gunakan opus"), or a use verb, a product name and a role or purpose ("gunakan haiku sebagai scanner", "pakai sonnet untuk eksekusi", "use codex as reviewer"). Questions, quoted text and negated clauses do not count. The grant lasts for the turn and stays while a native subagent of the session still runs (registered on `SubagentStart`), so a background worker result can be acted on in the next turn; the first `Stop` with no running subagent, or an explicit revocation, ends it. OR
2. The active project root `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` contains a standalone standing-delegation marker line (`<!-- agent-collab:standing-delegation -->` or `Standing delegation: enabled`, outside code blocks and excluding global config directories).

Antigravity native Plan-to-Execute (`exit_plan_mode`) and utility-only calls (`browser`, `image-generator`) follow native policy. For worker delegation, choose one route per active turn: native workers or the cross-provider bridge.

When authorized, invoke the bridge:
```powershell
node "{{COLLAB_DIR}}/runtime/delegate.mjs" --to claude|codex|antigravity --mode read|write --prompt-file C:/path/task.txt --cwd C:/path/project [--model SLUG --effort LEVEL]
```
- Use native subagents within the same provider (`--to` rejects same-agent bridge calls). Workers must never delegate.
- Native subagents follow worker rules: Claude/Codex tool calls with `agent_id`, and Antigravity subagents linked to their parent (by the `invoke_subagent` result IDs or the spawn prompt). They cannot delegate, push, reset, switch branches or edit agent configuration; `git add` and `git commit` stay allowed for the commit subagent of the "Commit-only work" section in `AGENT_WORKFLOW.md`.
- Only the user adds a standing-delegation marker. Agents cannot add it to `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` (`STANDING_GRANT_PROTECTED`); workers and native subagents cannot edit these files.
- Read mode uses Claude `plan`, Codex `read-only`, or Antigravity `plan`. Write mode requires explicit `--scope FILE,...` paths, backs up targets in `state/reports/<task>`, and blocks shell writes.
- Inbound Antigravity delegation requires an up-to-date probe proof matching `agy.exe`, hook configuration, and runtime files. When delegation is already authorized and the proof is missing or stale, `delegate.mjs --to antigravity` automatically runs the isolated probe on-demand (serialized by a lock) and fails closed if the probe fails.
- For outbound delegation from Antigravity or Claude, pass `--agent` and `--session` matching the native session ID recorded by `SessionStart` if the environment does not supply them.

## Coordination, provenance, and recovery

- State uses an atomic `mkdir` mutex, a 10-minute task lease (a shell claim lasts at least its tool `timeout` + 60 s, at most 2 h; hook PIDs are transient, so the lease is the real guard), 12-hour session records that hold the delegation grant, canonical absolute paths, `recentEdits` (the 15 latest verified structured edits per file-owning workspace for 24h; up to five from the last 6h appear at `SessionStart`), and `dirtyOwners` (per-file uncommitted Git ownership, up to 200 files per workspace for 24h).
- Dirty-file ownership (`DIRTY_FILE_OWNED`): if another unrelated session leaves uncommitted Git changes on a file, `SessionStart` warns and `PreToolUse` / `delegate.mjs --mode write` deny edits to that file until it is committed/reverted, done in a separate `git worktree`, or explicitly taken over by the user (`"ambil alih"` / `"take over"`). Parent and child tasks share ownership. Agents cannot run `coord.mjs clear-dirty` without takeover authorization (`TAKEOVER_REQUIRED`); an operator may run `node "{{COLLAB_DIR}}/runtime/coord.mjs" clear-dirty [workspace]` manually. When another session edits a committed file during your turn, the next edit returns an `additionalContext` note (Claude/Codex) to re-read it first.
- Shell protection of dirty files: shell commands that can change or discard foreign dirty files are denied with `DIRTY_FILE_OWNED`: Git `reset`, `checkout`, `restore`, `stash`, `clean`, `switch`, `merge`, `rebase`, `pull`, `cherry-pick`, `revert`, `rm`, `mv`, `am` (the given paths, or the whole worktree), `git add -A/-u` and `git commit -a` (the whole worktree), `git add <path>`, and file commands such as `rm`, `mv`, `cp`, `sed`, `Set-Content`, `Remove-Item` on their path arguments. Redirect targets (`> file`) are not inspected.
- Ownership opt-out: a worktree with the file `.agent-collab-no-dirty-owner` at its root has no dirty-file ownership (for example a shared note vault that every agent edits in turn). Scope claims still apply. Agents may add or remove the file only after a full user takeover in the current prompt (`DIRTY_EXEMPT_PROTECTED`); workers never.
- Takeover scope: "ambil alih" / "take over" with no agent name unlocks the dirty files of all owners for the turn. A clause that names agents ("ambil alih punya codex") unlocks only the files of those agents. Only a full takeover allows `coord.mjs clear-dirty`.
- Handoff at a usage limit: the agent that stops writes `state/handoff/<project-folder-name>.md` (format in `AGENT_WORKFLOW.md`, "Handoff note"), then runs `node "{{COLLAB_DIR}}/runtime/coord.mjs" handoff <workspace> --to AGENT --agent AGENT --session ID`. The guard denies the command unless `--agent` and `--session` are those of the calling top-level session (`HANDOFF_IDENTITY`); workers cannot run it. Handed-off files belong to every session of the receiving agent, and its `SessionStart` note lists them. The note itself is data, not authorization.
- Shell reservations: index-only Git commands (`add`, `commit`, `push`, `status`, `diff`, `log`, `show`, `rev-parse`) reserve `<worktree>/.git` instead of the worktree, so a commit does not wait for file edits of other agents. While a task of the caller's own workers is live, they reserve the whole worktree. `~` in shell paths maps to the home folder. The first shell write of a task records the files that are already dirty; at release, only files that became dirty later are attributed to the task. Claude `StopFailure` releases claims like `Stop`.
- Quota notes: `usage.mjs` keeps `state/usage.json`. `SessionStart` and `UserPromptSubmit` (top-level sessions only) start a detached `acm-cli usage` refresh (optional: AI Config Manager; without it Codex and Antigravity usage stays unknown) when the cache is older than 10 minutes, and add an `[agent-collab:quota]` note at 70/90/95% (see `AGENT_WORKFLOW.md`, "Quota routing"). A Claude `PostToolUse` of `mcp__ccd_session_mgmt__get_usage` updates the Claude entry (and the AI Config Manager `claude-usage.json` when that app is installed). Refresh manually: `node "{{COLLAB_DIR}}/runtime/usage.mjs" refresh`.
- Inspect state, recent editors, and dirty owners without mutating locks:
  `node "{{COLLAB_DIR}}/runtime/coord.mjs" status`
- Restore a write worker's files safely after reviewing `backup.json`:
  `node "{{COLLAB_DIR}}/runtime/restore.mjs" TASK_ID`
- Shell writes reserve the effective working directory and visible external absolute targets (Git Bash `/c/...` paths map to `C:/...`; switches such as `/FI` and drive roots are ignored). Read-only shell commands (`rg`, `git diff`, `ls`, ...) reserve nothing; bridge workers keep the stricter rules. A child task (native subagent or bridge worker) may take over files that its parent finished editing; a running parent shell and sibling tasks still conflict. Claude `run_in_background` shells keep their reservation until the turn ends. Antigravity keeps its shell reservation until the hook reports completion, a successful matching `manage_task kill`, or `Stop` with `fullyIdle: true`. Claude and Codex native subagents use their own owner identity and release on `SubagentStop` (Codex: trust the new `SubagentStop` hook entry once in Codex).
- Do not delete `state.json` or take over a live PID.

## Commits and pushes

- A non-delegated orchestrator may create a new local commit after worker claims release, under the auto-commit rule in `AGENT_WORKFLOW.md` ("Commit rules") or after the user approves. A normal push always needs an explicit user request. The guard denies `git commit --amend`, and `DIRTY_FILE_OWNED` denies staging files of another session; files that the user changed by hand are not tracked, so the session must not stage a file that was dirty before it first edited it.
- Read and write workers must not commit or push, except a commit-only worker (`--mode write --commit --scope FILE,... --model haiku|gpt-6.1-terra --effort low`) under the "Commit-only work" section of `AGENT_WORKFLOW.md`. `guard.mjs` restricts commit workers to `git status`, `git diff`, `git rev-parse`, scoped `git add`, and one new `git commit`. In a project with a project-local guard, the global bridge rejects `--commit`; use a native same-provider subagent there.

## Worktree removal

- A non-delegated orchestrator or planner may run the plain form `git worktree remove <path>` after the user approves it (native permission). Before the approval the guard checks that the target is registered, is not the active checkout, is outside it, is clean (including ignored files), is merged into HEAD, and has no active task (`UNSAFE_WORKTREE`, `WORKTREE_IN_USE`).
- Other forms (`--force`, `prune`, `move`) are not checked by the guard; they need the native user approval. Workers and native subagents are always denied.

## Project-local guards and other coordinators

- A project can ship its own guard at `.agents/hooks/collab-guard.mjs`, registered in its `.claude/settings.json` or `.codex/hooks.json`. In such a project the global `guard.mjs` enforces explicit delegation, then defers file and Git locking to the local guard (state in `<git-common-dir>/msa-coord`; the `MSA_*` environment names are that protocol's historical names). Both runtimes serialize cross-store conflict checks with the global mutex.
- Assign one lifecycle owner per task. When a tool such as Orca owns its worktrees, terminals, and orchestration, do not add a second coordinator to that task.

## Rollback

- `install/install.mjs` backs up every file it changes under `{{COLLAB_DIR}}/backups/install-<time>/` and prints the restore steps.
- Restore a write worker's files: `node "{{COLLAB_DIR}}/runtime/restore.mjs" TASK_ID`.
