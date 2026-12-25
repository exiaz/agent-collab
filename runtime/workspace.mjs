import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {canonical, within, exe} from './paths.mjs';
const GIT = exe('git');
export function workspace(cwd) {
  try { return canonical(execFileSync(GIT, ['rev-parse','--show-toplevel'], {cwd, encoding:'utf8', windowsHide:true, timeout:3000, stdio:['ignore','pipe','ignore']}).trim()); }
  catch { return canonical(cwd); }
}
// The other checkouts (main and linked worktrees) of the repository that owns root.
export function otherWorktrees(root) {
  try {
    return execFileSync(GIT, ['worktree', 'list', '--porcelain', '-z'], {cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']})
      .split('\0').filter(f => f.startsWith('worktree ')).map(f => canonical(f.slice(9))).filter(p => p !== root);
  } catch { return []; }
}
export function localGuard(root, agent) {
  const file = path.join(root, agent === 'codex' ? '.codex/hooks.json' : '.claude/settings.json');
  try {
    const hooks = JSON.parse(readFileSync(file,'utf8')).hooks;
    return ['SessionStart','PreToolUse','PostToolUse','Stop'].every(event => hooks?.[event]?.some(group => group.hooks?.some(h => h.command?.includes('.agents/hooks/collab-guard.mjs')))) && existsSync(path.join(root,'.agents/hooks/collab-guard.mjs'));
  } catch { return false; }
}

export function localClaims(paths, id) {
  const stores = new Map();
  for (const file of paths) {
    let dir = file;
    while (!statSync(dir, {throwIfNoEntry: false})?.isDirectory()) {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const root = workspace(dir);
    if (!localGuard(root, 'claude') && !localGuard(root, 'codex')) continue;
    if (!stores.has(root)) {
      const gitDir = execFileSync(GIT, ['rev-parse', '--git-common-dir'], {cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000}).trim();
      stores.set(root, {file: path.resolve(root, gitDir, 'msa-coord', 'state.json'), targets: []});
    }
    stores.get(root).targets.push(file);
  }
  return () => {
    for (const [root, store] of stores) {
      if (!existsSync(store.file)) continue;
      const state = JSON.parse(readFileSync(store.file, 'utf8'));
      for (const task of Object.values(state.tasks ?? {})) {
        if (task.id === id || task.worktree !== root) continue;
        if (task.leaseUntil <= Date.now()) {
          try { process.kill(task.pid, 0); }
          catch (error) { if (error.code !== 'EPERM') continue; }
        }
        const scopes = [...(task.scopes ?? []), ...Object.values(task.ephemeral ?? {}).flat()];
        for (const scope of scopes) {
          const absolute = canonical(path.resolve(root, scope));
          const overlap = store.targets.find(file => within(file, absolute) || within(absolute, file));
          if (overlap) throw Object.assign(Error('Path is owned by local project task ' + task.id + ': ' + overlap), {code: 'SCOPE_CONFLICT'});
        }
      }
    }
  };
}

export function gitDirtyFiles(worktree, targetPaths = null) {
  if (typeof worktree !== 'string' || !worktree || worktree.startsWith('no-workspace:') || !existsSync(path.join(worktree, '.git'))) return null;
  const args = ['status', '--porcelain', '-z', '-uall'];
  if (Array.isArray(targetPaths) && targetPaths.length > 0) {
    const prefix = process.platform === 'win32' ? ':(icase,literal)' : ':(literal)';
    const rels = [];
    for (const p of targetPaths) {
      if (typeof p === 'string' && within(p, worktree) && p !== worktree) rels.push(prefix + p.slice(worktree.length + 1));
    }
    if (!rels.length) return new Set();
    args.push('--', ...rels);
  }
  try {
    const out = execFileSync(GIT, args, {cwd: worktree, encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']});
    const dirty = new Set();
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3);
      if (/^\.claude\/worktrees\/[^/]+\/$/.test(rel)) continue; // A nested agent worktree owns its files itself.
      dirty.add(canonical(path.resolve(worktree, rel)));
      if (/[RC]/.test(xy)) {
        const oldRel = parts[++i];
        if (oldRel) dirty.add(canonical(path.resolve(worktree, oldRel)));
      }
    }
    return dirty;
  } catch { return null; }
}
