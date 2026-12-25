// Cached plan usage for Claude, Codex, and Antigravity, and the quota note that hooks inject (AGENT_WORKFLOW "Quota routing").
import {existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {LOCAL_APP_DATA, canonical, replaceFile} from './paths.mjs';

const STATE_DIR = fileURLToPath(new URL('../state/', import.meta.url));
export const CACHE_FILE = path.join(STATE_DIR, 'usage.json');
const LOCK_DIR = path.join(STATE_DIR, 'usage-refresh.lock');
const REFRESH_AFTER_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 2 * 60 * 1000;
// Data older than these limits is unknown. Never guess a percentage.
const MAX_AGE_MS = {claude: 30 * 60 * 1000, codex: 60 * 60 * 1000, antigravity: 60 * 60 * 1000};
const SUCCESSION = ['claude', 'codex', 'antigravity'];
const NAMES = {claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity'};
const ACM_CLI = path.join(LOCAL_APP_DATA, 'Programs', 'AI Config Manager', 'bin', 'acm-cli.exe');

const pct = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;

export function readCache(file = CACHE_FILE) {
  try { const c = JSON.parse(readFileSync(file, 'utf8')); return c && typeof c === 'object' && c.providers ? c : {providers: {}}; }
  catch { return {providers: {}}; }
}

function writeCache(cache, file = CACHE_FILE) {
  mkdirSync(path.dirname(file), {recursive: true});
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(cache));
  replaceFile(tmp, file);
}

// Every read-modify-write of the cache runs under one short lock, so a refresh cannot overwrite a newer hook result.
function withCacheLock(file, run) {
  const lock = file + '.lock';
  mkdirSync(path.dirname(file), {recursive: true});
  for (let i = 0; i < 100; i++) {
    try { mkdirSync(lock); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const info = statSync(lock, {throwIfNoEntry: false});
      if (info && Date.now() - info.mtimeMs > 10000) { rmSync(lock, {recursive: true, force: true}); continue; }
      if (i === 99) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { const cache = readCache(file); if (run(cache) !== false) writeCache(cache, file); return true; }
  finally { rmSync(lock, {recursive: true, force: true}); }
}

function mergeProvider(id, entry, file = CACHE_FILE) {
  return withCacheLock(file, cache => {
    const prev = cache.providers[id];
    // Keep an equal or newer entry: the ACM Claude file carries the same checkedAt as the richer get_usage entry.
    if (prev?.checkedAt && prev.checkedAt >= entry.checkedAt) return false;
    cache.providers[id] = entry;
  });
}

// `acm-cli usage` output: {providers: [{id, checkedAt, windows: [{label, usedPercent, resetsAt}]}]}.
export function mergeAcmUsage(summary, file = CACHE_FILE) {
  for (const p of summary?.providers ?? []) {
    if (!SUCCESSION.includes(p?.id) || !p.checkedAt) continue;
    const windows = (p.windows ?? []).filter(w => pct(w?.usedPercent)).map(w => ({label: String(w.label), usedPercent: w.usedPercent, resetsAt: w.resetsAt ?? null}));
    if (windows.length) mergeProvider(p.id, {checkedAt: p.checkedAt, source: 'acm-cli', windows}, file);
  }
}

// Result of the Claude desktop tool mcp__ccd_session_mgmt__get_usage, in any of the shapes the hook receives.
export function parseClaudeToolUsage(response) {
  let value = response;
  if (Array.isArray(value)) value = value.find(x => typeof x?.text === 'string')?.text ?? null;
  if (value && typeof value === 'object' && !value.plan && Array.isArray(value.content)) value = value.content.find(x => typeof x?.text === 'string')?.text ?? null;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return null; } }
  const plan = value?.plan;
  if (plan?.status !== 'ok' || !Array.isArray(plan.windows)) return null;
  const windows = plan.windows.filter(w => pct(w?.percentUsed))
    .map(w => ({label: String(w.label), usedPercent: w.percentUsed, resetsAt: Date.parse(w.resetsAt) || null}));
  return windows.length ? windows : null;
}

export function recordClaudeUsage(response, {file = CACHE_FILE, now = Date.now(), acmFile = null} = {}) {
  const windows = parseClaudeToolUsage(response);
  if (!windows) return false;
  mergeProvider('claude', {checkedAt: now, source: 'get_usage', windows}, file);
  // Keep the AI Config Manager Claude usage file current too (the desktop app does not run the status line).
  const target = acmFile ?? (process.env.AGENT_COLLAB_ACM_CLAUDE_USAGE_FILE || path.join(LOCAL_APP_DATA, 'AI Config Manager', 'claude-usage.json'));
  if (existsSync(path.dirname(target))) {
    const find = re => windows.find(w => re.test(w.label));
    const rateLimits = {};
    for (const [key, re] of [['five_hour', /^5-hour/i], ['seven_day', /^weekly\s*·\s*all models/i]]) {
      const w = find(re);
      if (w) rateLimits[key] = {used_percentage: w.usedPercent, ...(w.resetsAt ? {resets_at: Math.floor(w.resetsAt / 1000)} : {})};
    }
    if (Object.keys(rateLimits).length) {
      try { const tmp = target + '.' + randomUUID() + '.tmp'; writeFileSync(tmp, JSON.stringify({checkedAt: now, rateLimits}) + '\n'); replaceFile(tmp, target); } catch {}
    }
  }
  return true;
}

// The highest live window of a provider, or null when the data is missing, stale, or expired.
export function providerLevel(id, cache, now = Date.now()) {
  const p = cache.providers?.[id];
  if (!p?.checkedAt || now - p.checkedAt > MAX_AGE_MS[id]) return null;
  // Antigravity Claude/GPT windows belong to the optional route; Gemini windows drive routing.
  const windows = (p.windows ?? []).filter(w => pct(w.usedPercent) && (!w.resetsAt || w.resetsAt > now) && !(id === 'antigravity' && /claude|gpt/i.test(w.label)));
  if (!windows.length) return null;
  return windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
}

const fmtReset = (ms, now) => {
  if (!ms) return '';
  const m = Math.max(0, Math.round((ms - now) / 60000));
  return m >= 1440 ? ` resets in ${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : ` resets in ${Math.floor(m / 60)}h ${m % 60}m`;
};

// The note for one agent, or '' when no action is needed.
export function quotaNote(agent, cache = readCache(), now = Date.now(), {startup = false} = {}) {
  const levels = Object.fromEntries(SUCCESSION.map(id => [id, providerLevel(id, cache, now)]));
  const show = id => levels[id] ? `${NAMES[id]} ${Math.round(levels[id].usedPercent)}% (${levels[id].label}${fmtReset(levels[id].resetsAt, now)})` : `${NAMES[id]} unknown`;
  const own = levels[agent]?.usedPercent ?? null;
  // Only a provider that is known and below 90% can take new work.
  const others = SUCCESSION.filter(id => id !== agent && levels[id] && levels[id].usedPercent < 90);
  const freest = others.length ? others.reduce((a, b) => (levels[b].usedPercent < levels[a].usedPercent ? b : a)) : null;
  const next = SUCCESSION.find(id => id !== agent && levels[id] && levels[id].usedPercent < 90) ?? null;
  const parts = [];
  if (own !== null && own >= 95) {
    parts.push(`QUOTA_STOP: ${show(agent)}. Start no new work. Write the handoff note (AGENT_WORKFLOW.md, "Handoff note"), run coord.mjs handoff for your dirty files${next ? ` with --to ${next}` : ''}, and stop. Tell the user to open ${next ? NAMES[next] : 'the agent with the most remaining quota (no provider below 90% is known)'} next. Do not commit without user approval.`);
  } else if (own !== null && own >= 90) {
    parts.push(`QUOTA_HIGH: ${show(agent)}. Start no new work on ${NAMES[agent]}; finish only the current step.${freest ? ` Send new delegated work to ${NAMES[freest]}.` : ''}`);
  } else if (own !== null && own >= 70) {
    parts.push(`QUOTA_WARN: ${show(agent)}. Send new delegated work to ${freest && levels[freest].usedPercent < own ? NAMES[freest] : 'the provider with the most remaining quota (no better provider is known)'}.`);
  }
  if (agent === 'claude' && !levels.claude && (startup || parts.length)) {
    parts.push('Claude usage is unknown or older than 30 minutes. If the tool mcp__ccd_session_mgmt__get_usage exists, call it once and apply the Quota rule; never guess a percentage.');
  }
  if (!parts.length) return '';
  return `[agent-collab:quota] ${SUCCESSION.map(show).join('; ')}. ${parts.join(' ')}`;
}

// Start a background refresh when the cache is old. The hook never waits for it.
export function maybeRefresh({file = CACHE_FILE, now = Date.now()} = {}) {
  try {
    const cache = readCache(file);
    const newest = Math.max(0, ...['codex', 'antigravity'].map(id => cache.providers?.[id]?.checkedAt ?? 0), cache.refreshedAt ?? 0);
    if (process.env.AGENT_COLLAB_NO_USAGE_REFRESH === '1' || now - newest < REFRESH_AFTER_MS || !existsSync(ACM_CLI)) return false;
    // Take the refresh lock before the spawn, so concurrent prompts start at most one refresh.
    mkdirSync(STATE_DIR, {recursive: true});
    try { mkdirSync(LOCK_DIR); }
    catch {
      const lock = statSync(LOCK_DIR, {throwIfNoEntry: false});
      if (lock && now - lock.mtimeMs < LOCK_STALE_MS) return false;
      rmSync(LOCK_DIR, {recursive: true, force: true});
      try { mkdirSync(LOCK_DIR); } catch { return false; }
    }
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'refresh', '--locked'], {detached: true, stdio: 'ignore', windowsHide: true});
    child.on('error', () => rmSync(LOCK_DIR, {recursive: true, force: true}));
    child.unref();
    return true;
  } catch { return false; }
}

if (process.argv[1] && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url)) && process.argv[2] === 'refresh') {
  try {
    mkdirSync(STATE_DIR, {recursive: true});
    // --locked: the hook already holds the refresh lock for this process.
    if (process.argv[3] !== '--locked') {
      try { mkdirSync(LOCK_DIR); }
      catch {
        const lock = statSync(LOCK_DIR, {throwIfNoEntry: false});
        if (lock && Date.now() - lock.mtimeMs < LOCK_STALE_MS) process.exit(0);
        rmSync(LOCK_DIR, {recursive: true, force: true}); mkdirSync(LOCK_DIR);
      }
    }
    try {
      const out = execFileSync(ACM_CLI, ['usage'], {encoding: 'utf8', windowsHide: true, timeout: 45000, stdio: ['ignore', 'pipe', 'ignore']});
      mergeAcmUsage(JSON.parse(out));
    } finally {
      // Record the attempt, so a failing provider does not cause a refresh on every prompt.
      withCacheLock(CACHE_FILE, cache => { cache.refreshedAt = Date.now(); });
      rmSync(LOCK_DIR, {recursive: true, force: true});
    }
  } catch { process.exitCode = 1; }
}
