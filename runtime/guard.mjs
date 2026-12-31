import {appendFileSync, existsSync, readFileSync, statSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createCoord, commonDir, sessionTaskId, actorSession, canonical, scopeContains, DIRTY_EXEMPT_MARKER} from './coord.mjs';
import {classifyShell, splitShell, isCommitWorkerShell, hasExplicitDelegationPrompt, revokesDelegationPrompt, hasExplicitTakeoverPrompt, revokesTakeoverPrompt, takeoverAgents, shellDirtyTargets, expandHome, hasProjectStandingDelegation, shellPathToken, worktreeAddTarget, hasGitClean, nestedArgv, STANDING_FILES, hasStandingMarkerText, fileHasStandingMarkerText} from './policy.mjs';
import {workspace, otherWorktrees, localGuard, localClaims, gitDirtyFiles} from './workspace.mjs';
import {within, isAgentConfig, exe} from './paths.mjs';
import {quotaNote, maybeRefresh, recordClaudeUsage} from './usage.mjs';

const agent = process.argv[2], ag = agent === 'antigravity';
if (!['codex', 'claude', 'antigravity'].includes(agent)) process.exit(2);
// Antigravity 1.5.25+ lets a PreToolUse hook fail open when it exits non-zero or crashes: a guard error must deny with exit 0.
const agPre = ag && process.argv[3] === 'PreToolUse';
const failClosed = reason => { process.stdout.write(JSON.stringify({decision: 'deny', reason: '[agent-collab:INTERNAL] ' + reason})); process.exit(0); };
if (agPre) process.on('uncaughtException', e => failClosed(e?.message ?? String(e)));
let input;
try {
  let raw = ''; for await (const chunk of process.stdin) raw += chunk;
  input = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!input || Array.isArray(input) || typeof input !== 'object') throw Error();
} catch { if (agPre) failClosed('Invalid collaboration hook payload.'); process.stderr.write('Invalid collaboration hook payload.'); process.exit(2); }

const event = ag ? process.argv[3] : input.hook_event_name;
const session = ag ? input.conversationId : input.session_id;
// Claude and Codex both send agent_id for tool calls inside a native subagent (same session_id as the parent).
const actor = ag ? null : (typeof input.agent_id === 'string' && input.agent_id ? input.agent_id : null);
const owner = actorSession(session, actor);
const rawArgs = ag ? (input.toolCall?.args ?? {}) : (input.tool_input ?? {});
const args = typeof rawArgs === 'string' ? {input: rawArgs} : rawArgs;
const tool = ag ? input.toolCall?.name : input.tool_name;
// agy-fast plugin (eager MCP names): apply_edits writes files and run_checks runs shell commands, so the guard treats them like native tools.
const fast = ag ? String(tool ?? '').match(/^mcp_agy-fast_fast_(apply_edits|run_checks|batch_search|read_slices|quick_outline)$/)?.[1] ?? null : null;
const toolId = ag ? `${session}:${input.stepIdx}` : input.tool_use_id;
const delegated = process.env.AGENT_COLLAB_DELEGATED === '1' || process.env.MSA_DELEGATED === '1';

const CBM_READ_TOOLS = new Set(['search_graph', 'search_code', 'get_code_snippet', 'get_file_outline', 'get_architecture', 'trace_path', 'query_graph', 'get_graph_schema', 'list_projects', 'index_status', 'detect_changes', 'check_index_coverage']);
// webrun / web_run: the built-in Codex web search and page reader (read-only).
const readTools = new Set(['Read', 'Glob', 'Grep', 'view_file', 'read_file', 'list_dir', 'grep_search', 'find_by_name', 'WebSearch', 'WebFetch', 'update_plan', 'search_web', 'webrun', 'web_run', 'web_search', 'mcp__codex_apps__search_service__web_run', 'update_focus', 'update_steps', 'ask_question', 'enter_plan_mode', 'exit_plan_mode', 'list_plugin_accounts', 'search_marketplace', 'list_resources', 'read_resource']);
const isReadTool = (t, a = args) => {
  if (readTools.has(t)) return true;
  // shortcut: trusts the plugin's own read-only contract for these three tools (git queries are read-only there), re-check on each plugin upgrade.
  if (fast && ['batch_search', 'read_slices', 'quick_outline'].includes(fast)) return true;
  if (/^mcp__codebase[-_]memory[-_]mcp__(?:search_graph|search_code|get_code_snippet|get_file_outline|get_architecture|trace_path|query_graph|get_graph_schema|list_projects|index_status|detect_changes|check_index_coverage)$/.test(t)) return true;
  if (ag && t === 'call_mcp_tool' && /^codebase[-_]memory(?:[-_]mcp)?$/i.test(String(a?.ServerName ?? '')) && CBM_READ_TOOLS.has(String(a?.ToolName ?? ''))) return true;
  if (!delegated && ag && t === 'manage_task' && ['list', 'status'].includes(a?.Action)) return true;
  if (!delegated && ag && t === 'manage_subagents' && a?.Action === 'list') return true;
  return false;
};

const shellTools = new Set(['Bash', 'PowerShell', 'exec_command', 'shell', 'local_shell', 'run_command', 'functions.exec_command']);
const delegateTools = new Set(['Agent', 'Task', 'TeamCreate', 'invoke_subagent', 'spawn_agent', 'spawn_agents_on_csv', 'swarm', 'run_workflow', 'define_subagent',
  'send_message', 'SendMessage', 'RemoteTrigger', 'mcp__ccd_session__start_session', 'mcp__ccd_session__hand_off_to_session', 'mcp__ccd_session_mgmt__send_message',
  'mcp__scheduled-tasks__create_scheduled_task', 'mcp__scheduled-tasks__run_scheduled_task', 'mcp__scheduled-tasks__update_scheduled_task']);
// Codex multi-agent v2 reports namespaced names such as collaborationspawn_agent.
const isDelegateName = t => delegateTools.has(t) || /spawn_agents?(?:_on_csv)?$/i.test(String(t ?? ''));
const utilityNames = new Set(['browser', 'image-generator']);
const utilitySpecs = Array.isArray(args.Subagents) ? args.Subagents : [args];
const isUtilitySubagent = ag && tool === 'invoke_subagent' && utilitySpecs.length > 0
  && utilitySpecs.every(spec => utilityNames.has(spec?.TypeName));
const isDelegationTool = isDelegateName(tool) && !isUtilitySubagent;

const killedTask = ag && !input.error && event === 'PostToolUse' && tool === 'manage_task' && args.Action === 'kill' && typeof args.TaskId === 'string'
  ? args.TaskId.match(/^([A-Za-z0-9._:-]+)\/task-(\d+)$/) : null;
const killedToolId = killedTask && killedTask[1] === session ? `${session}:${killedTask[2]}` : null;

if (ag && event === 'Stop' && input.fullyIdle !== true) { process.stdout.write(JSON.stringify({decision: 'stop'})); process.exit(0); }
if (!delegated && event === 'PreToolUse' && isReadTool(tool, args)) { if (ag) process.stdout.write('{"decision":"allow"}'); process.exit(0); }
const fileTool = fast === 'apply_edits' || /^(?:apply_patch|Write|Edit|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content)$/i.test(tool ?? '');
// run_checks: every command is joined with && so classifyShell sees all of them; a malformed list becomes a command that is denied below.
const fastCommands = fast === 'run_checks' && Array.isArray(args.commands) ? args.commands : null;
const command = fast === 'run_checks'
  ? (fastCommands?.length && fastCommands.every(c => typeof c?.command === 'string' && c.command.trim()) ? fastCommands.map(c => c.command).join(' && ') : 'agy-fast-invalid-run-checks')
  : shellTools.has(tool) ? String(args.command ?? args.cmd ?? args.CommandLine ?? '') : null;
const literalRead = command !== null && /^(?:pwd|Get-Location|git (?:status(?: --short| --porcelain)?|log(?: -[1-9][0-9]{0,2})?|branch --show-current|rev-parse --show-toplevel)|Get-Content -LiteralPath (?:'[^'\r\n]+'|[A-Za-z0-9_.:\\/\-]+)(?: -Raw)?|cat -- '[^'\r\n]+'|rg --files)$/i.test(command.trim());
const completion = ['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'].includes(event);
if (!delegated && event === 'PreToolUse' && literalRead) { if (ag) process.stdout.write('{"decision":"allow"}'); process.exit(0); }
// The Claude desktop usage tool is the only live source of Claude plan usage there; cache its result for every agent.
if (agent === 'claude' && event === 'PostToolUse' && tool === 'mcp__ccd_session_mgmt__get_usage') {
  try { recordClaudeUsage(input.tool_response); } catch {}
  process.stdout.write('{}'); process.exit(0);
}
// Quota note for top-level sessions only; workers never hand off.
const quotaFor = startup => { if (delegated || (typeof input.agent_id === 'string' && input.agent_id)) return ''; try { maybeRefresh(); return quotaNote(agent, undefined, undefined, {startup}); } catch { return ''; } };
if (!delegated && completion && !fileTool && command === null && !killedToolId && !(ag && tool === 'invoke_subagent')) { process.stdout.write('{}'); process.exit(0); }
if (!delegated && completion && literalRead) { process.stdout.write('{}'); process.exit(0); }

const hasWorkspace = !ag || (Array.isArray(input.workspacePaths) && input.workspacePaths.length > 0);
const cwd = ag ? (input.workspacePaths?.[0] ?? process.cwd()) : (input.cwd ?? process.cwd());
const root = hasWorkspace ? workspace(cwd) : `no-workspace:${session || 'unknown'}`;
const executionCwd = command === null ? cwd : path.resolve(cwd, args.Cwd ?? args.workdir ?? (fast ? args.cwd : undefined) ?? cwd);
const commandRoot = command === null || executionCwd === cwd ? root : workspace(executionCwd);
const projectBridge = hasWorkspace ? canonical(path.join(root, '.agents/bin/delegate.mjs')) : null;


const emit = o => process.stdout.write(JSON.stringify(o));
// The install folder (parent of runtime/), so messages name real paths on any machine.
const COLLAB_DIR = fileURLToPath(new URL('../', import.meta.url)).replace(/\\/g, '/').replace(/\/$/, '');
const globalStateFile = path.join(commonDir(), 'coord', 'state.json');
const getGlobalSession = (a, s) => {
  if (!s || !existsSync(globalStateFile)) return null;
  try {
    const st = JSON.parse(readFileSync(globalStateFile, 'utf8'));
    const rec = st.sessions?.[sessionTaskId(a, s)];
    return rec && rec.session === s && rec.agent === a && rec.leaseUntil > Date.now() ? rec : null;
  } catch { return null; }
};

const taskRecord = taskId => {
  if (!taskId || !existsSync(globalStateFile)) return null;
  try { return JSON.parse(readFileSync(globalStateFile, 'utf8')).tasks?.[taskId] ?? null; } catch { return null; }
};

const bridgePath = canonical(fileURLToPath(new URL('./delegate.mjs', import.meta.url)));
const isExactBridge = (command, baseCwd, expected = bridgePath) => {
  if (/[|`${}()<>\r\n]|\\["']/.test(command)) return false;
  const segments = splitShell(command);
  if (segments.length < 1 || segments.length > 2) return false;
  if (segments.length === 2) {
    const first = segments[0];
    if (first.redirect || first.dynamic) return false;
    const cmd0 = (first.argv[0] ?? '').replace(/^.*[\\/]/, '').toLowerCase();
    if (!['cd', 'set-location', 'pushd'].includes(cmd0)) return false;
  }
  const last = segments[segments.length - 1];
  if (last.redirect || last.dynamic) return false;
  const argv = last.argv[0] === '&' ? last.argv.slice(1) : last.argv;
  if (!/^(?:node|node\.exe)$/i.test(argv[0] ?? '')) return false;
  let targetCwd = baseCwd;
  if (segments.length === 2 && segments[0].argv[1]) targetCwd = path.resolve(baseCwd, segments[0].argv[1]);
  return canonical(path.resolve(targetCwd, argv[1] ?? '')) === expected;
};

const shellContext = {isSelfScript: p => [bridgePath, projectBridge].includes(canonical(path.resolve(executionCwd, p)))};

// Enforce explicit delegation in workspaces with a project-local guard (.agents/hooks/collab-guard.mjs) while preserving
// the SessionStart/PostToolUse global no-op. The MSA_* environment names are that local guard's protocol (historical name).
if (!delegated && !ag && hasWorkspace && localGuard(root, agent)) {
  if (event === 'UserPromptSubmit') {
    const promptText = String(input.prompt ?? input.user_prompt ?? '');
    const promptAuth = hasExplicitDelegationPrompt(promptText) ? true : revokesDelegationPrompt(promptText) ? false : undefined;
    createCoord(root).session({session, agent, worktree: root, delegated: false, delegationAuthorized: promptAuth});
    const quota = quotaFor(false);
    emit(quota ? {hookSpecificOutput: {hookEventName: 'UserPromptSubmit', additionalContext: quota}} : {});
    process.exit(0);
  }
  if (event === 'Stop' || event === 'Interrupt') {
    if (actor) process.exit(0);
    if (getGlobalSession(agent, session)) createCoord(root).clearDelegation(agent, session);
    emit({});
    process.exit(0);
  }
  if (event === 'SessionEnd') {
    if (getGlobalSession(agent, session)) createCoord(root).endSession(agent, session);
    emit({});
    process.exit(0);
  }
  if (event === 'PreToolUse') {
    const verdict = command !== null ? classifyShell(command, shellContext) : null;
    const needsAuth = isDelegationTool || (command !== null && (verdict === 'self' || verdict === 'delegate'));
    if (needsAuth) {
      const gs = getGlobalSession(agent, session);
      if (actor || (!hasProjectStandingDelegation(root) && !gs?.delegationAuthorized)) {
        createCoord(root).audit('deny', {agent, session, hook: event, tool, code: 'EXPLICIT_DELEGATION_REQUIRED'});
        emit({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[agent-collab:EXPLICIT_DELEGATION_REQUIRED] Delegation requires an explicit user request in the current prompt (for example, "delegasikan" or "use worker") or a project standing-delegation grant in AGENTS.md/CLAUDE.md.'}});
        process.exit(0);
      }
    }
  }
  process.exit(0);
}

if (ag && hasWorkspace && localGuard(root, 'claude')) {
  if (!delegated && event === 'PreToolUse') {
    const promptAuth = hasExplicitDelegationPrompt(input.lastUserInput) ? true : revokesDelegationPrompt(input.lastUserInput) ? false : undefined;
    if (typeof promptAuth === 'boolean' || isDelegationTool || (command !== null && isExactBridge(command, executionCwd, projectBridge))) {
      createCoord(root).session({session, agent: 'antigravity', worktree: root, delegated: false, delegationAuthorized: promptAuth});
    }
    const verdict = command !== null ? classifyShell(command, shellContext) : null;
    const needsAuth = isDelegationTool || (command !== null && (verdict === 'self' || verdict === 'delegate'));
    if (needsAuth) {
      if (!getGlobalSession(agent, session)) createCoord(root).session({session, agent, worktree: root});
      const gs = getGlobalSession(agent, session);
      if (!hasProjectStandingDelegation(root) && !gs?.delegationAuthorized) {
        createCoord(root).audit('deny', {agent, session, hook: event, tool, code: 'EXPLICIT_DELEGATION_REQUIRED'});
        emit({decision: 'deny', reason: '[agent-collab:EXPLICIT_DELEGATION_REQUIRED] Delegation requires an explicit user request in the current prompt (for example, "delegasikan" or "use worker") or a project standing-delegation grant in AGENTS.md/CLAUDE.md.'});
        process.exit(0);
      }
      if ((isDelegationTool && tool !== 'define_subagent') || verdict === 'delegate') {
        try { createCoord(root).selectRoute({agent, session, worktree: root}, isDelegationTool ? 'native' : 'bridge'); }
        catch (error) { emit({decision: 'deny', reason: '[' + error.code + '] ' + error.message}); process.exit(0); }
      }
    }
  }
  if (!delegated && event === 'Stop' && input.fullyIdle === true && getGlobalSession('antigravity', session)) {
    createCoord(root).clearDelegation('antigravity', session);
  }
  if (event === 'PreToolUse' && input.toolCall?.args?.Path && !['read_file', 'edit_file', 'write_file'].includes(input.toolCall.name)) {
    process.stdout.write(JSON.stringify({decision: 'deny', reason: 'Antigravity file-tool schema is not verified for the project-local guard.'}));
    process.exit(0);
  }
  if (input.toolCall?.name === 'edit_file' || input.toolCall?.name === 'write_file') {
    const mapped = input.toolCall.name === 'edit_file' ? 'replace_file_content' : 'write_to_file';
    input = {...input, toolCall: {...input.toolCall, name: mapped, args: {...input.toolCall.args, TargetFile: input.toolCall.args.Path}}};
  }
  const result = spawnSync(process.execPath, [path.join(root, '.agents/hooks/collab-guard.mjs'), 'antigravity', event], {cwd: root, env: {...process.env, MSA_GLOBAL_COORD_STATE: globalStateFile, MSA_GLOBAL_COORD_MODULE: fileURLToPath(new URL('./coord.mjs', import.meta.url))}, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 8000});
  if (agPre && result.status !== 0) failClosed('Project-local guard failed: ' + String(result.stderr || result.error?.message || 'exit ' + result.status).trim().slice(-300));
  process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? ''); process.exit(result.status ?? 2);
}

const coord = createCoord(root), id = delegated ? process.env.AGENT_COLLAB_TASK_ID : sessionTaskId(agent, owner);
let childParent = null;
if (ag && !delegated && hasWorkspace && event === 'PreToolUse' && typeof session === 'string') { try { childParent = coord.childLink(session, input.lastUserInput); } catch {} }
// Native subagents (Claude/Codex actor, linked Antigravity child) follow worker rules: no delegation, no Git mutation.
const worker = delegated || !!actor || !!childParent;
const meta = {agent, session, actor, parent: actor ? sessionTaskId(agent, session) : childParent, pid: delegated ? Number(process.env.AGENT_COLLAB_WORKER_PID) : process.ppid};
const collectStrings = (v, out = []) => { if (typeof v === 'string') out.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) collectStrings(x, out); return out; };
const deny = (code, reason) => {
  coord.audit('deny', {agent, session, hook: event, tool, code});
  emit(ag ? {decision: 'deny', reason: `[agent-collab:${code}] ${reason}`} : {hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `[agent-collab:${code}] ${reason}`}});
  process.exit(0);
};

const fmtTime = iso => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

try {
  let sessionRecord = null;
  if (['SessionStart', 'UserPromptSubmit', 'PreToolUse'].includes(event)) {
    const promptText = String(input.prompt ?? input.user_prompt ?? input.lastUserInput ?? '');
    const promptAuth = event === 'UserPromptSubmit'
      ? (hasExplicitDelegationPrompt(promptText) ? true : revokesDelegationPrompt(promptText) ? false : undefined)
      : (ag && event === 'PreToolUse'
        ? (hasExplicitDelegationPrompt(input.lastUserInput) ? true : revokesDelegationPrompt(input.lastUserInput) ? false : undefined)
        : undefined);
    // true = all owners; an array = only the agents named in the takeover clause.
    const takeoverOf = text => hasExplicitTakeoverPrompt(text) ? (takeoverAgents(text) ?? true) : revokesTakeoverPrompt(text) ? false : undefined;
    const takeoverAuth = event === 'UserPromptSubmit' ? takeoverOf(promptText)
      : (ag && event === 'PreToolUse' ? takeoverOf(input.lastUserInput) : undefined);
    if (!actor) sessionRecord = coord.session({session, agent, worktree: root, delegated, delegationAuthorized: promptAuth, takeoverAuthorized: takeoverAuth});
    if (delegated) { if (!id || !coord.get(id)) deny('MISSING_TASK', 'Delegated task is not active.'); coord.attach(id, agent, session); }
  }
  coord.audit('hook', {agent, session, hook: event, tool, toolId, task: id, project: root});

  if (event === 'SessionStart') {
    coord.sweepTemporary();
    if (!ag && agent === 'claude' && process.env.CLAUDE_ENV_FILE) {
      appendFileSync(process.env.CLAUDE_ENV_FILE, `\nexport AGENT_COLLAB_NATIVE_SESSION_ID='${session}'\nexport AGENT_COLLAB_NATIVE_AGENT='claude'\nunset CODEX_THREAD_ID CODEX_SESSION_ID\n`);
    }
    const standingGrant = !delegated && hasWorkspace && hasProjectStandingDelegation(root);
    const gateNote = delegated
      ? 'Worker: do not delegate; keep assigned scope.'
      : standingGrant
        ? 'Project standing-delegation grant active. Shared task coordination active.'
        : ag
          ? 'Cross-agent and worker delegation require an explicit user prompt or project standing-delegation grant. Native Orchestrator plan-execute is unaffected. Shared task coordination active.'
          : 'Delegation (cross-agent and worker/subagent) requires an explicit user prompt or project standing-delegation grant. Shared task coordination active.';
    let provNote = '';
    if (!delegated && hasWorkspace) {
      const sum = coord.summary(root, id, session, agent, otherWorktrees(root));
      const parts = [];
      if (sum.active.length) parts.push(`Active writers: ${sum.active.map(t => `${t.agent}(${t.scopes.length || t.ephemeral.length || 'shell'})`).join(', ')}.`);
      if (sum.recentEdits.length) parts.push(`Recent edits: ${sum.recentEdits.map(e => `${e.rel} (${e.agent} ${fmtTime(e.at)})`).join(', ')}.`);
      if (sum.dirtyByOthers?.length) parts.push(`Uncommitted dirty files by other sessions: ${sum.dirtyByOthers.map(g => `${g.agent} (${g.count}: ${g.files.slice(0, 4).join(', ')}${g.count > 4 ? ', ...' : ''})`).join('; ')}. Do not mix unrelated edits; wait for commit, use a separate git worktree, or ask the user to authorize takeover.`);
      if (sum.elsewhere.length) parts.push(`Work in other worktrees of this repository: ${sum.elsewhere.slice(0, 6).map(e => `${e.worktree}: ${e.agent} (${e.files.length ? `${e.files.length}: ${e.files.slice(0, 4).join(', ')}${e.files.length > 4 ? ', ...' : ''}` : 'active'})`).join('; ')}${sum.elsewhere.length > 6 ? '; ...' : ''}. Before you edit the same files, read "Parallel work" in ${COLLAB_DIR}/AGENT_WORKFLOW.md.`);
      const handoff = `${COLLAB_DIR}/state/handoff/${path.basename(root)}.md`, written = statSync(handoff, {throwIfNoEntry: false})?.mtimeMs;
      if (sum.handedToMe?.length) parts.push(`Files handed off to ${agent}: ${sum.handedToMe.slice(0, 6).map(h => `${h.file} (from ${h.from})`).join(', ')}${sum.handedToMe.length > 6 ? ', ...' : ''}. Read ${handoff} before you continue.`);
      else if (Date.now() - written < 14 * 24 * 3600 * 1000) parts.push(`Handoff note of ${new Date(written).toISOString().slice(0, 10)}: ${handoff}. Read it only if you continue that work, and check it against the current files.`);
      if (parts.length) provNote = ' ' + parts.join(' ');
    }
    const quota = quotaFor(true);
    const note = `[agent-collab] agent=${agent} session=${session} project=${root}. ${gateNote}${provNote}${ag ? ` Explicit delegation/conflicts: ${COLLAB_DIR}/PROTOCOL.md.` : ''}${quota ? ' ' + quota : ''}`;
    emit(ag ? {injectSteps: [{systemMessage: {systemMessage: note}}]} : {hookSpecificOutput: {hookEventName: event, additionalContext: note}});
  } else if (event === 'UserPromptSubmit') {
    const quota = quotaFor(false);
    emit(quota ? {hookSpecificOutput: {hookEventName: 'UserPromptSubmit', additionalContext: quota}} : {});
  } else if (event === 'SubagentStart') {
    // Register the native subagent as a child task, so the parent's Stop keeps the delegation grant
    // while a background subagent still runs (its result arrives in a later turn without a new prompt).
    if (actor && !delegated) coord.claim(id, meta, root, [], null, true, {leaseMs: 2 * 3600 * 1000});
    emit({});
  } else if (['Stop', 'StopFailure', 'SessionEnd', 'Interrupt', 'SubagentStop'].includes(event)) {
    if (!delegated) {
      const released = coord.release(id);
      if (released.released) {
        if (released.ranShellWrite && hasWorkspace && existsSync(path.join(root, '.git'))) {
          const liveDirty = gitDirtyFiles(root, null);
          if (liveDirty !== null) coord.syncShellDirtyOwners(id, meta, root, liveDirty, released.dirtyBaseline);
        }
        if (!actor && session && event !== 'SessionEnd' && event !== 'SubagentStop') coord.clearDelegation(agent, session);
      }
    }
    if (!actor && event === 'SessionEnd') coord.endSession(agent, session);
    emit(ag ? {decision: 'stop'} : {});
  } else if (['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'].includes(event)) {
    const response = input.toolResponse ?? input.response ?? input.result;
    const completeShell = !ag || !!input.error || Number.isInteger(response?.exitCode) || Number.isInteger(response?.exit_code);
    // A background Bash call reports PostToolUse at launch; keep its reservation until the turn ends.
    if (killedToolId || (command !== null && completeShell && args.run_in_background !== true)) coord.unclaim(id, killedToolId ?? toolId);
    if (ag && tool === 'invoke_subagent' && event === 'PostToolUse' && !input.error) {
      const ids = [...new Set(JSON.stringify(response ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [])].filter(x => x !== session);
      if (ids.length) coord.linkChildren(id, ids);
    }
    if (fileTool && typeof toolId === 'string') {
      const success = event === 'PostToolUse' && !input.error && input.tool_response?.isError !== true
        && Number(input.tool_response?.exit_code ?? 0) === 0;
      coord.finishEdit(id, toolId, success);
    }
    emit({});
  } else if (event === 'PostToolBatch') {
    for (const call of input.tool_calls ?? []) if (typeof call.tool_use_id === 'string' && !call.tool_input?.run_in_background) coord.unclaim(id, call.tool_use_id);
    emit({});
  } else if (event === 'PreToolUse') {
    if (isReadTool(tool, args)) { if (ag) emit({decision: 'allow'}); process.exit(0); }
    if (worker && isDelegationTool) deny('NESTED_DELEGATION', 'Workers and native subagents cannot delegate.');
    if (ag && tool === 'call_mcp_tool' && /^agy-fast/i.test(String(args.ServerName ?? ''))) deny('AGY_FAST_LAZY', 'The guard cannot read the lazy call_mcp_tool form of agy-fast. Use the eager mcp_agy-fast_fast_* tools or the native tools.');
    if (fast === 'run_checks') {
      if (command === 'agy-fast-invalid-run-checks') deny('AGY_FAST_ARGS', 'run_checks needs a non-empty commands list where every item has a command string.');
      // A per-command cwd outside the execution folder would escape the claim of this call.
      if (fastCommands.some(c => c.cwd !== undefined && (typeof c.cwd !== 'string' || !within(canonical(path.resolve(executionCwd, c.cwd)), canonical(executionCwd))))) deny('AGY_FAST_CWD', 'Each run_checks command cwd must stay inside the cwd of the call.');
    }
    if (fast === 'apply_edits' && typeof args.verify === 'string' && args.verify.trim()) {
      // The verify command runs after the edits; reject what the shell policy would reject for run_command.
      const v = classifyShell(args.verify, {allowCommit: false, allowPush: false, ...shellContext});
      if (v !== 'read' && v !== 'write') deny('AGY_FAST_VERIFY', 'The verify command is not allowed (git mutation or delegation). Run it as a normal command instead.');
    }
    const isDelegationAllowed = () => (hasWorkspace && hasProjectStandingDelegation(root)) || Boolean(sessionRecord?.delegationAuthorized);
    if (!delegated && isDelegationTool && !isDelegationAllowed()) {
      deny('EXPLICIT_DELEGATION_REQUIRED', 'Delegation requires an explicit user request in the current prompt (for example, "delegasikan" or "use worker") or a project standing-delegation grant in AGENTS.md/CLAUDE.md.');
    }

    if (ag && !delegated && isDelegationTool && tool !== 'define_subagent') coord.selectRoute({agent, session, worktree: root}, 'native');
    if (ag && !delegated && tool === 'invoke_subagent' && !isUtilitySubagent) coord.noteSubagentSpawn(id, root, utilitySpecs.map(spec => spec?.Prompt));

    const targets = [];
    // Path arguments of tools that do not write (for example change_directory) must not reserve a folder.
    const writesPaths = fileTool || /(?:write|edit|create|delete|remove|move|rename|patch|save|replace|insert|upload)/i.test(tool ?? '');
    if (writesPaths) for (const p of [args.file_path, args.filePath, args.notebook_path, args.path, args.Path, args.TargetFile, ...(Array.isArray(args.paths) ? args.paths : [])]) if (typeof p === 'string') targets.push(p);
    if (fast === 'apply_edits') {
      let edits = args.edits;
      if (typeof edits === 'string') { try { edits = JSON.parse(edits); } catch { edits = null; } }
      if (!Array.isArray(edits) || !edits.length || edits.some(e => typeof e?.path !== 'string' || !e.path)) deny('AGY_FAST_ARGS', 'apply_edits needs a non-empty edits list where every item has a path.');
      const editBase = path.resolve(cwd, typeof args.cwd === 'string' ? args.cwd : '.');
      for (const e of edits) targets.push(path.resolve(editBase, e.path));
    }
    for (const v of Object.values(args)) if (typeof v === 'string') for (const m of v.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)) targets.push(m[1]);

    let removalTarget = null;
    const isCommitWorker = delegated && process.env.AGENT_COLLAB_COMMIT_WORKER === '1' && process.env.AGENT_COLLAB_MODE === 'write';
    if (command !== null) {
      const removal = command.trim().match(/^git(?:\.exe)? +worktree +remove +(?:"([^"$`%&|<>;\r\n]+)"|'([^'$`%&|<>;\r\n]+)'|([\w./:\\-]+))$/i);
      const verdict = classifyShell(command, {allowCommit: !delegated || isCommitWorker, allowPush: !worker, allowWorktreeRemove: !worker && !!removal, ...shellContext}); // native commit subagents: AGENT_WORKFLOW "Commit-only work"
      if (!delegated && (verdict === 'self' || verdict === 'delegate') && !isDelegationAllowed()) {
        deny('EXPLICIT_DELEGATION_REQUIRED', 'Delegation requires an explicit user request in the current prompt (for example, "delegasikan" or "use worker") or a project standing-delegation grant in AGENTS.md/CLAUDE.md.');
      }
      if (ag && !delegated && verdict === 'delegate') coord.selectRoute({agent, session, worktree: root}, 'bridge');
      if (verdict === 'self' && isExactBridge(command, executionCwd) && !worker) { if (ag) emit({decision: 'allow'}); process.exit(0); }
      if (delegated && verdict === 'self') deny('NESTED_DELEGATION', 'Workers cannot invoke the bridge.');
      if (literalRead) { if (ag) emit({decision: 'allow'}); process.exit(0); }
      if (removal && !worker && verdict === 'write') {
        const git = (cwd2, ...a) => { const r = spawnSync(exe('git'), a, {cwd: cwd2, encoding: 'utf8', windowsHide: true, timeout: 5000}); return r.status === 0 ? r.stdout.trim() : null; };
        const target = canonical(path.resolve(executionCwd, removal[1] ?? removal[2] ?? removal[3]));
        const targetHead = otherWorktrees(root).includes(target) && git(target, 'rev-parse', '--verify', 'HEAD');
        if (!targetHead || git(root, 'merge-base', targetHead, 'HEAD') !== targetHead) deny('UNSAFE_WORKTREE', 'The worktree must be registered, different from the active checkout, and already merged into HEAD.');
        if (scopeContains(root, target) || git(target, 'status', '--porcelain', '--untracked-files=all', '--ignored') !== '') deny('UNSAFE_WORKTREE', 'The worktree must be outside the active checkout (or in its .claude/worktrees folder) and clean, including ignored files. Remove a dirty worktree yourself.');
        if (coord.list().some(t => t.worktree === target)) deny('WORKTREE_IN_USE', 'The worktree still has an active task.');
        removalTarget = target;
      }
      if (verdict === 'deny' && worker) deny('GIT_MUTATION', 'Git mutation requires an explicit user-managed action; workers and native subagents cannot run it.');
      if (worker && (verdict === 'delegate' || verdict === 'self')) deny('NESTED_DELEGATION', 'Workers and native subagents cannot invoke another agent.');
      if (isCommitWorker) {
        const taskRec = coord.get(id);
        if (!isCommitWorkerShell(command, taskRec?.scopes ?? [], cwd)) {
          deny('COMMIT_WORKER_SCOPE', 'Commit workers may run only git status, git diff, scoped git add, and one new git commit.');
        }
      }
      if (/(?:agents|claude|gemini)\.md/i.test(command) && hasStandingMarkerText(command)) deny('STANDING_GRANT_PROTECTED', 'Only the user may add a standing-delegation marker. Ask the user to add it manually.');
      const coordPath = canonical(fileURLToPath(new URL('./coord.mjs', import.meta.url)));
      const coordCalls = splitShell(command).map(seg => seg.argv[0] === '&' ? seg.argv.slice(1) : seg.argv)
        .filter(argv => /^(?:node|node\.exe)$/i.test(argv[0] ?? '') && canonical(path.resolve(executionCwd, argv[1] ?? '')) === coordPath);
      if (coordCalls.some(argv => argv.slice(2).includes('clear-dirty'))) {
        // Only a full takeover ("ambil alih" with no agent name) may clear the ownership of every agent.
        const takeoverAuthorized = actor ? getGlobalSession(agent, session)?.takeoverAuthorized : sessionRecord?.takeoverAuthorized;
        if (takeoverAuthorized !== true) deny('TAKEOVER_REQUIRED', 'Clearing dirty-file ownership requires explicit user takeover authorization or manual terminal execution.');
      }
      for (const argv of coordCalls.filter(a => a[2] === 'handoff')) {
        // An agent may hand off only the files of its own top-level session.
        const val = key => { const i = argv.indexOf(key); return i > 2 ? argv[i + 1] : undefined; };
        if (worker || val('--agent') !== agent || val('--session') !== session) deny('HANDOFF_IDENTITY', `Run the handoff for your own session: --agent ${agent} --session ${session}.`);
      }
      // Read-only shell commands reserve nothing. Bridge workers keep the stricter rules below.
      if (verdict === 'read' && !delegated) { if (ag) emit({decision: 'allow'}); process.exit(0); }
    }

    if (delegated && command === null && targets.length === 0) deny('UNCLASSIFIED_WORKER_TOOL', 'Worker tool has no verified read-only contract or file scope.');
    const writing = command !== null || targets.length > 0;
    if (writing) {
      if (delegated && process.env.AGENT_COLLAB_MODE === 'read') deny('READ_ONLY_WORKER', 'Read-only task cannot write.');
      if (typeof session !== 'string' || typeof toolId !== 'string' || !toolId || toolId.endsWith(':undefined')) deny('MISSING_ID', 'Native session and tool IDs are required for writes.');
      const paths = targets.map(p => canonical(path.resolve(cwd, p)));
      if (paths.some(p => /(?:^|\/)\.git(?:\/|$)/.test(p))) deny('PROTECTED_PATH', 'Do not edit Git metadata.');
      if (worker && paths.some(isAgentConfig)) deny('PROTECTED_PATH', 'Workers cannot modify agent configuration.');
      const standingTargets = paths.filter(p => STANDING_FILES.has(path.basename(p).toLowerCase()));
      if (standingTargets.length) {
        if (worker) deny('PROTECTED_PATH', 'Workers and native subagents cannot modify AGENTS.md, CLAUDE.md or GEMINI.md.');
        if (collectStrings(args).some(hasStandingMarkerText) && standingTargets.some(p => !fileHasStandingMarkerText(p))) deny('STANDING_GRANT_PROTECTED', 'Only the user may add a standing-delegation marker. Ask the user to add it manually.');
      }

      const home = os.homedir();
      const parsed = command === null ? [] : splitShell(command);
      const segments = parsed.map(seg => seg.argv[0] === '&' ? seg.argv.slice(1) : seg.argv);
      // Git commands that touch only the index, refs, or remotes reserve the .git folder, not the whole worktree,
      // so a commit does not wait for other agents that edit files.
      const INDEX_ONLY = new Set(['add', 'commit', 'push', 'status', 'diff', 'log', 'show', 'rev-parse']);
      // PROTOCOL: the orchestrator commits only after the claims of its own workers are released.
      const hasLiveChild = () => { try { const now = Date.now(); return Object.values(JSON.parse(readFileSync(globalStateFile, 'utf8')).tasks ?? {}).some(t => t.parent === id && t.leaseUntil > now); } catch { return false; } };
      const isGit = argv => /^git(?:\.exe)?$/i.test(argv[0] ?? '');
      // `git worktree add` is the way out of a busy checkout: it reserves .git and the new folder, and starts no commit.
      const addTargets = segments.map((argv, i) => parsed[i].redirect || parsed[i].dynamic ? null : worktreeAddTarget(argv));
      const gitIndexOnly = segments.length > 0 && (addTargets.every(Boolean) || !hasLiveChild()) && segments.every((argv, n) => addTargets[n] || (isGit(argv) && INDEX_ONLY.has(String(argv.find((a, i) => i > 0 && !a.startsWith('-')) ?? '').toLowerCase()) && !argv.includes('-C')));
      const baseRoot = commandRoot.startsWith('no-workspace:') ? workspace(executionCwd) : commandRoot;
      const claimPaths = command === null ? paths : isCommitWorker
        ? (coord.get(id)?.scopes ?? [workspace(executionCwd)])
        : [gitIndexOnly && existsSync(path.join(baseRoot, '.git')) ? canonical(path.join(baseRoot, '.git')) : baseRoot];
      if (command !== null && !isCommitWorker) {
        // A relative cd starts at the folder of the cd before it. shortcut: popd and subshells do not move it back; upgrade if a claim is missed.
        let cur = executionCwd;
        for (const [n, argv] of segments.entries()) {
          for (const token of argv.slice(1)) {
            const abs = shellPathToken(expandHome(token, home));
            if (abs) claimPaths.push(canonical(abs));
          }
          const to = /^(?:cd|pushd|set-location|sl|chdir)$/i.test(argv[0] ?? '') && argv.slice(1).find(a => !a.startsWith('-'));
          if (to) {
            const target = expandHome(to, home);
            const dest = target.startsWith('/') ? shellPathToken(target) : target;
            if (dest) claimPaths.push(workspace(path.resolve(cur, dest)));
            if (dest && !parsed[n].dynamic && !dest.includes('$')) cur = path.resolve(cur, dest);
          }
        }
      }
      // The claim on the outer checkout does not contain .claude/worktrees/<name>. A command that names .claude, the checkout itself,
      // or a parent folder can change or delete those worktrees, so it claims .claude too.
      if (command !== null && !isCommitWorker && !gitIndexOnly) {
        let cur = executionCwd;
        for (const argv of nestedArgv(command)) {
          const cd = /^(?:cd|pushd|set-location|sl|chdir)$/i.test(argv[0] ?? ''), recursive = argv.some(a => /^(?:-[a-z]*r[a-z]*|--recursive)$/i.test(a));
          for (const token of argv.slice(1)) {
            if (/[\s'"`(){};$,]/.test(token) || token.length > 1000) {
              if (/\.claude/i.test(token) && !isGit(argv)) claimPaths.push(canonical(path.resolve(cur, '.claude')), canonical(path.join(baseRoot, '.claude')));
              if (cd && !/["`{};$]/.test(token)) cur = shellPathToken(expandHome(token, home)) ?? path.resolve(cur, expandHome(token, home));
              continue;
            }
            const word = expandHome(token, home), named = shellPathToken(word) ?? path.resolve(cur, word);
            if (cd) { if (!token.startsWith('-')) cur = named; continue; }
            // A wildcard can match .claude when it starts with a dot, or in a recursive command.
            const parent = named.replace(/[\\/][^\\/]*[*?[].*$/, ''), full = canonical(parent !== named && (recursive || /[\\/]\.[^\\/]*[*?[]/.test(named)) ? parent : named);
            if (/\/\.claude(?:\/|$)/.test(within(full, baseRoot) ? full.slice(baseRoot.length) : full)) claimPaths.push(full);
            else if (!isGit(argv) && within(baseRoot, full)) claimPaths.push(full, canonical(path.join(baseRoot, '.claude')));
          }
        }
      }
      for (const target of addTargets) if (target) claimPaths.push(canonical(shellPathToken(expandHome(target, home)) ?? path.resolve(executionCwd, target)));
      if (removalTarget) claimPaths.push(removalTarget);
      // `git clean -ff` is the one Git command that deletes nested worktrees from the outer checkout.
      const cleans = command !== null && hasGitClean(command);
      if (cleans) claimPaths.push(...claimPaths.map(p => p + '/.claude'));
      const claimed = [...new Set(claimPaths)];
      const takeoverAuthorized = (actor ? getGlobalSession(agent, session)?.takeoverAuthorized : sessionRecord?.takeoverAuthorized) ?? false;
      // A bridge worker shares the dirty files of the session that delegated to it (its parent is in the task record).
      const caller = {id, agent, session, parent: meta.parent ?? (delegated ? taskRecord(id)?.parent ?? null : null), takeoverAuthorized};
      // The opt-out marker turns off dirty-file ownership for a worktree: only a full user takeover in this turn may touch it.
      const touchesMarker = paths.some(p => path.basename(p) === DIRTY_EXEMPT_MARKER) || (command !== null && command.includes(DIRTY_EXEMPT_MARKER));
      if (touchesMarker && (worker || takeoverAuthorized !== true)) deny('DIRTY_EXEMPT_PROTECTED', `Only the user may add or remove ${DIRTY_EXEMPT_MARKER}. Ask the user to authorize a full takeover ("ambil alih") in the current prompt, or to create the file manually.`);
      const denyDirty = (h, what) => deny('DIRTY_FILE_OWNED', `${h.rel} has uncommitted edits by ${h.owner.agent}${h.owner.handoffTo ? ` (handed off to ${h.owner.handoffTo})` : ''} (session ${String(h.owner.session ?? h.owner.task).slice(0, 8)}, ${fmtTime(h.owner.at)}).${what ? ' ' + what : ''} Commit/revert first, use a separate git worktree, or ask the user to authorize takeover ("ambil alih" or "ambil alih punya ${h.owner.agent}").`);
      if (command === null && paths.length > 0) {
        const dirtyHits = coord.checkDirtyConflicts(paths, caller);
        if (dirtyHits.length > 0) denyDirty(dirtyHits[0], '');
      }
      // Shell commands such as git reset/checkout/stash, git add -A, rm, or sed can change or discard foreign dirty files.
      if (command !== null && !isCommitWorker && hasWorkspace) {
        const shellTargets = shellDirtyTargets(command, executionCwd, baseRoot, home, workspace);
        if (shellTargets.length) {
          // Other Git commands of the outer checkout do not touch a nested worktree, unless they name it (-C, --work-tree).
          const gitOnly = !cleans && !/\.claude/i.test(command) && segments.every(argv => isGit(argv) || /^(?:cd|pushd|set-location)$/i.test(argv[0] ?? ''));
          const foreign = coord.foreignDirty(null, caller).filter(p => shellTargets.some(t => gitOnly ? scopeContains(t, p) : within(p, t)));
          const dirtyHits = foreign.length ? coord.checkDirtyConflicts(foreign, caller) : [];
          if (dirtyHits.length > 0) denyDirty(dirtyHits[0], 'This shell command can change or discard them.');
        }
      }
      // Record which files were dirty before the first shell write of this task, so release does not attribute them to it.
      let dirtyBaseline;
      if (command !== null && !isCommitWorker && hasWorkspace && baseRoot === root && !taskRecord(id)?.dirtyBaseline) {
        const before = gitDirtyFiles(root, null);
        if (before !== null) dirtyBaseline = [...before];
      }
      const shellTimeout = Number(args.timeout ?? args.timeout_ms ?? args.timeoutMs ?? 0);
      const task = coord.claim(id, meta, root, claimed, command !== null ? toolId : null, command !== null,
        {toolId: fileTool ? toolId : null, beforeClaim: localClaims(claimed, id), leaseMs: Number.isFinite(shellTimeout) && shellTimeout > 0 ? shellTimeout + 60000 : undefined, dirtyBaseline});
      const foreign = task?.foreignEdits ?? [];
      if (foreign.length && !ag) {
        const note = '[agent-collab] ' + foreign.map(e => e.rel + ' was edited by ' + e.agent + (e.actor ? '/' + e.actor : '') + ' at ' + fmtTime(e.at)).join('; ') + ' after this turn started. Re-read the file before you change it.';
        emit({hookSpecificOutput: {hookEventName: 'PreToolUse', additionalContext: note}});
        process.exit(0);
      }
    }
    if (ag) emit({decision: 'allow'});
  } else emit({});
} catch (error) {
  if (event === 'PreToolUse') deny(error.code ?? 'INTERNAL', error.message);
  else { process.stderr.write(error.message); emit({}); }
}
