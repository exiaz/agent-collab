# agent-collab

**One setup for Claude Code, OpenAI Codex, and Google Antigravity working on the same machine and the same repositories.**

[Bahasa Indonesia](README.id.md)

When you use several coding agents, they do not know about each other. One agent can discard another agent's uncommitted work with `git checkout -- .`, two agents can edit the same file at the same time, and when one agent runs out of quota, the next one starts with no idea what was done. Each agent also burns the most expensive model on work that a cheap model can do.

`agent-collab` adds one shared layer under all three agents:

- **A coordination guard** that runs as a hook in every agent. It reserves files, protects uncommitted work of other agents, and gates delegation.
- **A role design** that gives each agent the same team: an orchestrator, a main worker, a light worker, and a collaborator from another provider for second opinions.
- **A handoff** that moves unfinished work to the next agent when a quota runs out.
- **Quota notes** that tell the agent when to move work at 70%, 90%, and 95% usage.
- **Shared instructions and skills** so that the three agents follow the same rules.

## Goals

1. **Harmony.** Agents never overwrite or discard each other's work. Every change has one owner.
2. **Efficiency.** The cheapest model that can do the work does it. The expensive model plans and reviews.
3. **Quota balance.** Work moves to the provider with the most remaining quota before one runs out.
4. **Portability.** One installer sets up a new machine. It works when only one or two of the agents are installed.

## Roles

| Role | Claude | Codex | Antigravity |
|---|---|---|---|
| Orchestrator: plan, brief, read diffs, test, commit | Opus · Medium | `gpt-6.3-astra` · Medium | `gemini-4-neon-medium` |
| Collaborator: read-only second opinion, other provider | Opus · Medium | `gpt-6.3-astra` · Medium | `gemini-4-neon-medium` |
| Main worker: implementation, debugging, tests | Sonnet · Medium | `gpt-6.2-sol` · Medium | `gemini-4-hydrogen-medium` |
| Light worker: scans, search, small edits, commits | Haiku · Low | `gpt-6.1-terra` · Low | `gemini-4-hydrogen-low` |

When Opus is near its limit, the orchestrator role moves in this order: Claude Opus, then Codex Astra, then Antigravity Neon. The full rules are in [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md). Open [docs/role-map.html](docs/role-map.html) in a browser for an interactive map (Indonesian and English).

Model names change over time. Edit the tables in `docs/AGENT_WORKFLOW.md` and the files in `templates/agents/` to match the models your accounts have.

## What the guard does

| Situation | Result |
|---|---|
| Agent B edits, stages, or discards a file that agent A changed and did not commit | Denied (`DIRTY_FILE_OWNED`) until A commits, A hands it off, or you say "take over" / "ambil alih" |
| Two agents write the same file or run write commands in the same worktree | The second one waits (`SCOPE_CONFLICT`) |
| An agent starts a subagent or another agent CLI without your permission | Denied (`EXPLICIT_DELEGATION_REQUIRED`) |
| A worker tries to push, reset, or delegate again | Denied |
| An orchestrator tries to remove a dirty or unmerged worktree, or the active checkout | Denied (`UNSAFE_WORKTREE`). Workers are always denied. |
| A session starts while others work in different worktrees of the same repository | The agent gets a list of their uncommitted files |
| A quota is at 70 / 90 / 95% | The agent gets an `[agent-collab:quota]` note |

Commits: the orchestrator commits its own verified changes locally without a question (files staged by path, checks passed, no file that was dirty before it started) and reports only the hash. A push always needs your request. Details: [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md), "Commit rules".

Delegation is off by default. It is on for one turn when your prompt asks for it ("use a worker", "delegate to codex", "gunakan haiku sebagai scanner", "pakai sol", "use codex for help", "deploy parallel agents"), or for a whole project when its `AGENTS.md` has the line `Standing delegation: enabled`. The text of a skill or a command is not a request: the agent does those steps itself and asks you first when the work needs parallel agents. Details: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Parallel work

Give each writer its own branch and its own worktree. `git worktree add` works while another agent holds the main checkout, and the worktrees that Claude makes in `.claude/worktrees` count as separate checkouts. Each file has one owner, and one integrator merges one branch at a time and runs the tests after each merge. Details: [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md), "Parallel work".

## Install

Requirements: Node.js 20 or newer, Git, and at least one of Claude Code, Codex, or Antigravity. Reading Codex or Antigravity history with the `shared-conversation-history` skill needs Node.js 22.13 or newer, and 22.15 or newer for the older sessions that Codex compresses.

```sh
git clone https://github.com/exiaz/agent-collab.git
cd agent-collab
node install/install.mjs            # dry run: shows what would change
node install/install.mjs --apply    # install
node install/install.mjs --apply --skills       # also install the bundled skills
node install/install.mjs --apply --set-models   # also set Claude to Opus 5.6 with medium effort (use Claude Code 2.1.354 or newer)
node install/install.mjs --apply --keep-docs    # update, but keep your own AGENT_WORKFLOW.md and PROTOCOL.md
```

The installer:

- Finds which agents you have and skips the others. Run it again after you install another agent.
- Copies the runtime to `~/.agent-collab`.
- Adds marked blocks to `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, and `~/.gemini/config/AGENTS.md`. Text outside the blocks stays.
- Adds the guard hooks to `~/.claude/settings.json`, `~/.codex/hooks.json`, and `~/.gemini/config/hooks.json`. Your other hooks stay.
- Adds the native agents `Explore` and `worker` (Claude) and `scout` and `worker` (Codex).
- Backs up every file before it changes it, under `~/.agent-collab/backups/install-<time>/`.
- Can run many times; a second run changes nothing.

After the install:

1. **Codex:** open Codex and approve the new hooks with `/hooks`. Codex does not run a changed hook until you trust it. An update asks for this again only when the Codex hooks changed.
2. Restart the agents.
3. Check the runtime: `node ~/.agent-collab/runtime/coord.test.mjs`.

## Skills

| Skill | What it does | Source | How it installs |
|---|---|---|---|
| karpathy-guidelines | Simple, focused code changes | [multica-ai/andrej-karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills), MIT | Bundled (`--skills`) |
| asd-ste100 | Clear technical English for briefs and errors | [danyuchn/asd-ste100-skill](https://github.com/danyuchn/asd-ste100-skill), MIT | Bundled |
| awesome-design-md | Design references for brand-inspired UI | [VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md), MIT | Bundled |
| shared-conversation-history | Search and read earlier Claude, Codex, and Antigravity chats when you continue work | this repository | Bundled |
| caveman | Short, answer-first replies | [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman), Apache-2.0 | `npx skills add JuliusBrussee/caveman -g` |
| ponytail | Smallest complete change; less over-engineering | [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), MIT | `claude plugin marketplace add DietrichGebert/ponytail && claude plugin install ponytail@ponytail` |
| codebase-memory | Code structure through a graph, fewer tokens | [DeusData/codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) | See its README |

Bundled skills go to `~/.agents/skills` (Codex reads this folder) and are linked into `~/.claude/skills` and `~/.gemini/config/skills`.

## Handoff when a quota runs out

1. The agent writes `~/.agent-collab/state/handoff/<project>.md`: what changed, what is left, what failed, and the decisions.
2. It gives its uncommitted files to the next agent:
   ```sh
   node ~/.agent-collab/runtime/coord.mjs handoff <workspace> --to codex --agent claude --session <session id>
   ```
3. You open the next agent. Its first message lists the files handed to it and the path of the note.

## Optional pieces

- **Quota numbers** for Codex and Antigravity come from `acm-cli usage` (AI Config Manager). Without it those numbers are "unknown" and no quota note is shown for them. Claude numbers come from the Claude desktop usage tool.
- **Shared note vault:** a folder that every agent edits in turn (for example an Obsidian vault) can opt out of file ownership with the file `.agent-collab-no-dirty-owner`. Only you can add it.
- **Project-local guard:** a project can ship its own guard at `.agents/hooks/collab-guard.mjs`; the global guard then defers file locking to it.

## Troubleshooting

| What you see | What to do |
|---|---|
| `SCOPE_CONFLICT` | Another agent writes in the same worktree. Wait for it, or use a separate worktree. If the message names a parent folder of your project, update: before 1.6.9, a second `cd` in one command could claim the wrong folder. |
| `EXPLICIT_DELEGATION_REQUIRED` although you asked | Send the request again as a direct order with a purpose, and put the reason last: "use codex for the review because my quota is at 30%". A product name alone ("use codex"), a question, a condition, or a report of a past event does not count. |
| `EXPLICIT_DELEGATION_REQUIRED` on a command that starts no agent | Update: before 1.6.9, a PowerShell string that ended in an agent name (`$dir='C:\work\Codex'`) counted as a start. |
| `DIRTY_FILE_OWNED` | Let the owner commit or hand off, or write "take over" in your prompt. |
| Codex runs without the guard after an update | Approve the changed hooks with `/hooks`. |
| An Antigravity worker ends with an empty report | Update to 1.6.6 or newer. A headless worker cannot answer a permission request, so its brief now bans MCP tools, and the error names the refused tool. |

To update: `git pull`, then `node install/install.mjs` to see the plan, then the same command with `--apply` and the options you use (`--skills`, `--keep-docs`).

## Uninstall

Remove the hook entries that contain `agent-collab/runtime/guard.mjs` from the three hook files, remove the `<!-- agent-collab ... -->` and related marked blocks from the three instruction files, and delete `~/.agent-collab`. The backups from the install hold the earlier versions of every file.

## Tests

```sh
npm test                            # everything below, about 3 to 5 minutes
node --test test/install.test.mjs   # installer
node --test test/history.test.mjs   # history reader
node runtime/coord.test.mjs         # guard and coordination runtime
```

GitHub Actions runs the tests on Windows and Ubuntu, and scans every push for personal paths and secrets.

## License

MIT, see [LICENSE](LICENSE). Bundled third-party skills keep their own licenses, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
