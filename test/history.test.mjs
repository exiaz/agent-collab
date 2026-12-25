import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The module reads these folders at load time, so they are set before the import.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-collab-history-'));
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
process.env.CODEX_HOME = path.join(dir, 'codex');
process.env.HOME = process.env.USERPROFILE = dir; // The Antigravity store has no variable of its own.
const { textContent, messages, bounded, list, read, main } = await import('../skills/shared-conversation-history/scripts/history.mjs');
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

test('main rejects a limit outside 1..100', async () => {
  for (const limit of ['0', '101', 'x']) await assert.rejects(main(['list', '--limit', limit]), /1\.\.100/);
});
