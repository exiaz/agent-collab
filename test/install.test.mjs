import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {run, upsertBlocks, mergeHooks} from '../install/install.mjs';

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-collab-home-'));
const quiet = () => {};
const read = p => fs.readFileSync(p, 'utf8');
const guardGroups = hooks => Object.values(hooks).flat().filter(g => /runtime[\\/]+guard\.mjs\\?"?\s+(?:claude|codex|antigravity)\b/.test(JSON.stringify(g)));

test('dry run writes nothing', () => {
  const home = tmpHome(); fs.mkdirSync(path.join(home, '.claude'));
  assert.equal(run(['--home', home], quiet), 0);
  assert.deepEqual(fs.readdirSync(home), ['.claude']);
});

test('the installer also runs through a linked repository folder', () => {
  const link = path.join(tmpHome(), 'repo');
  fs.symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link, process.platform === 'win32' ? 'junction' : 'dir');
  const out = spawnSync(process.execPath, [path.join(link, 'install', 'install.mjs'), '--help'], {encoding: 'utf8', windowsHide: true});
  assert.match(out.stdout, /^Usage:/);
});

test('only Claude installed: Codex and Antigravity are skipped without failure', () => {
  const home = tmpHome(); fs.mkdirSync(path.join(home, '.claude'));
  const out = [];
  assert.equal(run(['--home', home, '--apply'], l => out.push(l)), 0);
  assert.ok(fs.existsSync(path.join(home, '.agent-collab', 'runtime', 'guard.mjs')));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'agents', 'worker.md')));
  assert.ok(!fs.existsSync(path.join(home, '.codex')));
  assert.ok(!fs.existsSync(path.join(home, '.gemini')));
  assert.match(out.join('\n'), /skipped: codex, antigravity/);
  const md = read(path.join(home, '.claude', 'CLAUDE.md'));
  assert.match(md, /<!-- orchestrator-workers:start -->/);
  assert.doesNotMatch(md, /\{\{(COLLAB|SKILLS)_DIR\}\}/);
  assert.match(read(path.join(home, '.agent-collab', 'AGENT_WORKFLOW.md')), /Roles/);
});

test('no agent installed: the runtime still installs and the run succeeds', () => {
  const home = tmpHome();
  assert.equal(run(['--home', home, '--apply'], quiet), 0);
  assert.ok(fs.existsSync(path.join(home, '.agent-collab', 'runtime', 'coord.mjs')));
});

test('all three agents: idempotent, keeps other hooks and text, and backs up', () => {
  const home = tmpHome();
  for (const d of ['.claude', '.codex', path.join('.gemini', 'config')]) fs.mkdirSync(path.join(home, d), {recursive: true});
  const own = {type: 'command', command: 'my-own-hook.exe'};
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({theme: 'dark', hooks: {Stop: [{hooks: [own]}], PreToolUse: [{matcher: '.*', hooks: [{type: 'command', command: 'node "/old/.agent-collab/runtime/guard.mjs" claude'}]}]}}));
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# My rules\r\nKeep this line.\r\n');
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), JSON.stringify({'other-tool': {Stop: [own]}}));
  assert.equal(run(['--home', home, '--apply', '--skills'], quiet), 0);
  for (const f of ['.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/config/AGENTS.md']) assert.match(read(path.join(home, f)), /Skill or command text is not a delegation request\./, f);
  const first = Object.fromEntries(['.claude/settings.json', '.codex/hooks.json', '.codex/AGENTS.md', '.gemini/config/hooks.json'].map(f => [f, read(path.join(home, f))]));
  const out = [];
  assert.equal(run(['--home', home, '--apply', '--skills'], l => out.push(l)), 0);
  for (const [f, text] of Object.entries(first)) assert.equal(read(path.join(home, f)), text, `${f} changed on the second run`);
  assert.match(out.join('\n'), /already up to date/);

  const claude = JSON.parse(first['.claude/settings.json']);
  assert.equal(claude.theme, 'dark');
  assert.ok(claude.hooks.Stop.some(g => g.hooks.some(h => h.command === 'my-own-hook.exe')));
  assert.equal(guardGroups(claude.hooks).length, 12);
  assert.ok(!JSON.stringify(claude.hooks).includes('/old/'));
  assert.equal(guardGroups(JSON.parse(first['.codex/hooks.json']).hooks).length, 9);
  const agy = JSON.parse(first['.gemini/config/hooks.json']);
  assert.ok(agy['other-tool'] && agy['agent-collab'].PreToolUse);
  assert.match(first['.codex/AGENTS.md'], /^# My rules\r\nKeep this line\.\r\n/);
  assert.match(first['.codex/AGENTS.md'], /<!-- agent-collab:start -->\r\n/);
  const skill = read(path.join(home, '.agents', 'skills', 'shared-conversation-history', 'SKILL.md'));
  assert.doesNotMatch(skill, /\{\{SKILLS_DIR\}\}/);
  assert.ok(fs.lstatSync(path.join(home, '.claude', 'skills', 'karpathy-guidelines')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(home, '.gemini', 'config', 'skills', 'asd-ste100')).isSymbolicLink());
  const backups = path.join(home, '.agent-collab', 'backups');
  assert.ok(fs.readdirSync(backups).length >= 1);
});

test('invalid JSON in one agent fails that step only', () => {
  const home = tmpHome();
  fs.mkdirSync(path.join(home, '.claude')); fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'hooks.json'), '{ broken');
  const out = [];
  assert.equal(run(['--home', home, '--apply'], l => out.push(l)), 1);
  assert.equal(read(path.join(home, '.codex', 'hooks.json')), '{ broken');
  assert.ok(JSON.parse(read(path.join(home, '.claude', 'settings.json'))).hooks.PreToolUse);
  assert.match(out.join('\n'), /codex hooks: .*not valid JSON/);
});

test('helpers: block upsert and hook merge', () => {
  const blocks = '<!-- a:start -->\nnew A\n<!-- a:end -->\n\n<!-- b:start -->\nB\n<!-- b:end -->';
  const t = upsertBlocks('top\n<!-- a:start -->\nold A\n<!-- a:end -->\nbottom\n', blocks);
  assert.match(t, /top\n<!-- a:start -->\nnew A\n<!-- a:end -->\nbottom\n\n<!-- b:start -->\nB\n<!-- b:end -->\n$/);
  const merged = mergeHooks({Stop: [{hooks: [{command: 'node "C:\\Users\\x\\.agent-collab\\runtime\\guard.mjs" claude'}]}]}, {Stop: [{hooks: [{command: 'new'}]}]});
  assert.deepEqual(merged, {Stop: [{hooks: [{command: 'new'}]}]});
});

test('an orphan start marker does not delete the user text below it', () => {
  const block = '<!-- a:start -->\nNEW $& A\n<!-- a:end -->';
  for (const eol of ['\n', '\r\n']) {
    const user = ['top', '<!-- a:start -->', 'old', '# My rules', 'KEEP ME', ''].join(eol);
    const once = upsertBlocks(user, block), twice = upsertBlocks(once, block);
    assert.ok(once.startsWith(user.trimEnd()));
    assert.equal(twice, once);
    assert.equal(once.split('NEW $& A').length, 2);
  }
});

test('a duplicate block is removed, and the text around it stays', () => {
  const block = '<!-- a:start -->\nNEW\n<!-- a:end -->', old = n => `<!-- a:start -->\nold ${n}\n<!-- a:end -->\n`;
  const once = upsertBlocks('top\n' + old(1) + 'middle\n' + old(2) + 'bottom\n', block);
  assert.equal(once, 'top\n' + block + '\nmiddle\n\nbottom\n');
  assert.equal(upsertBlocks(once, block), once);
});

test('markers quoted inside a line are user text, also with a BOM before the real block', () => {
  const block = '<!-- a:start -->\nNEW\n<!-- a:end -->';
  const quoted = 'Do not remove `<!-- a:start -->` and `<!-- a:end -->`.\n';
  assert.equal(upsertBlocks(quoted, block), quoted + '\n' + block + '\n');
  assert.equal(upsertBlocks('\uFEFF<!-- a:start -->\nold\n<!-- a:end -->\n' + quoted, block), '\uFEFF' + block + '\n' + quoted);
});

test('a failed write of the temporary file leaves the old file complete', t => {
  const home = tmpHome(); fs.mkdirSync(path.join(home, '.claude'));
  const settings = path.join(home, '.claude', 'settings.json'); fs.writeFileSync(settings, '{"theme":"dark"}');
  const real = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => { if (String(file).endsWith('.tmp')) throw Error('ENOSPC'); return real(file, ...rest); });
  assert.equal(run(['--home', home, '--apply'], quiet), 1);
  assert.equal(read(settings), '{"theme":"dark"}');
});

test('an update replaces files in one step, imported runtime files first, and keeps the file mode', () => {
  const home = tmpHome(); fs.mkdirSync(path.join(home, '.claude'));
  const settings = path.join(home, '.claude', 'settings.json'); fs.writeFileSync(settings, '{}', {mode: 0o600});
  const out = [];
  assert.equal(run(['--home', home, '--apply'], l => out.push(l)), 0);
  const order = [...out.join('\n').matchAll(/runtime\/([a-z.]+)\.mjs$/gm)].map(m => m[1]);
  assert.deepEqual(order.slice(0, 5), ['paths', 'workspace', 'policy', 'coord', 'usage']);
  assert.equal(order.at(-1), 'guard');
  assert.ok(!fs.readdirSync(home, {recursive: true}).some(f => String(f).endsWith('.tmp')));
  if (process.platform !== 'win32') assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
});

test('hooks that other tools add later keep their order, so an update does not rewrite the hook files', () => {
  const home = tmpHome(), later = {hooks: [{type: 'command', command: 'added-later.exe'}]};
  const files = [path.join(home, '.claude', 'settings.json'), path.join(home, '.codex', 'hooks.json')];
  for (const f of files) fs.mkdirSync(path.dirname(f), {recursive: true});
  assert.equal(run(['--home', home, '--apply'], quiet), 0);
  for (const f of files) {
    const s = JSON.parse(read(f));
    s.hooks.Stop.push(later); s.hooks.PostToolUse.push(later);
    fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
  }
  const before = files.map(read), out = [];
  assert.equal(run(['--home', home], l => out.push(l)), 0);
  assert.doesNotMatch(out.join('\n'), /guard hooks|\/hooks/);
  assert.equal(run(['--home', home, '--apply'], quiet), 0);
  assert.deepEqual(files.map(read), before);

  const old = {hooks: [{command: 'node "/old/runtime/guard.mjs" codex'}]}, fresh = {hooks: [{command: 'node "/new/runtime/guard.mjs" codex'}]};
  const merged = mergeHooks({Stop: [old, later, old], Other: [later], Gone: [old]}, {Stop: [fresh], Added: [fresh]});
  assert.equal(JSON.stringify(merged), JSON.stringify({Stop: [fresh, later], Other: [later], Added: [fresh]}));
});

test('review fixes: shared hook groups, renamed install folder, unsafe path, linked config file', () => {
  const merged = mergeHooks({Stop: [{hooks: [{command: 'audit.exe'}, {command: 'node "/x/coord/runtime/guard.mjs" claude'}]}]}, {Stop: [{hooks: [{command: 'node "/y/runtime/guard.mjs" claude'}]}]});
  assert.deepEqual(merged.Stop, [{hooks: [{command: 'audit.exe'}]}, {hooks: [{command: 'node "/y/runtime/guard.mjs" claude'}]}]);
  const home = tmpHome(); fs.mkdirSync(path.join(home, '.claude'));
  const collab = path.join(home, 'coord');
  assert.equal(run(['--home', home, '--apply', '--collab-dir', collab], quiet), 0);
  assert.equal(run(['--home', home, '--apply', '--collab-dir', collab], quiet), 0);
  assert.equal(guardGroups(JSON.parse(read(path.join(home, '.claude', 'settings.json'))).hooks).length, 12);
  assert.throws(() => run(['--home', home, '--collab-dir', path.join(home, 'a$(whoami)')], quiet), /character that a shell can run/);
  // A settings file that is a link: the backup keeps its content.
  const home2 = tmpHome(); fs.mkdirSync(path.join(home2, '.claude'));
  const real = path.join(home2, 'real-settings.json'); fs.writeFileSync(real, '{"theme":"light"}');
  try { fs.symlinkSync(real, path.join(home2, '.claude', 'settings.json'), 'file'); } catch { return; } // no symlink right on this machine
  assert.equal(run(['--home', home2, '--apply'], quiet), 0);
  const b = path.join(home2, '.agent-collab', 'backups'); const dir = path.join(b, fs.readdirSync(b)[0], '.claude', 'settings.json');
  assert.ok(!fs.lstatSync(dir).isSymbolicLink());
  assert.equal(read(dir), '{"theme":"light"}');
});

test('a config file that a program holds open is updated, and no temporary file stays', () => {
  const home = tmpHome(), dir = path.join(home, '.claude'), file = path.join(dir, 'settings.json');
  fs.mkdirSync(dir); fs.writeFileSync(file, '{"theme":"light"}');
  const open = fs.openSync(file, 'r');
  try { assert.equal(run(['--home', home, '--apply'], quiet), 0); } finally { fs.closeSync(open); }
  const s = JSON.parse(read(file));
  assert.equal(s.theme, 'light');
  assert.ok(guardGroups(s.hooks).length);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
});

test('--keep-docs keeps local workflow and protocol files', () => {
  const home = tmpHome();
  const collab = path.join(home, '.agent-collab'); fs.mkdirSync(collab);
  fs.writeFileSync(path.join(collab, 'PROTOCOL.md'), 'my local notes');
  const out = [];
  assert.equal(run(['--home', home, '--apply', '--keep-docs'], l => out.push(l)), 0);
  assert.equal(read(path.join(collab, 'PROTOCOL.md')), 'my local notes');
  assert.match(read(path.join(collab, 'AGENT_WORKFLOW.md')), /Roles/);
  assert.match(out.join('\n'), /Kept .*PROTOCOL\.md/);
  assert.equal(run(['--home', home, '--apply'], quiet), 0);
  assert.notEqual(read(path.join(collab, 'PROTOCOL.md')), 'my local notes');
});

test('--set-models sets the Claude default model and keeps other model settings', () => {
  const home = tmpHome(); const file = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({model: 'opus', modelSettings: {'claude-opus-5-5': {effortLevel: 'high'}}}));
  assert.equal(run(['--home', home, '--apply'], quiet), 0);
  assert.equal(JSON.parse(read(file)).model, 'opus');
  assert.equal(run(['--home', home, '--apply', '--set-models'], quiet), 0);
  const s = JSON.parse(read(file));
  assert.equal(s.model, 'claude-opus-5-6');
  assert.deepEqual(s.modelSettings, {'claude-opus-5-5': {effortLevel: 'high'}, 'claude-opus-5-6': {effortLevel: 'medium'}, 'claude-sonnet-5-6': {effortLevel: 'medium'}, 'claude-haiku-5-5': {effortLevel: 'low'}});
});
