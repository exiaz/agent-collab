// Global task-scoped coordinator with atomic mkdir mutex, lease/PID reaping, and recent-edit provenance.
import {appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {canonical, within, isCheckout, replaceFile} from './paths.mjs';
import {hasProjectStandingDelegation} from './policy.mjs';
import {workspace, gitDirtyFiles} from './workspace.mjs';

export const LEASE_MS = 10 * 60 * 1000;
// Session records hold the delegation grant; hooks do not fire during long reads, so they outlive the task lease.
export const SESSION_TTL_MS = 12 * 3600 * 1000;
const MAX_SHELL_LEASE_MS = 2 * 3600 * 1000;
const CHILD_LINK_TTL_MS = 30 * 60 * 1000;
const AUDIT_MAX_BYTES = 2 * 1024 * 1024;
const EDIT_TTL_MS = 24 * 3600 * 1000;
const SESSION_EDIT_TTL_MS = 6 * 3600 * 1000;
const DIRTY_MAX_PER_WT = 200;
const alive = pid => { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export class CoordError extends Error { constructor(code, message) { super(message); this.code = code; } }
// Windows can refuse to remove a folder while another process reads a file in it.
const removeLock = folder => rmSync(folder, {recursive: true, force: true, maxRetries: 5, retryDelay: 20});
// Windows reports EPERM instead of EEXIST for a folder that another process removes at this moment.
export const lockTaken = e => e.code === 'EEXIST' || (process.platform === 'win32' && e.code === 'EPERM');
// Remove a lock folder that a killed process left behind; true when the caller can try again at once. A process can be killed
// at any step, also in this function, so no leftover may block for good: a folder without a live owner is abandoned after
// 10 s, and after maxHeldMs (far longer than any real hold) the PID in it belongs to a different program.
// The marker names the one abandoned lock (PID and time), so a late process cannot remove the lock of the next owner.
export function clearAbandonedLock(folder, maxHeldMs) {
  const abandoned = () => {
    let since, owner = NaN;
    try { since = statSync(folder).mtimeMs; } catch { return null; }
    try { owner = Number(readFileSync(path.join(folder, 'owner'), 'utf8')); } catch {}
    const held = Date.now() - since, known = Number.isSafeInteger(owner) && owner > 0;
    return (known ? !alive(owner) || held > maxHeldMs : held > 10_000) ? `${known ? owner : 'none'}-${Math.round(since)}` : null;
  };
  const id = abandoned(), marker = n => `${folder}-recovery-${id}-${n}`;
  if (!id) return false;
  let n = 0;
  for (;; n++) {
    try { mkdirSync(marker(n)); break; }
    catch (e) {
      if (!lockTaken(e)) throw e;
      let age = 0; try { age = Date.now() - statSync(marker(n)).mtimeMs; } catch {}
      if (age < 10_000) return false; // Another process removes the lock now. An older marker is a leftover: use the next one.
    }
  }
  try { if (abandoned() === id) removeLock(folder); } finally { for (let i = 0; i <= n; i++) removeLock(marker(i)); }
  return true;
}
export const actorSession = (session, actor) => actor && session ? session + ':agent:' + actor : session;
export const sessionTaskId = (agent, session) => `${agent}-${createHash('sha256').update(String(session)).digest('hex').slice(0, 10)}`;

export function commonDir() { return fileURLToPath(new URL('../state/', import.meta.url)); }

// <checkout>/.claude/worktrees/<name> is a separate checkout, so a claim on the whole outer checkout does not contain it.
export const scopeContains = (scope, target) => {
  if (process.platform === 'win32') { scope = scope.toLowerCase(); target = target.toLowerCase(); }
  if (scope === '.') return true;
  if (!within(target, scope)) return false;
  const nested = target.slice(scope.length).match(/^\/\.claude\/worktrees\/[^/]+/);
  return !(nested && isCheckout(scope + nested[0]));
};
export const overlaps = (a, b) => scopeContains(a, b) || scopeContains(b, a);
const normPrompt = text => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// Provenance is keyed by the workspace that owns each file (see finishEdit).
function recordWorkspaceEdits(state, worktree, agent, session, actor, taskId, paths) {
  if (!worktree || worktree.startsWith('no-workspace:') || !paths.length) return;
  state.recentEdits ??= {};
  const list = Array.isArray(state.recentEdits[worktree]) ? state.recentEdits[worktree] : [];
  const nowIso = new Date().toISOString();
  const next = new Map(paths.map(p => [p, null]));
  for (const p of paths) {
    const rel = within(p, worktree) && p !== worktree ? p.slice(worktree.length + 1) : p;
    next.set(p, {path: p, rel, agent, session: session ?? null, ...(actor ? {actor} : {}), task: taskId, at: nowIso});
  }
  const prior = list.filter(e => !next.has(e.path)).sort((a, b) => b.at.localeCompare(a.at));
  state.recentEdits[worktree] = [...next.values(), ...prior].slice(0, 15);
}

export const AGENTS = ['claude', 'codex', 'antigravity'];
const DIRTY_BASELINE_MAX = 2000;

function sameDirtyOwner(entry, caller) {
  if (!entry || !caller) return false;
  // A handoff (coord.mjs handoff) gives the files to every session of the receiving agent.
  if (entry.handoffTo && caller.agent && entry.handoffTo === caller.agent) return true;
  if (caller.id && entry.task === caller.id) return true;
  if (entry.session && caller.session && entry.session === caller.session) return true;
  if (caller.parent && entry.task === caller.parent) return true;
  if (entry.parent && (entry.parent === caller.id || (caller.agent && caller.session && entry.parent === sessionTaskId(caller.agent, caller.session)))) return true;
  if (caller.parent && entry.parent && entry.parent === caller.parent) return true;
  return false;
}

function capDirtyMap(map) {
  const entries = Object.entries(map);
  if (entries.length <= DIRTY_MAX_PER_WT) return map;
  entries.sort((a, b) => String(b[1]?.at ?? '').localeCompare(String(a[1]?.at ?? '')));
  return Object.fromEntries(entries.slice(0, DIRTY_MAX_PER_WT));
}

// A worktree with this marker file (added only after a full user takeover) has no dirty-file ownership, for shared
// note vaults that every agent edits in turn. Scope claims still prevent concurrent writes there.
export const DIRTY_EXEMPT_MARKER = '.agent-collab-no-dirty-owner';
export const dirtyExempt = wt => typeof wt === 'string' && !wt.startsWith('no-workspace:') && existsSync(path.join(wt, DIRTY_EXEMPT_MARKER));

function recordDirtyOwners(state, worktree, agent, session, actor, taskId, parent, paths) {
  if (!worktree || worktree.startsWith('no-workspace:') || !paths.length || !existsSync(path.join(worktree, '.git')) || dirtyExempt(worktree)) return;
  state.dirtyOwners ??= {};
  const map = state.dirtyOwners[worktree] ??= {};
  const nowIso = new Date().toISOString();
  for (const p of paths) {
    const rel = within(p, worktree) && p !== worktree ? p.slice(worktree.length + 1) : p;
    map[p] = {path: p, rel, agent, session: session ?? null, ...(actor ? {actor} : {}), task: taskId, ...(parent ? {parent} : {}), at: nowIso};
  }
  state.dirtyOwners[worktree] = capDirtyMap(map);
}

function fingerprint(file) {
  try {
    const info = statSync(file);
    if (!info.isFile()) return 'unknown';
    if (info.size > 4 * 1024 * 1024) return 'unknown'; // shortcut: use the audit claim for large files until streaming verification is needed.
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch (error) { return error.code === 'ENOENT' ? null : 'unknown'; }
}

export function createCoord(cwd, statePath = null) {
  const stateFile = statePath ?? path.join(commonDir(cwd), 'coord', 'state.json');
  const dir = path.dirname(stateFile), mutex = path.join(dir, 'mutex'), auditFile = path.join(dir, 'audit.log');
  mkdirSync(dir, {recursive: true});
  const audit = (event, data) => {
    try {
      if (statSync(auditFile, {throwIfNoEntry: false})?.size >= AUDIT_MAX_BYTES) renameSync(auditFile, auditFile + '.1');
      appendFileSync(auditFile, JSON.stringify({t: new Date().toISOString(), ...data, event}) + '\n');
    } catch {}
  };
  function lock() {
    for (let i = 0; i < 150; i++) {
      try { mkdirSync(mutex); writeFileSync(path.join(mutex, 'owner'), String(process.pid)); return; }
      catch (e) {
        if (!lockTaken(e)) throw e;
        if (clearAbandonedLock(mutex, 60_000)) continue;
        sleep(20);
      }
    }
    throw new CoordError('MUTEX_BUSY', 'Coordination state is in use; try again.');
  }
  const ownsLock = () => { try { return Number(readFileSync(path.join(mutex, 'owner'), 'utf8')) === process.pid; } catch { return false; } };
  function tx(run) {
    lock();
    try {
      let state = {version: 2, tasks: {}};
      if (existsSync(stateFile)) {
        const raw = readFileSync(stateFile, 'utf8');
        let saved = null; try { saved = JSON.parse(raw); } catch {}
        if (saved && typeof saved === 'object') state = saved;
        // A power loss can leave an unreadable file. Keep it for inspection and start again: otherwise every hook of every project fails.
        else { const kept = `${stateFile}.corrupt-${Date.now()}`; renameSync(stateFile, kept); audit('state-corrupt', {kept}); }
        if (state.version !== 2) throw new CoordError('STATE_VERSION', 'Coordination state is not compatible.');
      }
      state.sessions ??= {}; state.recentEdits ??= {}; state.dirtyOwners ??= {};
      reap(state);
      const result = run(state), tmp = path.join(dir, randomUUID() + '.tmp');
      writeFileSync(tmp, JSON.stringify(state));
      // A computer that slept in this transaction can have lost the lock to another process; do not overwrite its result.
      if (!ownsLock()) { rmSync(tmp, {force: true}); throw new CoordError('MUTEX_BUSY', 'Coordination state is in use; try again.'); }
      replaceFile(tmp, stateFile);
      return result;
    } finally { if (ownsLock()) removeLock(mutex); }
  }
  function reap(state) {
    const now = Date.now();
    for (const [key, session] of Object.entries(state.sessions ?? {})) if (session.leaseUntil < now) delete state.sessions[key];
    for (const [key, link] of Object.entries(state.childLinks ?? {})) if (now - link.at >= CHILD_LINK_TTL_MS) delete state.childLinks[key];
    for (const [id, t] of Object.entries(state.tasks)) if (t.leaseUntil < now && !alive(t.pid) && !children(state, id).length) { delete state.tasks[id]; audit('reaped', {task: id}); }
    if (state.recentEdits && typeof state.recentEdits === 'object') {
      const entries = [];
      for (const [wt, items] of Object.entries(state.recentEdits)) {
        const fresh = (Array.isArray(items) ? items : []).filter(e => e?.at && (now - Date.parse(e.at)) <= EDIT_TTL_MS);
        if (!fresh.length) delete state.recentEdits[wt];
        else { state.recentEdits[wt] = fresh.slice(0, 15); entries.push([wt, Date.parse(fresh[0].at) || 0]); }
      }
      if (entries.length > 30) {
        entries.sort((a, b) => b[1] - a[1]);
        for (const [wt] of entries.slice(30)) delete state.recentEdits[wt];
      }
    }
    if (state.dirtyOwners && typeof state.dirtyOwners === 'object') {
      const wtEntries = [];
      for (const [wt, map] of Object.entries(state.dirtyOwners)) {
        if (!map || typeof map !== 'object') { delete state.dirtyOwners[wt]; continue; }
        let latest = 0;
        for (const [p, e] of Object.entries(map)) {
          const ts = e?.at ? Date.parse(e.at) : 0;
          if (!ts || (now - ts) > EDIT_TTL_MS) delete map[p];
          else if (ts > latest) latest = ts;
        }
        if (!Object.keys(map).length) delete state.dirtyOwners[wt];
        else wtEntries.push([wt, latest]);
      }
      if (wtEntries.length > 30) {
        wtEntries.sort((a, b) => b[1] - a[1]);
        for (const [wt] of wtEntries.slice(30)) delete state.dirtyOwners[wt];
      }
    }
  }
  const children = (state, id) => Object.values(state.tasks).filter(t => t.parent === id);
  // A child may take over files that its parent finished editing (handoff); a running parent shell still conflicts.
  const conflict = (state, id, worktree, scopes, parentId = state.tasks[id]?.parent) => {
    for (const t of Object.values(state.tasks)) {
      if (t.id === id) continue;
      // A worker never conflicts with its own parent, including the parent's in-flight shell claim that launched the bridge.
      const mine = t.id === parentId ? [] : [...t.scopes, ...Object.values(t.ephemeral).flat()];
      for (const s of scopes) { const hit = mine.find(m => overlaps(m, s)); if (hit) return {task: t.id, scope: hit, wanted: s}; }
    }
    return null;
  };
  const touch = (t, pid, ms = LEASE_MS) => { t.leaseUntil = Math.max(t.leaseUntil ?? 0, Date.now() + Math.min(Math.max(ms, LEASE_MS), MAX_SHELL_LEASE_MS)); if (pid) t.pid = pid; };
  const chooseRoute = (record, route) => {
    if (!record || record.agent !== 'antigravity' || !route) return;
    if (record.delegationRoute && record.delegationRoute !== route) {
      throw new CoordError('ORCHESTRATION_CONFLICT', 'This Antigravity turn already has a delegation route.');
    }
    record.delegationRoute = route;
  };
  const authorizeParent = (state, identity, {requireDelegationAuth = false, allowAnyWorktree = false} = {}) => {
    const {session, agent, parent, worktree} = identity ?? {};
    if (!session || !agent) throw new CoordError('PARENT_IDENTITY', 'The native session identity of the caller is required.');
    const s = state.sessions[sessionTaskId(agent, session)];
    if (!s || s.session !== session || s.agent !== agent) throw new CoordError('PARENT_UNKNOWN', 'The parent session is not registered by the native hook.');
    if (s.leaseUntil <= Date.now()) throw new CoordError('PARENT_EXPIRED', 'The parent session has expired; run the tool through an active native session.');
    if (s.delegated || (!allowAnyWorktree && !String(s.worktree ?? '').startsWith('no-workspace:') && s.worktree !== worktree)) throw new CoordError('PARENT_UNAUTHORIZED', 'This session is not authorized to delegate from that workspace.');
    if (parent != null && parent !== s.session && parent !== s.taskId) throw new CoordError('PARENT_MISMATCH', '--parent does not match the native session of the caller.');
    if (requireDelegationAuth && !s.delegationAuthorized && !hasProjectStandingDelegation(worktree)) throw new CoordError('EXPLICIT_DELEGATION_REQUIRED', 'Delegation requires an explicit user request in the current prompt or a project standing-delegation grant in AGENTS.md/CLAUDE.md.');
    return s.taskId;
  };
  return {
    dir,
    audit,
    serializeExternal(run) { lock(); try { return run(); } finally { rmSync(mutex, {recursive: true, force: true}); } },
    session({session, agent, worktree, delegated = false, delegationAuthorized, takeoverAuthorized}) {
      if (typeof session !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(session)) throw new CoordError('MISSING_ID', 'The native session_id is not valid.');
      return tx(state => {
        const taskId = sessionTaskId(agent, session);
        const prev = state.sessions[taskId];
        const auth = typeof delegationAuthorized === 'boolean'
          ? delegationAuthorized
          : (prev?.session === session ? Boolean(prev.delegationAuthorized) : false);
        // true = take over all dirty files; an array = take over only the files of these agents.
        const takeover = typeof takeoverAuthorized === 'boolean' || Array.isArray(takeoverAuthorized)
          ? takeoverAuthorized
          : (prev?.session === session ? (prev.takeoverAuthorized ?? false) : false);
        state.sessions[taskId] = {session, taskId, agent, worktree, delegated, delegationAuthorized: auth, takeoverAuthorized: takeover, delegationRoute: delegationAuthorized === false ? null : prev?.delegationRoute, leaseUntil: Date.now() + SESSION_TTL_MS};
        return state.sessions[taskId];
      });
    },
    clearDelegation(agent, session) {
      return tx(state => {
        const s = state.sessions[sessionTaskId(agent, session)];
        if (s) { s.delegationAuthorized = false; s.takeoverAuthorized = false; s.delegationRoute = null; }
      });
    },
    // A hook that is killed between the write and the rename leaves its temporary file. No transaction runs for an hour.
    sweepTemporary() {
      for (const name of readdirSync(dir).filter(f => f.endsWith('.tmp'))) {
        try { const file = path.join(dir, name); if (Date.now() - statSync(file).mtimeMs > 3600 * 1000) rmSync(file, {force: true}); } catch {}
      }
    },
    endSession(agent, session) { return tx(state => { delete state.sessions[sessionTaskId(agent, session)]; }); },
    // Antigravity subagents run in their own conversation and the hook payload has no parent field.
    // Link a child by the invoke_subagent result IDs, or by its first user input matching a pending spawn prompt.
    noteSubagentSpawn(parentTask, worktree, prompts) {
      return tx(state => {
        const now = Date.now();
        state.pendingSubagents = (state.pendingSubagents ?? []).filter(p => now - p.at < CHILD_LINK_TTL_MS);
        for (const prompt of prompts) { const text = normPrompt(prompt); if (text.length >= 20) state.pendingSubagents.push({parentTask, worktree, prompt: text, at: now}); }
      });
    },
    linkChildren(parentTask, ids) {
      return tx(state => { state.childLinks ??= {}; for (const id of ids) if (id && sessionTaskId('antigravity', id) !== parentTask) state.childLinks[id] = {parent: parentTask, at: Date.now()}; });
    },
    childLink(session, lastUserInput) {
      return tx(state => {
        const now = Date.now();
        state.childLinks ??= {};
        const link = state.childLinks[session];
        if (link && now - link.at < CHILD_LINK_TTL_MS) { link.at = now; return link.parent; }
        const text = normPrompt(lastUserInput);
        const pending = state.pendingSubagents ?? [];
        const i = text.length >= 20 ? pending.findIndex(p => now - p.at < CHILD_LINK_TTL_MS && (p.prompt === text || text.includes(p.prompt) || p.prompt.includes(text))) : -1;
        if (i < 0 || pending[i].parentTask === sessionTaskId('antigravity', session)) return null;
        const [hit] = pending.splice(i, 1);
        state.childLinks[session] = {parent: hit.parentTask, at: now};
        audit('child-link', {session, parent: hit.parentTask});
        return hit.parentTask;
      });
    },
    // Claude's PowerShell tool does not get the identity env (only Bash does). Accept the caller only when exactly one
    // live, explicitly authorized Claude session owns this worktree; otherwise null and the caller keeps PARENT_IDENTITY.
    soleAuthorizedSession(worktree) {
      return tx(state => {
        const hits = Object.values(state.sessions).filter(s => s.agent === 'claude' && !s.delegated && s.delegationAuthorized && s.leaseUntil > Date.now() && s.worktree === worktree);
        return hits.length === 1 ? {session: hits[0].session, agent: 'claude'} : null;
      });
    },
    parent(identity, opts) { return tx(state => authorizeParent(state, identity, opts)); },
    selectRoute(identity, route) {
      return tx(state => {
        const parent = authorizeParent(state, identity, {requireDelegationAuth: true});
        chooseRoute(state.sessions[parent], route);
      });
    },
    open({id, parent = null, parentIdentity, agent, role = 'worker', mode = 'write', worktree, scopes = [], pid = process.pid, baseline = null, fixed = false, commitOnly = false, requireDelegationAuth = false, allowAnyWorktree = false, beforeClaim, route}) {
      return tx(state => {
        if (parent !== null && authorizeParent(state, parentIdentity, {requireDelegationAuth, allowAnyWorktree}) !== parent) throw new CoordError('PARENT_MISMATCH', 'The owner of the parent task does not match.');
        if (parent !== null && route) chooseRoute(state.sessions[parent], route);
        if (parent === id) throw new CoordError('PARENT_MISMATCH', 'The child task ID must be different from the parent task ID.');
        if (state.tasks[id]) throw new CoordError('TASK_EXISTS', `Task ${id} already exists.`);
        if (mode === 'write') beforeClaim?.();
        if (mode === 'write') { const c = conflict(state, id, worktree, scopes, parent); if (c) throw new CoordError('SCOPE_CONFLICT', `Scope ${c.wanted} conflicts with task ${c.task} (${c.scope}) in the same worktree.`); }
        state.tasks[id] = {id, parent, agent, role, mode, worktree, scopes: mode === 'write' ? scopes : [], ephemeral: {}, fixed, commitOnly: !!commitOnly, baseline, pid, leaseUntil: 0, created: new Date().toISOString()};
        touch(state.tasks[id], pid); audit('open', {task: id, parent, agent, role, mode, worktree, scopes, commitOnly: !!commitOnly});
        return state.tasks[id];
      });
    },
    claim(id, meta, worktree, paths, ephemeralId = null, shell = false, {toolId, editPaths = paths, beforeClaim, leaseMs = LEASE_MS, dirtyBaseline} = {}) {
      return tx(state => {
        beforeClaim?.();
        let t = state.tasks[id];
        if (!t) { t = state.tasks[id] = {id, parent: meta.parent ?? null, agent: meta.agent, role: 'implicit', mode: 'write', worktree, scopes: [], ephemeral: {}, fixed: false, commitOnly: false, baseline: null, pid: meta.pid, leaseUntil: 0, created: new Date().toISOString()}; audit('open', {task: id, implicit: true, agent: meta.agent, worktree}); }
        if (!t.parent && meta.parent && meta.parent !== id) t.parent = meta.parent;
        if (t.mode !== 'write') throw new CoordError('READ_ONLY_TASK', `Task ${id} is read-only.`);
        if (t.fixed && shell && !t.commitOnly) throw new CoordError('SCOPED_SHELL', 'Use structured file tools inside a scoped write task.');
        if (t.fixed && shell && t.commitOnly) {
          const c = conflict(state, id, worktree, paths);
          if (c) throw new CoordError('SCOPE_CONFLICT', `Path ${c.wanted} is owned by task ${c.task} (${c.scope}) in the same worktree.`);
          if (ephemeralId) t.ephemeral[ephemeralId] = paths;
          touch(t, meta.pid); audit('claim', {task: id, agent: t.agent, paths, ephemeral: !!ephemeralId, commitOnly: true});
          return t;
        }
        if (t.fixed) { const bad = paths.filter(p => !t.scopes.some(s => scopeContains(s, p))); if (bad.length) throw new CoordError('OUT_OF_SCOPE', `Outside the scope of task ${id}: ${bad.slice(0, 5).join(', ')}`); }
        else { const c = conflict(state, id, worktree, paths); if (c) throw new CoordError('SCOPE_CONFLICT', `Path ${c.wanted} is owned by task ${c.task} (${c.scope}) in the same worktree. Wait, use a separate worktree, or ask the user.`); }
        if (!t.fixed) { if (ephemeralId) t.ephemeral[ephemeralId] = paths; else for (const p of paths) if (!t.scopes.includes(p)) t.scopes.push(p); }
        if (shell && !t.commitOnly) t.ranShellWrite = true;
        // Files that were dirty before the first shell write of this task are not attributed to it at release.
        // 'overflow' = too many files were dirty before; release then attributes no new files to this task.
        if (shell && !t.dirtyBaseline && Array.isArray(dirtyBaseline)) t.dirtyBaseline = dirtyBaseline.length <= DIRTY_BASELINE_MAX ? dirtyBaseline : 'overflow';
        if (!shell && toolId && editPaths.length) {
          t.pendingEdits ??= {};
          t.pendingEdits[toolId] = {session: meta.session, actor: meta.actor, files: Object.fromEntries(editPaths.map(file => [file, fingerprint(file)]))};
        }
        touch(t, meta.pid, shell ? leaseMs : LEASE_MS); audit('claim', {task: id, agent: t.agent, paths, ephemeral: !!ephemeralId});
        // Report edits by other sessions after this task started, so the agent can re-read before it overwrites.
        const since = Date.parse(t.created) || 0;
        const foreignEdits = shell ? [] : Object.values(state.recentEdits ?? {}).flat()
          .filter(e => e && paths.includes(e.path) && e.task !== id && (e.session ?? null) !== (meta.session ?? null) && Date.parse(e.at) >= since);
        return {...t, foreignEdits};
      });
    },
    finishEdit(id, toolId, succeeded) {
      // Phase 1 takes the pending edit; hashing and git lookups run outside the mutex; phase 2 records provenance.
      const taken = tx(state => {
        const t = state.tasks[id], edit = t?.pendingEdits?.[toolId];
        if (!edit) return null;
        delete t.pendingEdits[toolId];
        return succeeded ? {edit, worktree: t.worktree, agent: t.agent, parent: t.parent ?? null} : null;
      });
      if (!taken) return;
      const changed = Object.keys(taken.edit.files).filter(file => {
        const before = taken.edit.files[file], after = fingerprint(file);
        return before !== 'unknown' && after !== 'unknown' && before !== after;
      });
      if (!changed.length) return;
      const groups = new Map();
      for (const file of changed) {
        let wt = taken.worktree;
        try { wt = workspace(path.dirname(file)); } catch {}
        if (!groups.has(wt)) groups.set(wt, []);
        groups.get(wt).push(file);
      }
      tx(state => {
        for (const [wt, files] of groups) {
          recordWorkspaceEdits(state, wt, taken.agent, taken.edit.session, taken.edit.actor, id, files);
          recordDirtyOwners(state, wt, taken.agent, taken.edit.session, taken.edit.actor, id, taken.parent, files);
        }
      });
    },
    checkDirtyConflicts(paths, caller) {
      if (!Array.isArray(paths) || !paths.length || !existsSync(stateFile)) return [];
      let state;
      try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { return []; }
      const byWt = new Map();
      for (const p of paths) {
        for (const [wt, map] of Object.entries(state.dirtyOwners ?? {})) {
          if (dirtyExempt(wt)) continue;
          const entry = map?.[p];
          if (!entry || sameDirtyOwner(entry, caller)) continue;
          if (!byWt.has(wt)) byWt.set(wt, []);
          byWt.get(wt).push({file: p, rel: entry.rel ?? p, worktree: wt, owner: entry});
        }
      }
      if (!byWt.size) return [];
      const takeover = caller?.takeoverAuthorized;
      if (takeover === true || Array.isArray(takeover)) {
        const taken = [];
        for (const [wt, items] of byWt) {
          const keep = items.filter(i => !(takeover === true || takeover.includes(i.owner.agent)));
          taken.push(...items.filter(i => !keep.includes(i)).map(i => i.file));
          if (keep.length) byWt.set(wt, keep); else byWt.delete(wt);
        }
        if (taken.length) audit('dirty-takeover', {agent: caller.agent, session: caller.session, task: caller.id, files: taken});
        if (!byWt.size) return [];
      }
      const stillDirty = [], nowClean = [];
      for (const [wt, items] of byWt) {
        const dirtySet = gitDirtyFiles(wt, items.map(i => i.file));
        if (dirtySet === null) continue;
        for (const item of items) {
          if (dirtySet.has(item.file)) stillDirty.push(item);
          else nowClean.push({wt, file: item.file});
        }
      }
      if (nowClean.length) {
        tx(st => {
          for (const {wt, file} of nowClean) {
            const m = st.dirtyOwners?.[wt];
            if (m) { delete m[file]; if (!Object.keys(m).length) delete st.dirtyOwners[wt]; }
          }
        });
      }
      return stillDirty;
    },
    syncShellDirtyOwners(id, meta, worktree, dirtySet, baseline = null) {
      if (!worktree || worktree.startsWith('no-workspace:') || !(dirtySet instanceof Set) || !existsSync(path.join(worktree, '.git'))) return;
      if (dirtyExempt(worktree)) { tx(state => { delete state.dirtyOwners?.[worktree]; }); return; }
      const before = Array.isArray(baseline) ? new Set(baseline) : null, overflow = baseline === 'overflow';
      tx(state => {
        state.dirtyOwners ??= {};
        const map = state.dirtyOwners[worktree] ??= {};
        for (const existing of Object.keys(map)) if (!dirtySet.has(existing)) delete map[existing];
        const nowIso = new Date().toISOString();
        for (const p of dirtySet) {
          // shortcut: without a baseline (no earlier shell claim), every unowned dirty file is attributed to this task.
          if (!overflow && !map[p] && !before?.has(p)) {
            const rel = within(p, worktree) && p !== worktree ? p.slice(worktree.length + 1) : p;
            map[p] = {path: p, rel, agent: meta.agent, session: meta.session ?? null, ...(meta.actor ? {actor: meta.actor} : {}), task: id, ...(meta.parent ? {parent: meta.parent} : {}), at: nowIso};
          }
        }
        if (!Object.keys(map).length) delete state.dirtyOwners[worktree];
        else state.dirtyOwners[worktree] = capDirtyMap(map);
      });
    },
    clearDirty(worktree = null) {
      return tx(state => {
        state.dirtyOwners ??= {};
        if (!worktree) { const n = Object.keys(state.dirtyOwners).length; state.dirtyOwners = {}; return {cleared: n}; }
        const wt = canonical(worktree);
        const existed = !!state.dirtyOwners[wt];
        delete state.dirtyOwners[wt];
        return {cleared: existed ? 1 : 0, worktree: wt};
      });
    },
    // Dirty files in a worktree that belong to another owner (no Git verification; checkDirtyConflicts does that).
    // worktree null = every worktree (a shell command can reach another repository, for example with git -C).
    foreignDirty(worktree, caller) {
      if (!existsSync(stateFile)) return [];
      try {
        const owners = JSON.parse(readFileSync(stateFile, 'utf8')).dirtyOwners ?? {};
        const maps = (worktree ? [[worktree, owners[worktree] ?? {}]] : Object.entries(owners)).filter(([wt]) => !dirtyExempt(wt)).map(([, m]) => m);
        return maps.flatMap(map => Object.values(map ?? {})).filter(e => e?.path && !sameDirtyOwner(e, caller)).map(e => e.path);
      } catch { return []; }
    },
    // Give the dirty files of one session to another agent. liveDirty adds files that this session changed
    // with shell commands in its current task (not yet synced), when the task has a dirty baseline.
    handoff({worktree, agent, session, to, liveDirty = null}) {
      if (!AGENTS.includes(agent) || !AGENTS.includes(to)) throw new CoordError('BAD_ARGS', 'Use agents claude, codex, or antigravity.');
      if (typeof session !== 'string' || !session) throw new CoordError('MISSING_ID', 'The native session_id is required.');
      return tx(state => {
        state.dirtyOwners ??= {};
        const map = state.dirtyOwners[worktree] ??= {};
        const nowIso = new Date().toISOString(), taskId = sessionTaskId(agent, session), files = [];
        const task = state.tasks[taskId];
        // The baseline describes the worktree of the live task only.
        if (liveDirty instanceof Set && Array.isArray(task?.dirtyBaseline) && task.worktree === worktree) {
          const before = new Set(task.dirtyBaseline);
          for (const p of liveDirty) {
            if (map[p] || before.has(p)) continue;
            const rel = within(p, worktree) && p !== worktree ? p.slice(worktree.length + 1) : p;
            map[p] = {path: p, rel, agent, session, task: taskId, at: nowIso};
          }
        }
        const handed = new Set();
        for (const e of Object.values(map)) {
          if (!e || e.agent !== agent || (e.session !== session && e.parent !== taskId)) continue;
          e.handoffTo = to; e.handoffFrom = session; e.at = nowIso; files.push(e.rel ?? e.path); handed.add(e.path);
        }
        // The caller stops work on handed-off files, so its live file claims on them end now, not at its next Stop.
        if (task && handed.size) task.scopes = task.scopes.filter(s => !handed.has(s));
        if (!Object.keys(map).length) delete state.dirtyOwners[worktree];
        audit('handoff', {agent, session, to, worktree, files});
        return {worktree, from: agent, to, files};
      });
    },
    unclaim(id, ephemeralId) { return tx(state => { const t = state.tasks[id]; if (t && t.ephemeral[ephemeralId]) { delete t.ephemeral[ephemeralId]; touch(t); audit('unclaim', {task: id, toolId: ephemeralId}); } }); },
    attach(id, agent, session) { return tx(state => { const t = state.tasks[id]; if (!t || t.agent !== agent) throw new CoordError('MISSING_TASK', 'Worker task identity mismatch.'); t.nativeSession = session; touch(t); }); },
    renew(id, pid) { return tx(state => { const t = state.tasks[id]; if (t) touch(t, pid); return !!t; }); },
    release(id, {force = false} = {}) {
      return tx(state => {
        const live = children(state, id).map(c => c.id);
        if (live.length && !force) { audit('release-refused', {task: id, children: live}); return {released: false, reason: 'ACTIVE_CHILDREN', children: live}; }
        if (!state.tasks[id]) return {released: true, ranShellWrite: false};
        const ranShellWrite = Boolean(state.tasks[id].ranShellWrite), dirtyBaseline = state.tasks[id].dirtyBaseline ?? null;
        delete state.tasks[id]; audit('release', {task: id}); return {released: true, ranShellWrite, dirtyBaseline};
      });
    },
    summary(worktree, selfTaskId, selfSession = null, selfAgent = null, otherWorktrees = []) {
      const none = {active: [], recentEdits: [], dirtyByOthers: [], handedToMe: [], elsewhere: []};
      if (!worktree || worktree.startsWith('no-workspace:') || !existsSync(stateFile)) return none;
      try {
        const state = JSON.parse(readFileSync(stateFile, 'utf8')), now = Date.now();
        const active = Object.values(state.tasks ?? {})
          .filter(t => t.id !== selfTaskId && t.mode === 'write' && t.worktree === worktree && (t.leaseUntil > now || alive(t.pid)))
          .map(t => ({id: t.id, agent: t.agent, scopes: t.scopes, ephemeral: Object.values(t.ephemeral ?? {}).flat()}));
        const recentEdits = (state.recentEdits?.[worktree] ?? [])
          .filter(e => e?.at && (now - Date.parse(e.at)) <= SESSION_EDIT_TTL_MS)
          .slice(0, 5);
        const own = dirtyExempt(worktree) ? [] : Object.values(state.dirtyOwners?.[worktree] ?? {});
        const foreignEntries = own.filter(e => e && !sameDirtyOwner(e, {id: selfTaskId, session: selfSession, agent: selfAgent}));
        const handedToMe = own.filter(e => e?.handoffTo && e.handoffTo === selfAgent && e.session !== selfSession)
          .map(e => ({from: e.agent, file: e.rel ?? e.path}));
        let dirtyByOthers = [];
        if (foreignEntries.length) {
          const dirtySet = gitDirtyFiles(worktree, null);
          const nowClean = [];
          const byAgent = new Map();
          for (const e of foreignEntries) {
            if (dirtySet !== null && !dirtySet.has(e.path)) { nowClean.push(e.path); continue; }
            if (!byAgent.has(e.agent)) byAgent.set(e.agent, []);
            byAgent.get(e.agent).push(e.rel ?? e.path);
          }
          if (nowClean.length) {
            tx(st => {
              const m = st.dirtyOwners?.[worktree];
              if (m) { for (const p of nowClean) delete m[p]; if (!Object.keys(m).length) delete st.dirtyOwners[worktree]; }
            });
          }
          dirtyByOthers = [...byAgent.entries()].map(([agent, files]) => ({agent, count: files.length, files}));
        }
        // Work of other sessions in the other worktrees of this repository: live tasks and uncommitted edits.
        const self = {id: selfTaskId, session: selfSession, agent: selfAgent}, elsewhere = [];
        for (const wt of otherWorktrees) {
          if (elsewhere.length > 6 || Date.now() - now > 2000) break; // The note shows six; each git status can take 3 s of the 10 s hook timeout.
          const byAgent = new Map();
          const note = (agent, rel) => { if (!byAgent.has(agent)) byAgent.set(agent, new Set()); if (rel) byAgent.get(agent).add(rel); };
          for (const t of Object.values(state.tasks ?? {})) {
            if (t.id === selfTaskId || t.parent === selfTaskId || t.mode !== 'write' || !(t.leaseUntil > now || alive(t.pid))) continue;
            if (t.worktree === wt) note(t.agent);
            for (const s of t.scopes) if (scopeContains(wt, s)) note(t.agent, s.slice(wt.length + 1));
          }
          const entries = dirtyExempt(wt) ? [] : Object.values(state.dirtyOwners?.[wt] ?? {}).filter(e => e && !sameDirtyOwner(e, self));
          const dirtySet = entries.length ? gitDirtyFiles(wt, entries.map(e => e.path)) : null;
          for (const e of entries) if (dirtySet?.has(e.path)) note(e.agent, e.rel ?? e.path);
          for (const [agent, files] of byAgent) elsewhere.push({worktree: wt, agent, files: [...files]});
        }
        return {active, recentEdits, dirtyByOthers, handedToMe, elsewhere};
      } catch { return none; }
    },
    get(id) { return tx(state => state.tasks[id] ?? null); },
    list() { return tx(state => Object.values(state.tasks)); },
  };
}

export {canonical, within};

if (process.argv[1] && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) {
  try {
    const cmd = process.argv[2];
    if (cmd === 'clear-dirty' && (process.argv.length === 3 || process.argv.length === 4)) {
      const target = process.argv[3] ? workspace(path.resolve(process.argv[3])) : null;
      process.stdout.write(JSON.stringify(createCoord(target ?? process.cwd()).clearDirty(target)) + '\n');
    } else if (cmd === 'handoff' && process.argv.length === 10) {
      // node coord.mjs handoff <workspace> --to AGENT --agent AGENT --session ID
      const opt = {};
      for (let i = 4; i < 10; i += 2) {
        const key = process.argv[i];
        if (!['--to', '--agent', '--session'].includes(key) || key.slice(2) in opt) throw Error('Use: node coord.mjs handoff <workspace> --to AGENT --agent AGENT --session ID');
        opt[key.slice(2)] = process.argv[i + 1];
      }
      const target = workspace(path.resolve(process.argv[3]));
      const result = createCoord(target).handoff({worktree: target, agent: opt.agent, session: opt.session, to: opt.to, liveDirty: gitDirtyFiles(target, null)});
      process.stdout.write(JSON.stringify(result) + '\n');
    } else if (process.argv.length === 3 && cmd === 'status') {
      const dir = path.join(commonDir(), 'coord'), statePath = path.join(dir, 'state.json');
      const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {version: 2, tasks: {}};
      process.stdout.write(JSON.stringify({
        mode: 'global-task-scoped',
        statePath,
        leaseMs: LEASE_MS,
        tasks: Object.values(state.tasks ?? {}),
        sessions: Object.values(state.sessions ?? {}),
        recentEdits: state.recentEdits ?? {},
        dirtyOwners: state.dirtyOwners ?? {},
        mutex: existsSync(path.join(dir, 'mutex')),
        recovery: existsSync(path.join(dir, 'mutex-recovery')),
      }, null, 2) + '\n');
    } else throw Error('Use: node coord.mjs status | clear-dirty [workspace] | handoff <workspace> --to AGENT --agent AGENT --session ID');
  } catch (e) { process.stderr.write(e.message + '\n'); process.exitCode = 1; }
}
