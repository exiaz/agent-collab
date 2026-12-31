import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The module reads these folders at load time, so they are set before the import.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-collab-history-'));
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
process.env.CODEX_HOME = path.join(dir, 'codex');
process.env.HOME = process.env.USERPROFILE = dir; // The Antigravity store has no variable of its own.
const { textContent, messages, bounded, list, read, search, main } = await import('../skills/shared-conversation-history/scripts/history.mjs');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (role, content, extra = {}) => ({ type: role, message: { role, content }, timestamp: '2026-01-01T00:00:00Z', ...extra });
function session(project, id, records, tail = '') {
  const store = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', project.replace(/[^a-z0-9]/gi, '-'));
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, id + '.jsonl'), records.map(r => JSON.stringify({ cwd: project, ...r }) + '\n').join('') + tail);
}
const project = path.join(dir, 'project-a'), other = path.join(dir, 'project-b');
const id = '11111111-1111-4111-8111-111111111111', otherId = '22222222-2222-4222-8222-222222222222';
session(project, id, [line('user', 'first'), line('assistant', [{ type: 'text', text: 'second' }]), line('user', 'third')], '{"type":"assis');
session(other, otherId, [line('user', 'elsewhere')]);

test('textContent keeps only text items', () => {
  assert.equal(textContent('plain'), 'plain');
  assert.equal(textContent([{ type: 'text', text: 'a' }, { type: 'tool_use', text: 'x' }, { type: 'output_text', text: 'b' }]), 'a\nb');
  assert.equal(textContent(null), '');
});

test('messages drops sidechain, meta, summary and empty records', () => {
  const kept = messages('claude', [line('user', 'keep'), line('user', 'x', { isSidechain: true }), line('user', 'x', { isMeta: true }), line('user', 'x', { isCompactSummary: true }), line('assistant', [])]);
  assert.deepEqual(kept.map(m => m.text), ['keep']);
});

test('bounded keeps the newest messages within the size limits', () => {
  const user = text => ({ role: 'user', text });
  assert.deepEqual(bounded(['a', 'b', 'c'].map(user), 2).map(m => m.text), ['b', 'c']);
  const cut = bounded(Array.from({ length: 7 }, () => user('x'.repeat(12001))), 7);
  assert.equal(cut.length, 5);
  assert.ok(cut.every(m => m.text.length === 12000 && m.truncated));
});

test('read returns a Claude session in order and reports an unfinished last line', async () => {
  const result = await read('claude', id, 2);
  assert.deepEqual(result.messages.map(m => m.text), ['second', 'third']);
  assert.equal(result.incompleteTail, true);
  await assert.rejects(read('claude', '33333333-3333-4333-8333-333333333333', 2), /not found/);
});

test('a message with a U+2028 line separator does not break its record', async () => {
  const separatorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', folder = path.join(dir, 'project-separator');
  session(folder, separatorId, [line('user', 'one\u2028two'), line('assistant', 'three')]);
  assert.deepEqual((await read('claude', separatorId, 5)).messages.map(m => m.text), ['one\u2028two', 'three']);
});

test('list finds only the sessions of the project; a missing store does not hide them', async () => {
  const result = await list(project, 20);
  assert.deepEqual(result.sessions.filter(s => s.provider === 'claude').map(s => s.id), [id]);
  assert.ok(result.unavailable.some(u => u.provider === 'codex'));
});

test('a SQLite store is read, or the error names the needed Node version', async () => {
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const file = path.join(process.env.CODEX_HOME, 'state_5.sqlite'), rollout = path.join(process.env.CODEX_HOME, 'r.jsonl');
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) {
    fs.writeFileSync(file, '');
    const result = await list(project, 20);
    assert.match(result.unavailable.find(u => u.provider === 'codex').error, /22\.13/);
    assert.ok(result.sessions.some(s => s.id === id));
    return;
  }
  const db = new sqlite.DatabaseSync(file);
  db.exec('CREATE TABLE threads (id, name, title, cwd, updated_at, rollout_path, archived, thread_source)');
  db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,0,NULL)').run(otherId, '', 'codex title', project, 1, rollout);
  db.close();
  fs.writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi codex' }] } }) + '\n');
  assert.equal((await list(project, 20)).sessions.find(s => s.provider === 'codex').title, 'codex title');
  assert.equal((await read('codex', otherId, 5)).messages[0].text, 'hi codex');
});

test('search and read refuse a Codex index row that names a file outside the store', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('no node:sqlite');
  const outside = path.join(dir, 'outside.jsonl'), rowId = '33333333-3333-4333-8333-333333333333';
  fs.writeFileSync(outside, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'private needle' }] } }) + '\n');
  const db = new sqlite.DatabaseSync(path.join(process.env.CODEX_HOME, 'state_5.sqlite'));
  try {
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,0,NULL)').run(rowId, '', 'outside', project, 2, outside);
    const result = await search('private needle', project, 5);
    assert.deepEqual(result.sessions, []);
    assert.match(result.unavailable.find(u => u.id === rowId).error, /not found in this provider/);
    await assert.rejects(read('codex', rowId, 5), /not found in this provider/);
  } finally { db.prepare('DELETE FROM threads WHERE id=?').run(rowId); db.close(); }
});

test('a Codex session that Codex compressed is read and searched', async t => {
  const zlib = await import('node:zlib');
  if (!zlib.zstdCompressSync || !await import('node:sqlite').catch(() => null)) return t.skip('no zstd or node:sqlite');
  const rollout = path.join(process.env.CODEX_HOME, 'r.jsonl'), text = fs.readFileSync(rollout);
  fs.writeFileSync(rollout + '.zst', zlib.zstdCompressSync(text)); fs.rmSync(rollout);
  assert.equal((await read('codex', otherId, 5)).messages[0].text, 'hi codex');
  assert.deepEqual((await search('hi codex', project, 5)).sessions.map(s => s.id), [otherId]);
  fs.writeFileSync(rollout + '.zst', 'damaged');
  await assert.rejects(read('codex', otherId, 5));
  fs.writeFileSync(rollout, text); fs.rmSync(rollout + '.zst');
});

test('Antigravity rows and indexed text are read', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('no node:sqlite');
  const store = path.join(dir, '.gemini', 'antigravity'); fs.mkdirSync(store, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(store, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, not_fully_idle, parent_conversation_id); CREATE TABLE conversations_fts (conversation_id, chunk_index, user_body, agent_body)');
  db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,0,'')").run(id, 'ag title', JSON.stringify([pathToFileURL(project).href]), '2026-01-01T00:00:00Z');
  db.prepare('INSERT INTO conversations_fts VALUES (?,0,?,?)').run(id, 'question', 'answer');
  db.close();
  assert.equal((await list(project, 20)).sessions.find(s => s.provider === 'antigravity').title, 'ag title');
  assert.deepEqual((await read('antigravity', id, 5)).messages.map(m => m.text), ['question', 'answer']);
});

const agStep = (type, content, extra = {}) => ({ type, content, created_at: '2026-01-02T00:00:00Z', ...extra });
function transcript(root, id, records) {
  const logs = path.join(dir, '.gemini', root, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), records.map(r => JSON.stringify(r) + '\n').join(''));
}

test('an Antigravity transcript of the app or the CLI wins over the index and gives a missing title', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('no node:sqlite');
  const cliId = '44444444-4444-4444-8444-444444444444';
  const db = new sqlite.DatabaseSync(path.join(dir, '.gemini', 'antigravity', 'conversation_summaries.db'));
  db.prepare("INSERT INTO conversation_summaries VALUES (?,'',?,?,0,'')").run(cliId, JSON.stringify([pathToFileURL(project).href]), '2026-01-02T00:00:00Z');
  db.close();
  transcript('antigravity-cli', cliId, [
    agStep('USER_INPUT', '<USER_REQUEST>\nfix the slider\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>'),
    agStep('GENERIC', 'tool output'), agStep('PLANNER_RESPONSE', undefined), agStep('PLANNER_RESPONSE', 'slider fixed'), agStep('SYSTEM_MESSAGE', 'internal')]);
  const row = (await list(project, 20)).sessions.find(s => s.id === cliId);
  assert.equal(row.title, 'fix the slider');
  assert.match(row.source, /antigravity-cli/);
  assert.deepEqual((await read('antigravity', cliId, 5)).messages.map(m => [m.role, m.text]), [['user', 'fix the slider'], ['assistant', 'slider fixed']]);
});

test('worktree sessions belong to their project; a similar folder name does not', async () => {
  const ids = [5, 6, 7].map(n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
  const inside = path.join(project, '.claude', 'worktrees', 'task'), sibling = project + '-wt-task';
  session(inside, ids[0], [line('user', 'in the worktree')]);
  session(sibling, ids[1], [line('user', 'in the sibling')]);
  session(project + '-two', ids[2], [line('user', 'different project')]);
  const claude = async folder => (await list(folder, 20)).sessions.filter(s => s.provider === 'claude').map(s => s.id).sort();
  for (const folder of [project, inside, sibling]) assert.deepEqual(await claude(folder), [id, ids[0], ids[1]].sort());
});

test('folder names that differ only in case are one project on Windows and two on Linux', async () => {
  const lower = path.join(dir, 'case-app'), upper = path.join(dir, 'Case-App');
  const ids = [8, 9].map(n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
  session(lower, ids[0], [line('user', 'lower')]);
  session(upper, ids[1], [line('user', 'upper')]);
  const found = (await list(upper, 20)).sessions.filter(s => s.provider === 'claude').map(s => s.id).sort();
  assert.deepEqual(found, process.platform === 'linux' ? [ids[1]] : ids);
});

test('search needs every word in one message and stays in the project', async () => {
  const wordId = '88888888-8888-4888-8888-888888888888';
  session(project, wordId, [line('user', 'The Rename failed'), line('assistant', 'x'.repeat(500) + ' rename gives EPERM ' + 'y'.repeat(500))]);
  session(other, '99999999-9999-4999-8999-999999999999', [line('user', 'rename EPERM elsewhere')]);
  const { sessions } = await search('eperm rename', project, 10);
  assert.deepEqual(sessions.map(s => [s.id, s.count]), [[wordId, 1]]);
  assert.match(sessions[0].matches[0].text, /EPERM/);
  assert.ok(sessions[0].matches[0].text.length <= 240);
  assert.deepEqual((await main(['search', 'EPERM', 'rename', '--project', project])).sessions.map(s => s.id), [wordId]);
  await assert.rejects(main(['search', 'EPERM']), /--project/);
  await assert.rejects(search('  ', project, 10), /query/);
});

test('the MCP server offers the search and checks its arguments', () => {
  const call = (id, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_conversations', arguments: args } });
  const input = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' }, call(3, { project, query: 'eperm rename' }), call(4, { project })].map(r => JSON.stringify(r)).join('\n') + '\n';
  const server = fileURLToPath(new URL('../skills/shared-conversation-history/scripts/mcp.mjs', import.meta.url));
  const replies = Object.fromEntries(spawnSync(process.execPath, [server], { input, encoding: 'utf8', timeout: 20_000 }).stdout.trim().split('\n').map(l => JSON.parse(l)).map(r => [r.id, r.result]));
  assert.deepEqual(replies[2].tools.map(tool => tool.name), ['list_conversations', 'search_conversations', 'read_conversation']);
  assert.equal(JSON.parse(replies[3].content[0].text).sessions.length, 1);
  assert.equal(replies[4].isError, true);
});

test('the command also runs through a linked skill folder', () => {
  const link = path.join(dir, 'linked-skill');
  fs.symlinkSync(fileURLToPath(new URL('../skills/shared-conversation-history', import.meta.url)), link, process.platform === 'win32' ? 'junction' : 'dir');
  const out = spawnSync(process.execPath, [path.join(link, 'scripts', 'history.mjs'), 'list', '--project', project], { encoding: 'utf8', timeout: 20_000 });
  assert.ok(JSON.parse(out.stdout).sessions.some(s => s.id === id), out.stderr);
});

test('main rejects a limit outside 1..100', async () => {
  for (const limit of ['0', '101', 'x']) await assert.rejects(main(['list', '--limit', limit]), /1\.\.100/);
});
