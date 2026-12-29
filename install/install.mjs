#!/usr/bin/env node
// Installs the agent-collab setup for Claude Code, Codex and Antigravity.
// Default is a dry run. Use --apply to write. Every changed file is backed up first.
// Agents that are not installed are skipped; a failure in one agent does not stop the others.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {canonical, exe, replaceFile} from '../runtime/paths.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGENTS = ['claude', 'codex', 'antigravity'];
const VENDORED_SKILLS = ['karpathy-guidelines', 'asd-ste100', 'awesome-design-md', 'shared-conversation-history'];
// A guard hook: "runtime/guard.mjs" followed by the agent name, whatever the install folder is called.
const GUARD_MARK = /runtime[\\/]+guard\.mjs"?\s+(?:claude|codex|antigravity)\b/i;
// Characters that a shell or PowerShell could evaluate inside a quoted hook command.
const UNSAFE_PATH = /["'`$;&|<>%!\r\n]/;

function parseArgs(argv) {
  const o = {apply: false, skills: false, setModels: false, keepDocs: false, agents: null, home: null, collabDir: null, help: false};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (!argv[i + 1]) throw Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--apply') o.apply = true;
    else if (a === '--skills') o.skills = true;
    else if (a === '--set-models') o.setModels = true;
    else if (a === '--keep-docs') o.keepDocs = true;
    else if (a === '--agents') o.agents = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--home') o.home = path.resolve(next());
    else if (a === '--collab-dir') o.collabDir = path.resolve(next());
    else if (a === '-h' || a === '--help') o.help = true;
    else throw Error(`Unknown option ${a}. Run with --help.`);
  }
  if (o.agents) for (const a of o.agents) if (!AGENTS.includes(a)) throw Error(`Unknown agent ${a}. Use ${AGENTS.join(', ')}.`);
  return o;
}

const HELP = `Usage: node install/install.mjs [options]

  (no option)        Dry run: show what would change. Writes nothing.
  --apply            Write the changes (with backups).
  --skills           Also install the bundled skills and link them to each agent.
  --set-models       Also set the Claude default model to Opus 5.6 and the effort levels.
  --keep-docs        Keep an existing AGENT_WORKFLOW.md and PROTOCOL.md in the runtime folder
                     (for machines with their own notes in those files).
  --agents LIST      Only these agents, for example --agents claude,codex.
  --home DIR         Use DIR as the home folder (for tests).
  --collab-dir DIR   Install the runtime here (default ~/.agent-collab).
`;

const fwd = p => p.split(path.sep).join('/');
const exists = p => fs.existsSync(p);
const readText = p => (exists(p) ? fs.readFileSync(p, 'utf8') : null);

function onPath(cmd) {
  const win = process.platform === 'win32';
  const r = spawnSync(exe(win ? 'where' : 'which'), [win ? `$PATH:${cmd}` : cmd], {stdio: 'ignore', windowsHide: true});
  return r.status === 0;
}

// An agent is present when its config folder exists or (for the real home) its CLI is on PATH.
export function detectAgents(home, usePath) {
  const has = {
    claude: exists(path.join(home, '.claude')) || (usePath && onPath('claude')),
    codex: exists(path.join(home, '.codex')) || (usePath && onPath('codex')),
    antigravity: exists(path.join(home, '.gemini', 'config')) || exists(path.join(home, '.gemini', 'antigravity')) || (usePath && onPath('agy')),
  };
  return has;
}

// Antigravity runs hook commands without shell quoting, so a path with spaces uses its Windows short form.
function hookPath(p) {
  if (process.platform !== 'win32' || !/\s/.test(p)) return {path: fwd(p), quoted: /\s/.test(p)};
  // Verbatim arguments: Node would otherwise escape the quotes that cmd needs around the path.
  const r = spawnSync(exe('cmd'), ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], {encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true});
  const short = (r.stdout || '').trim().split(/\r?\n/).pop();
  return short && !/\s/.test(short) ? {path: fwd(short), quoted: false} : {path: fwd(p), quoted: true};
}

// Replace or append each marked block (<!-- name:start --> ... <!-- name:end -->); text outside the blocks stays.
export function upsertBlocks(text, blocksText) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = text;
  const blocks = [...blocksText.replace(/\r\n/g, '\n').matchAll(/<!-- ([a-z0-9-]+):start -->[\s\S]*?<!-- \1:end -->/g)];
  for (const [block, name] of blocks) {
    const body = block.replace(/\n/g, eol);
    // Markers count only on their own line (user text can quote them), and a match has no second start marker:
    // an orphan start marker must not pull user text into the replacement.
    const re = new RegExp(`(?<=^[ \\t\\uFEFF]*)<!-- ${name}:start -->(?=[ \\t]*$)(?:(?!^[ \\t]*<!-- ${name}:start -->[ \\t]*$)[\\s\\S])*?^[ \\t]*<!-- ${name}:end -->(?=[ \\t]*$)`, 'gm');
    let found = 0;
    out = out.replace(re, () => found++ ? '' : body); // a second copy would keep old instructions
    if (!found) out = (out.trim() ? out.replace(/\s*$/, '') + eol + eol : '') + body + eol;
  }
  return out;
}

// Replace earlier guard hook entries (only those entries, not the other hooks of the same group) with the new ones.
// The new entry takes the place of the first old one: a changed order makes Codex disable the hooks until the user trusts them again.
export function mergeHooks(hooks, add) {
  const out = {...(hooks || {})};
  const isGuard = h => GUARD_MARK.test(String(h?.command ?? '')) || (Array.isArray(h?.args) && GUARD_MARK.test(h.args.join(' ')));
  for (const event of new Set([...Object.keys(out), ...Object.keys(add)])) {
    const groups = out[event] || [];
    if (!Array.isArray(groups) && !add[event]) continue;
    const keep = [];
    let at = -1;
    for (const g of groups) {
      if (g && Array.isArray(g.hooks)) {
        const rest = g.hooks.filter(h => !isGuard(h));
        if (rest.length) keep.push(rest.length === g.hooks.length ? g : {...g, hooks: rest});
        if (at < 0 && rest.length < g.hooks.length) at = keep.length;
      } else if (!isGuard(g)) keep.push(g);
      else if (at < 0) at = keep.length;
    }
    keep.splice(at < 0 ? keep.length : at, 0, ...(add[event] || []));
    if (keep.length) out[event] = keep; else delete out[event];
  }
  return out;
}

function claudeHooks(collab) {
  const cmd = {type: 'command', command: `node "${fwd(collab)}/runtime/guard.mjs" claude`, timeout: 10};
  const plain = [{hooks: [cmd]}];
  return {
    SessionStart: plain, UserPromptSubmit: plain, Stop: plain, StopFailure: plain, SessionEnd: plain,
    SubagentStart: plain, SubagentStop: plain, PostToolBatch: plain,
    PreToolUse: [{matcher: '.*', hooks: [{...cmd, onFailure: 'block'}]}],
    PostToolUse: [{matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|mcp__ccd_session_mgmt__get_usage', hooks: [cmd]}],
    PostToolUseFailure: [{matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit', hooks: [cmd]}],
    PermissionDenied: [{matcher: '.*', hooks: [cmd]}],
  };
}

function codexHooks(collab) {
  const guard = `node "${fwd(collab)}/runtime/guard.mjs" codex`;
  const deny = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Collaboration guard failed to start. Stop writes and repair the hook."}}';
  // PreToolUse fails closed: when the guard cannot run, the tool call is denied.
  const pre = process.platform === 'win32'
    ? `try { $collabResult = & ${guard}; if ($LASTEXITCODE -ne 0) { throw "Guard failed" }; [Console]::Out.Write(($collabResult -join "\`n")) } catch { [Console]::Out.Write('${deny}') }`
    : `out=$(${guard}) && printf '%s' "$out" || printf '%s' '${deny}'`;
  const one = (command, timeout = 10) => [{hooks: [{type: 'command', command, timeout}]}];
  return {
    SessionStart: one(guard), UserPromptSubmit: one(guard), Stop: one(guard),
    SubagentStart: one(guard), SubagentStop: one(guard),
    Interrupt: one(guard, 3), SessionEnd: one(guard, 3),
    PreToolUse: [{matcher: '.*', hooks: [{type: 'command', command: pre, timeout: 10}]}],
    PostToolUse: [{matcher: '.*', hooks: [{type: 'command', command: guard, timeout: 10}]}],
  };
}

function antigravityHooks(collab) {
  const hp = hookPath(path.join(collab, 'runtime', 'guard.mjs'));
  const target = hp.quoted ? `"${hp.path}"` : hp.path;
  const cmd = ev => ({type: 'command', command: `node ${target} antigravity ${ev}`, timeout: 10});
  return {
    warn: hp.quoted ? 'The runtime path has spaces and no Windows short name; check that Antigravity runs the hook.' : null,
    hooks: {
      SessionStart: [cmd('SessionStart')],
      PreToolUse: [{matcher: '.*', hooks: [cmd('PreToolUse')]}],
      PostToolUse: [{matcher: '.*', hooks: [cmd('PostToolUse')]}],
      Stop: [cmd('Stop')],
    },
  };
}

export function run(argv, log = console.log) {
  const opt = parseArgs(argv);
  if (opt.help) { log(HELP); return 0; }
  const home = opt.home ?? os.homedir();
  const collab = opt.collabDir ?? path.join(home, '.agent-collab');
  const skillsDir = path.join(home, '.agents', 'skills');
  if (UNSAFE_PATH.test(collab)) throw Error(`The runtime folder ${collab} has a character that a shell can run ("'\`$;&|<>%!). Choose another folder with --collab-dir.`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(collab, 'backups', `install-${stamp}`);
  const render = t => t.replaceAll('{{COLLAB_DIR}}', fwd(collab)).replaceAll('{{SKILLS_DIR}}', fwd(skillsDir));
  const detected = detectAgents(home, !opt.home);
  const selected = AGENTS.filter(a => (opt.agents ? opt.agents.includes(a) : true) && detected[a]);
  const skipped = AGENTS.filter(a => !selected.includes(a));
  const changes = [], notes = [], errors = [];
  let backedUp = false;

  const backup = file => {
    if (!exists(file)) return;
    const rel = path.relative(home, file);
    const dst = path.join(backupDir, rel.startsWith('..') || path.isAbsolute(rel) ? path.join('abs', file.replace(/[:\\/]+/g, '_')) : rel);
    fs.mkdirSync(path.dirname(dst), {recursive: true});
    // dereference: a config file that is a link keeps a copy of its content, not of the link.
    fs.cpSync(file, dst, {recursive: true, dereference: true});
    backedUp = true;
  };
  const write = (file, content, what) => {
    const old = readText(file);
    if (old === content) return;
    changes.push(`${old === null ? 'create' : 'update'} ${fwd(file)}${what ? `  (${what})` : ''}`);
    if (!opt.apply) return;
    backup(file);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    // Running sessions read these files: replace them in one step, so no hook loads a half-written file.
    if (old === null) { fs.writeFileSync(file, content); return; }
    const target = fs.realpathSync(file), tmp = `${target}.${process.pid}.tmp`;
    try {
      const {mode} = fs.statSync(target);
      fs.writeFileSync(tmp, content, {mode}); // An error here (for example a full disk) leaves the old file complete.
      fs.chmodSync(tmp, mode);
      // replaceFile retries and then removes tmp. So the direct write (a file that a program holds open) has the disk space that tmp used.
      try { replaceFile(tmp, target); }
      catch { fs.writeFileSync(target, content); }
    } finally { fs.rmSync(tmp, {force: true}); }
  };
  const step = (name, fn) => { try { fn(); } catch (e) { errors.push(`${name}: ${e.message}`); } };
  const readJson = (file, fallback) => {
    const t = readText(file);
    if (t === null || !t.trim()) return fallback;
    try { return JSON.parse(t.replace(/^﻿/, '')); } catch (e) { throw Error(`${fwd(file)} is not valid JSON (${e.message}); not changed`); }
  };

  log(`${opt.apply ? 'Installing' : 'Dry run (nothing is written; add --apply to install)'}`);
  log(`Runtime folder: ${fwd(collab)}`);
  log(`Agents: ${selected.length ? selected.join(', ') : 'none found'}${skipped.length ? ` · skipped: ${skipped.join(', ')}` : ''}`);

  step('runtime', () => {
    // Imported files first and the guard last: a hook that runs during the update must find every export that a new file needs.
    const order = ['paths.mjs', 'workspace.mjs', 'policy.mjs', 'coord.mjs', 'usage.mjs'];
    const rank = f => f === 'guard.mjs' ? 99 : order.includes(f) ? order.indexOf(f) : 50;
    for (const f of fs.readdirSync(path.join(REPO, 'runtime')).filter(f => f.endsWith('.mjs')).sort((a, b) => rank(a) - rank(b))) {
      write(path.join(collab, 'runtime', f), fs.readFileSync(path.join(REPO, 'runtime', f), 'utf8'));
    }
    for (const f of ['AGENT_WORKFLOW.md', 'PROTOCOL.md']) {
      const target = path.join(collab, f);
      if (opt.keepDocs && exists(target)) { notes.push(`Kept ${fwd(target)} (--keep-docs). Compare it with docs/${f} after an update.`); continue; }
      write(target, render(fs.readFileSync(path.join(REPO, 'docs', f), 'utf8')));
    }
    write(path.join(collab, 'docs', 'role-map.html'), fs.readFileSync(path.join(REPO, 'docs', 'role-map.html'), 'utf8'));
    if (opt.apply) fs.mkdirSync(path.join(collab, 'state', 'handoff'), {recursive: true});
  });

  const blocks = render(fs.readFileSync(path.join(REPO, 'templates', 'instructions.md'), 'utf8'));
  const instructionFile = {claude: ['.claude', 'CLAUDE.md'], codex: ['.codex', 'AGENTS.md'], antigravity: ['.gemini', 'config', 'AGENTS.md']};
  for (const agent of selected) {
    step(`${agent} instructions`, () => {
      const file = path.join(home, ...instructionFile[agent]);
      write(file, upsertBlocks(readText(file) ?? '', blocks), 'shared instruction blocks');
    });
  }

  if (selected.includes('claude')) {
    step('claude agents', () => {
      for (const f of ['Explore.md', 'worker.md']) write(path.join(home, '.claude', 'agents', f), fs.readFileSync(path.join(REPO, 'templates', 'agents', 'claude', f), 'utf8'));
    });
    step('claude hooks', () => {
      const file = path.join(home, '.claude', 'settings.json');
      const s = readJson(file, {});
      s.hooks = mergeHooks(s.hooks, claudeHooks(collab));
      if (opt.setModels) {
        s.model = 'claude-opus-5-6'; // Full ID: the opus alias still means Opus 5.5 before Claude Code 2.1.354.
        s.modelSettings = {...(s.modelSettings || {}), 'claude-opus-5-6': {effortLevel: 'medium'}, 'claude-sonnet-5-6': {effortLevel: 'medium'}, 'claude-haiku-5-5': {effortLevel: 'low'}};
      }
      write(file, JSON.stringify(s, null, 2) + '\n', 'guard hooks');
    });
  }

  if (selected.includes('codex')) {
    step('codex agents', () => {
      for (const f of ['scout.toml', 'worker.toml']) write(path.join(home, '.codex', 'agents', f), fs.readFileSync(path.join(REPO, 'templates', 'agents', 'codex', f), 'utf8'));
    });
    step('codex hooks', () => {
      const file = path.join(home, '.codex', 'hooks.json');
      const s = readJson(file, {});
      s.hooks = mergeHooks(s.hooks, codexHooks(collab));
      const count = changes.length;
      write(file, JSON.stringify(s, null, 2) + '\n', 'guard hooks');
      if (changes.length > count) notes.push('Codex: open Codex and approve the changed hooks with /hooks. Until then the guard does not run in Codex.');
      const toml = readText(path.join(home, '.codex', 'config.toml')) ?? '';
      if (/^\s*\[\[?hooks\.(?!state)/m.test(toml)) notes.push('Codex: config.toml also has hook tables. Keep hooks only in ~/.codex/hooks.json.');
    });
  }

  if (selected.includes('antigravity')) {
    step('antigravity hooks', () => {
      const file = path.join(home, '.gemini', 'config', 'hooks.json');
      const s = readJson(file, {});
      const {hooks, warn} = antigravityHooks(collab);
      s['agent-collab'] = hooks;
      write(file, JSON.stringify(s, null, 2) + '\n', 'guard hooks');
      if (warn) notes.push(`Antigravity: ${warn}`);
    });
  }

  if (opt.skills) {
    step('skills', () => {
      for (const name of VENDORED_SKILLS) step(`skill ${name}`, () => {
        const src = path.join(REPO, 'skills', name), dst = path.join(skillsDir, name);
        const files = fs.readdirSync(src, {recursive: true}).filter(f => fs.statSync(path.join(src, f)).isFile());
        for (const f of files) {
          const buf = fs.readFileSync(path.join(src, f));
          const isText = /\.(md|json|mjs|js|txt)$/i.test(f);
          const content = isText ? render(buf.toString('utf8')) : buf;
          const target = path.join(dst, f);
          if (isText) write(target, content);
          else if (!exists(target) || !buf.equals(fs.readFileSync(target))) { changes.push(`copy ${fwd(target)}`); if (opt.apply) { backup(target); fs.mkdirSync(path.dirname(target), {recursive: true}); fs.writeFileSync(target, buf); } }
        }
        // Codex reads ~/.agents/skills directly; Claude and Antigravity get a link.
        const links = {claude: path.join(home, '.claude', 'skills', name), antigravity: path.join(home, '.gemini', 'config', 'skills', name)};
        for (const [agent, link] of Object.entries(links)) {
          if (!selected.includes(agent)) continue;
          // One failed link does not stop the other skills or agents.
          step(`${agent} skill link ${name}`, () => {
            let st = null; try { st = fs.lstatSync(link); } catch {}
            if (st && !st.isSymbolicLink()) { notes.push(`${agent}: ${fwd(link)} is a real folder; not replaced with a link.`); return; }
            const old = st ? fs.readlinkSync(link) : null;
            if (old !== null && path.resolve(path.dirname(link), old) === path.resolve(dst)) return;
            changes.push(`link ${fwd(link)} -> ${fwd(dst)}${old !== null ? `  (was -> ${fwd(old)})` : ''}`);
            if (!opt.apply) return;
            const type = process.platform === 'win32' ? 'junction' : 'dir';
            if (st) fs.unlinkSync(link);
            fs.mkdirSync(path.dirname(link), {recursive: true});
            try { fs.symlinkSync(dst, link, type); }
            catch (e) { if (old !== null) fs.symlinkSync(old, link, type); throw e; }
          });
        }
      });
      notes.push('Skills from their own sources (run the lines you want):',
        '  caveman (Apache-2.0):   npx skills add JuliusBrussee/caveman -g',
        '  ponytail (MIT, Claude): claude plugin marketplace add DietrichGebert/ponytail && claude plugin install ponytail@ponytail',
        '  codebase-memory:        install codebase-memory-mcp, see https://github.com/DeusData/codebase-memory-mcp');
    });
  }

  log('');
  log(changes.length ? `${opt.apply ? 'Changed' : 'Would change'} (${changes.length}):` : 'Everything is already up to date.');
  for (const c of changes) log(`  ${c}`);
  if (opt.apply && backedUp) log(`\nBackups: ${fwd(backupDir)} (same paths as under your home folder)`);
  if (skipped.length) log(`\nSkipped (not installed or not selected): ${skipped.join(', ')}. Run the installer again after you install them.`);
  if (notes.length) { log('\nNext steps:'); for (const n of notes) log(`  ${n}`); }
  if (opt.apply) log(`\nCheck the runtime: node "${fwd(path.join(collab, 'runtime', 'coord.test.mjs'))}"`);
  if (errors.length) { log('\nErrors (other steps finished):'); for (const e of errors) log(`  ${e}`); return 1; }
  return 0;
}

if (process.argv[1] && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) {
  try { process.exitCode = run(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 2; }
}
