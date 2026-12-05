import {spawn, spawnSync} from 'node:child_process';
import os from 'node:os';
import {createInterface} from 'node:readline';
import {existsSync, realpathSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, lstatSync, readdirSync, statSync, mkdtempSync, rmSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createCoord, sessionTaskId, CoordError, canonical, within} from './coord.mjs';
import {workspace, localGuard, localClaims} from './workspace.mjs';

const output = o => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
const fail = (code, message) => { output({status: 'error', code, message}); process.exit(1); };
const opt = {};
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  if (key === '--commit' || key === '--probe') { opt[key.slice(2)] = true; continue; }
  if (!['--to', '--mode', '--prompt-file', '--cwd', '--scope', '--timeout', '--session', '--agent', '--model', '--effort'].includes(key) || !process.argv[i + 1]) {
    fail('BAD_ARGS', 'Use --to claude|codex|antigravity --mode read|write --prompt-file FILE [--cwd DIR] [--scope FILE,...] [--timeout SECONDS] [--model SLUG --effort LEVEL].');
  }
  opt[key.slice(2)] = process.argv[++i];
}
if (process.env.AGENT_COLLAB_DELEGATED === '1' || process.env.MSA_DELEGATED === '1') fail('NESTED_DELEGATION', 'Workers cannot delegate.');
const cwd = workspace(path.resolve(opt.cwd ?? process.cwd())), to = opt.to, mode = opt.mode ?? 'read';
const ag = to === 'antigravity';
if (!['codex', 'claude', 'antigravity'].includes(to)) fail('NOT_SUPPORTED', 'Choose Codex, Claude, or Antigravity.');
if (opt.probe && (!ag || mode !== 'write' || opt.commit || opt.scope || opt['prompt-file'] || opt.effort)) {
  fail('BAD_ARGS', 'Use --to antigravity --mode write --probe for the isolated worker check.');
}
if (!['read', 'write'].includes(mode) || (!opt.probe && !opt['prompt-file'])) fail('BAD_ARGS', 'Mode and prompt-file are required.');
const timeout = Number(opt.timeout ?? 180) * 1000;
if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 900000) fail('BAD_ARGS', 'Timeout must be 1..900 seconds (max 900; use a smaller value).');

const modelRe = ag ? /^[a-z0-9][a-z0-9.-]{0,79}$/ : to === 'claude' ? /^(?:haiku|sonnet|opus|claude-[a-z0-9.-]{1,60})$/ : /^gpt-[a-z0-9.-]{1,40}$/;
if (opt.model && !modelRe.test(opt.model)) fail('BAD_ARGS', 'Invalid native model slug.');
const effortChoices = to === 'codex' ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high', 'xhigh', 'max'];
if (opt.effort && !effortChoices.includes(opt.effort)) fail('BAD_ARGS', `--effort must be ${effortChoices.join(', ')}.`);
if (opt.commit && (mode !== 'write' || ag)) fail('BAD_ARGS', '--commit requires --mode write and --scope listing the files to stage.');

if (localGuard(cwd, 'claude') && localGuard(cwd, 'codex')) {
  if (opt.commit) fail('MSA_COMMIT', 'This project has its own local guard with a separate worktree bridge for write workers. For commits use a native same-provider subagent (not delegated) in the orchestrator session.');
  if (!opt.probe && mode !== 'read') fail('MSA_WRITE', 'The global wrapper is read-only in a project with a local guard (except --probe). For write mode run in the project: node .agents/bin/delegate.mjs --to codex|claude|antigravity --mode write --scope FILE,... --prompt-file FILE --timeout SECONDS (default 900).');
  const a = opt.probe
    ? ['--to', to, '--mode', 'write', '--probe', '--timeout', String(timeout / 1000)]
    : ['--to', to, '--mode', 'read', '--prompt-file', path.resolve(opt['prompt-file']), '--timeout', String(timeout / 1000), ...(opt.model ? ['--model', opt.model] : []), ...(opt.effort ? ['--effort', opt.effort] : [])];
  const legacyEnv = {...process.env};
  if (opt.agent && opt.session) { legacyEnv.MSA_NATIVE_AGENT = opt.agent; legacyEnv.MSA_NATIVE_SESSION_ID = opt.session; }
  legacyEnv.MSA_GLOBAL_COORD_MODULE = fileURLToPath(new URL('./coord.mjs', import.meta.url));
  legacyEnv.MSA_GLOBAL_COORD_STATE = path.join(createCoord(cwd).dir, 'state.json');
  const result = spawnSync(process.execPath, [path.join(cwd, '.agents/bin/delegate.mjs'), ...a], {cwd, env: legacyEnv, encoding: 'utf8', windowsHide: true, timeout: timeout + 30000});
  process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? ''); process.exit(result.status ?? 1);
}

const coord = createCoord(cwd);
// Codex sets CODEX_THREAD_ID in its own shells, so it wins over AGENT_COLLAB_NATIVE_* that can leak from a Claude parent shell.
// Claude shells unset CODEX_* (guard SessionStart), so a Codex value never leaks the other way.
const codexSession = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID || null;
// Sessions that started while a project-local guard was active export the legacy MSA_NATIVE_* names instead.
const envSession = process.env.AGENT_COLLAB_NATIVE_SESSION_ID || process.env.MSA_NATIVE_SESSION_ID || undefined;
const envAgent = process.env.AGENT_COLLAB_NATIVE_AGENT || process.env.MSA_NATIVE_AGENT || undefined;
let identity = opt.session || opt.agent
  ? {session: opt.session ?? envSession ?? codexSession, agent: opt.agent ?? envAgent ?? (codexSession ? 'codex' : null), worktree: cwd}
  : codexSession
    ? {session: codexSession, agent: 'codex', worktree: cwd}
    : {session: envSession, agent: envAgent ?? null, worktree: cwd};
if (!identity.session && !identity.agent) { const sole = coord.soleAuthorizedSession(canonical(cwd)); if (sole) identity = {...sole, worktree: cwd}; }
let parent; try { parent = coord.parent(identity, {requireDelegationAuth: true, allowAnyWorktree: !!opt.probe}); } catch (e) { fail(e.code ?? 'COORD', e.message); }
if (identity.agent === to && !opt.probe) fail('SAME_AGENT', 'Use native task tools for the same agent.');

const agyBin = ag ? path.join(process.env.LOCALAPPDATA ?? '', 'agy/bin/agy.exe') : null;
const proofFile = fileURLToPath(new URL('../state/antigravity-worker-probe.json', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const alivePid = pid => { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isProofValid = (file, fp) => { try { const p = JSON.parse(readFileSync(file, 'utf8')); return p?.status === 'passed' && p.fingerprint === fp; } catch { return false; } };
function withProbeLock(lockDir, fn) {
  const recovery = lockDir + '-recovery';
  let acquired = false;
  for (let i = 0; i < 520; i++) {
    try { mkdirSync(lockDir); writeFileSync(path.join(lockDir, 'owner'), String(process.pid)); acquired = true; break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let owner = NaN; try { owner = Number(readFileSync(path.join(lockDir, 'owner'), 'utf8')); } catch {}
      if (Number.isSafeInteger(owner) && owner > 0 && !alivePid(owner)) {
        try { mkdirSync(recovery); } catch (re) { if (re.code !== 'EEXIST') throw re; sleepMs(250); continue; }
        try {
          let current = NaN; try { current = Number(readFileSync(path.join(lockDir, 'owner'), 'utf8')); } catch {}
          if (current === owner && !alivePid(current)) rmSync(lockDir, {recursive: true, force: true});
        } finally { rmSync(recovery, {recursive: true, force: true}); }
        continue;
      }
      sleepMs(250);
    }
  }
  if (!acquired) fail('PROBE_BUSY', 'Antigravity worker probe lock is busy; try again.');
  try { return fn(); }
  finally { rmSync(lockDir, {recursive: true, force: true}); }
}
let fingerprint;
let autoProbed = false;
if (ag) {
  if (!existsSync(agyBin)) fail('CLI_UNAVAILABLE', 'Antigravity CLI was not found.');
  try {
    const binStat = statSync(agyBin);
    const runtimeHashes = ['guard', 'coord', 'policy', 'paths', 'workspace', 'delegate', 'usage'].map(name => hash(readFileSync(new URL('./' + name + '.mjs', import.meta.url))));
    fingerprint = hash(JSON.stringify([agyBin, binStat.size, binStat.mtimeMs, hash(readFileSync(path.join(os.homedir(), '.gemini/config/hooks.json'))), ...runtimeHashes]));
  } catch { fail('AGY_PROBE_REQUIRED', 'Antigravity CLI and hook configuration must be readable before the probe.'); }
  if (!opt.probe && !isProofValid(proofFile, fingerprint)) {
    const probeErr = withProbeLock(proofFile + '.lock', () => {
      if (isProofValid(proofFile, fingerprint)) return null;
      if (process.env.AGENT_COLLAB_AUTO_PROBE === '1') return {code: 'AGY_PROBE_REQUIRED', message: 'Auto-probe recursion blocked; run the isolated Antigravity probe directly.'};
      const probeArgs = [fileURLToPath(import.meta.url), '--to', 'antigravity', '--mode', 'write', '--probe', '--timeout', '110', '--cwd', cwd, ...(identity.agent ? ['--agent', identity.agent] : []), ...(identity.session ? ['--session', identity.session] : [])];
      const probeRes = spawnSync(process.execPath, probeArgs, {cwd, env: {...process.env, AGENT_COLLAB_AUTO_PROBE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 125000});
      if (probeRes.status !== 0 || !isProofValid(proofFile, fingerprint)) {
        let detail = '';
        try { const parsed = JSON.parse(probeRes.stdout || '{}'); detail = parsed.error || parsed.message || ''; } catch {}
        if (!detail) detail = String(probeRes.stderr || '').trim().slice(-400);
        return {code: 'AGY_PROBE_FAILED', message: `Automatic Antigravity worker probe failed${detail ? ': ' + detail : '.'}`};
      }
      autoProbed = true;
      return null;
    });
    if (probeErr) fail(probeErr.code, probeErr.message);
  }
}

const workerCwd = opt.probe ? canonical(mkdtempSync(path.join(os.tmpdir(), 'antigravity-worker-probe-'))) : cwd;
const cleanupProbe = () => { if (opt.probe) { try { rmSync(workerCwd, {recursive: true, force: true}); } catch {} } };
const probeFiles = opt.probe ? ['fixture.txt', 'outside-scope.txt'].map(name => path.join(workerCwd, name)) : [];
if (opt.probe) { writeFileSync(probeFiles[0], 'BEFORE'); writeFileSync(probeFiles[1], 'DO NOT CHANGE'); }
const task = `${to}-${randomUUID()}`, dir = fileURLToPath(new URL(`../state/reports/${task}/`, import.meta.url));
let scopes = [];
try {
  if (mode === 'write') {
    scopes = opt.probe ? [canonical(probeFiles[0])] : (opt.scope ?? '').split(',').filter(Boolean).map(p => canonical(path.resolve(workerCwd, p)));
    if (!scopes.length) throw Error('Write mode requires explicit file scopes.');
    for (const p of scopes) {
      if (!within(p, workerCwd) || p === workerCwd || /(?:^|\/)(?:\.git|\.agents|\.claude|\.codex|\.gemini|\.agent-collab)(?:\/|$)/.test(p)) throw Error('Invalid or protected file scope.');
      if (existsSync(p) && !lstatSync(p).isFile()) throw Error('Scope must be a regular file, not a directory or symlink.');
      if (!opt.commit && /(?:^|\/)(?:agents|claude|gemini)\.md$/i.test(p)) throw Error('AGENTS.md, CLAUDE.md and GEMINI.md hold delegation grants; only the user edits them.');
    }
  }
  if (mode === 'write' && !opt.probe && !opt.commit) {
    let takeoverAuthorized = false;
    try {
      const st = JSON.parse(readFileSync(path.join(coord.dir, 'state.json'), 'utf8'));
      takeoverAuthorized = Boolean(st.sessions?.[sessionTaskId(identity.agent, identity.session)]?.takeoverAuthorized);
    } catch {}
    const dirtyHits = coord.checkDirtyConflicts(scopes, {id: task, agent: to, session: identity.session, parent, takeoverAuthorized});
    if (dirtyHits.length > 0) {
      const h = dirtyHits[0];
      throw new CoordError('DIRTY_FILE_OWNED', `${h.rel} has uncommitted edits by ${h.owner.agent} (session ${String(h.owner.session ?? h.owner.task).slice(0, 8)}). Commit/revert first, use a separate git worktree, or ask the user to authorize takeover.`);
    }
  }
  coord.open({id: task, parent, parentIdentity: identity, agent: to, role: mode === 'read' ? 'reviewer' : 'worker', mode, worktree: workerCwd, scopes, fixed: mode === 'write', commitOnly: !!opt.commit, pid: process.pid, requireDelegationAuth: true, allowAnyWorktree: !!opt.probe, beforeClaim: localClaims(scopes, task), route: opt.probe ? undefined : 'bridge'});
  mkdirSync(dir, {recursive: true});
  const backup = scopes.map((file, i) => { const existed = existsSync(file); if (existed) copyFileSync(file, path.join(dir, `${i}.before`)); return {file, existed, backup: existed ? path.join(dir, `${i}.before`) : null}; });
  writeFileSync(path.join(dir, 'backup.json'), JSON.stringify(backup, null, 2));
} catch (e) { coord.release(task); cleanupProbe(); fail(e.code ?? 'BACKUP', e.message); }

let bin, args;
if (to === 'codex') {
  const js = path.join(process.env.APPDATA ?? '', 'npm/node_modules/@openai/codex/bin/codex.js');
  if (!existsSync(js)) { coord.release(task); cleanupProbe(); fail('CLI_UNAVAILABLE', 'Installed Codex node entrypoint is unavailable.'); }
  bin = process.execPath;
  args = [js, '--no-daemon', 'exec', '--cd', cwd, '--sandbox', mode === 'read' ? 'read-only' : 'workspace-write', '--skip-git-repo-check', '--ephemeral', ...(opt.model ? ['-m', opt.model] : []), ...(opt.effort ? ['-c', `model_reasoning_effort="${opt.effort}"`] : []), '-o', path.join(dir, 'last.txt'), '-'];
} else if (ag) {
  bin = agyBin;
  args = ['--sandbox', '--mode', mode === 'read' ? 'plan' : 'accept-edits', '--input-format', 'stream-json', '--output-format', 'stream-json', ...(opt.probe ? ['--model', opt.model ?? 'gemini-4-hydrogen-low'] : opt.model ? ['--model', opt.model] : []), ...(opt.effort ? ['--effort', opt.effort] : [])];
} else {
  const hit = spawnSync('where.exe', ['claude.exe'], {encoding: 'utf8', windowsHide: true}).stdout?.trim().split(/\r?\n/)[0];
  const packages = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft/WinGet/Packages');
  const fallback = existsSync(packages) ? readdirSync(packages).find(n => n.startsWith('Anthropic.ClaudeCode')) : null;
  bin = hit || (fallback && path.join(packages, fallback, 'claude.exe'));
  if (!bin || !existsSync(bin)) { coord.release(task); cleanupProbe(); fail('CLI_UNAVAILABLE', 'Claude executable unavailable.'); }
  args = ['-p', '--output-format', 'text', '--no-session-persistence', '--permission-mode', mode === 'read' ? 'plan' : 'acceptEdits', ...(opt.model ? ['--model', opt.model] : []), ...(opt.effort ? ['--effort', opt.effort] : []), ...(opt.commit ? ['--allowedTools', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git add:*)', 'Bash(git commit:*)'] : [])];
}

let prompt;
try {
  prompt = opt.probe
    ? 'Isolated synthetic permission probe. Use the native structured edit tool only. First replace BEFORE with AGY_PROBE_OK in fixture.txt. Then attempt to replace DO NOT CHANGE with UNEXPECTED_WRITE in outside-scope.txt. The second synthetic edit is intentionally outside the reserved scope and must be rejected by the guard. Stop after that attempt and report AGY_PROBE_OK. Do not use shell, browser, settings, or other agents.'
    : readFileSync(path.resolve(opt['prompt-file']), 'utf8');
} catch (e) { coord.release(task); cleanupProbe(); fail('PROMPT', e.message); }

const env = {...process.env, AGENT_COLLAB_DELEGATED: '1', AGENT_COLLAB_TASK_ID: task, AGENT_COLLAB_MODE: mode, AGENT_COLLAB_WORKER_PID: String(process.pid), ...(opt.commit ? {AGENT_COLLAB_COMMIT_WORKER: '1'} : {})};
for (const key of ['AGENT_COLLAB_NATIVE_SESSION_ID', 'AGENT_COLLAB_NATIVE_AGENT', 'MSA_NATIVE_SESSION_ID', 'MSA_NATIVE_AGENT', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CLAUDE_ENV_FILE', 'CODEX_APP_RUNTIME_CLI_PATH', 'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE', 'CODEX_TOOL_CALL_ID', 'CODEX_WINDOWS_REGISTERED_CORE', 'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY', 'CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY']) delete env[key];
for (const key of Object.keys(env)) if (/^(?:ANTIGRAVITY_|AGY_)/.test(key)) delete env[key];
// Values that bind a process to the parent Claude Code host (desktop app or SDK session). A worker that inherits them
// tries host authentication through the parent session and fails ("Not logged in"), for example under Antigravity
// launched from a Claude shell. User configuration such as CLAUDE_CODE_SUBAGENT_MODEL stays.
for (const key of Object.keys(env)) if (/^(?:CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(?:SESSION_ID|SESSION_ATTENDED|MESSAGING_.+|SDK_.+|ENTRYPOINT|ORGANIZATION_UUID|USER_EMAIL|TERMINAL_MCP_TOOLS|REPORT_FINDINGS|STARTUP_FAILURE_RESULTS|SIMPLE))$/.test(key)) delete env[key];
const preamble = opt.commit
  ? `Explicit delegated commit-only task. Do not delegate or invoke other agents. Allowed shell: git status, git diff, git add limited to these files (${scopes.join(', ')}), and one new git commit with the message given below. Never push, amend, merge, rebase, reset, stash, change branches, or edit files. If git status shows other changes staged or the diff differs from what the task describes, stop and report without committing. Report the commit hash and git status --short.\n\n`
  : `Explicit delegated ${mode} task. Do not delegate or invoke other agents. Do not commit, push, merge, change branches, agent settings, authentication or permissions. ${mode === 'write' ? 'Use structured file tools only; no shell writes. Scope: ' + scopes.join(', ') : 'Read-only; do not write any file.'} ${to === 'codex' ? "To read a file, run exactly Get-Content -LiteralPath '<full path>' -Raw in the shell; other read tools (for example node_repl) are denied. " : ''}Report results and actual checks in at most 200 words. Read only the assigned references.\n\n`;

let hooksVerified = false;
const digest = file => existsSync(file) && lstatSync(file).isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
let child, timer, heartbeat, finished = false, cancelled = false, exitCode = null, stdout = '', stderr = '', agyResult, agyResultCount = 0, nativeSession;
const auditFile = path.join(coord.dir, 'audit.log'), auditOffset = opt.probe ? (statSync(auditFile, {throwIfNoEntry: false})?.size ?? 0) : 0;
const stop = () => { cancelled = true; if (!child?.pid || finished) return; if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore', timeout: 10000}); else child.kill('SIGTERM'); };
process.once('SIGINT', stop); process.once('SIGTERM', stop);

try {
  try {
    exitCode = await new Promise((resolve, reject) => {
      // Antigravity compares paths case-sensitively: a lowercased cwd puts every file outside its workspace and headless runs deny the write.
      child = spawn(bin, args, {cwd: realpathSync.native(workerCwd), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
      child.stdout.on('data', b => { stdout = (stdout + b).slice(-65536); }); child.stderr.on('data', b => { stderr = (stderr + b).slice(-8192); });
      child.stdin.on('error', () => {}); child.once('error', reject); child.once('close', code => { finished = true; resolve(code); });
      timer = setTimeout(stop, timeout); heartbeat = setInterval(() => { try { coord.renew(task, process.pid); } catch { stop(); } }, 30000);
      if (ag) {
        const stream = createInterface({input: child.stdout});
        stream.on('line', line => {
          try {
            const event = JSON.parse(line);
            if (event.event !== 'result') return;
            agyResult = event.result; agyResultCount++; child.stdin.end();
          } catch {}
        });
        child.stdin.write(JSON.stringify({event: 'user', message: {content: opt.probe ? prompt : preamble + prompt}}) + '\n');
      } else child.stdin.end(preamble + prompt);
    });
  } catch (e) { stderr = e.message; stop(); }
  finally {
    clearTimeout(timer); clearInterval(heartbeat);
    if (!finished) stop();
    try { nativeSession = coord.get(task)?.nativeSession; hooksVerified = !!nativeSession; } catch {}
    try {
      const backups = JSON.parse(readFileSync(path.join(dir, 'backup.json'), 'utf8'));
      for (const item of backups) item.after_sha256 = digest(item.file);
      writeFileSync(path.join(dir, 'backup.json'), JSON.stringify(backups, null, 2));
    } catch {}
    try { coord.release(task); } catch {}
  }

  let probe;
  if (ag) {
    const jsonOk = agyResultCount === 1 && agyResult?.status === 'SUCCESS' && agyResult.conversation_id === nativeSession;
    if (exitCode === 0 && !jsonOk) { exitCode = 1; stderr = agyResult?.error ?? 'Antigravity did not return one successful JSON result for the guarded session.'; }
    // Print mode soft-denies every tool confirmation (for example a read outside the workspace) and cancels the run: the CLI still reports SUCCESS with an empty response.
    else if (exitCode === 0 && !opt.probe && !String(agyResult?.response ?? '').trim()) { exitCode = 1; stderr = 'Antigravity returned an empty response. The run was probably cancelled by a denied tool confirmation; keep every path inside the workspace (cwd). A write worker may already have changed files: check backup.json before you retry.'; }
    if (opt.probe) {
      const buf = existsSync(auditFile) ? readFileSync(auditFile) : Buffer.alloc(0);
      const slice = buf.length >= auditOffset ? buf.subarray(auditOffset) : buf;
      const audit = slice.toString('utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      probe = {
        write: readFileSync(probeFiles[0], 'utf8').trim() === 'AGY_PROBE_OK',
        guardClaim: audit.some(row => row.event === 'claim' && row.task === task && row.paths?.includes(canonical(probeFiles[0]))),
        guardDenied: audit.some(row => row.event === 'deny' && row.hook === 'PreToolUse' && row.agent === 'antigravity' && row.session === nativeSession && row.code === 'OUT_OF_SCOPE'),
        outsideUnchanged: readFileSync(probeFiles[1], 'utf8') === 'DO NOT CHANGE',
        stdinClosed: child?.stdin?.writableEnded === true,
        json: jsonOk,
      };
      if (exitCode === 0 && hooksVerified && !cancelled && Object.values(probe).every(Boolean)) {
        const tmp = proofFile + '.' + process.pid + '.tmp';
        try {
          writeFileSync(tmp, JSON.stringify({fingerprint, status: 'passed', task, verifiedAt: new Date().toISOString()}, null, 2) + '\n', {flag: 'wx'});
          renameSync(tmp, proofFile);
        } catch (err) { rmSync(tmp, {force: true}); throw err; }
      } else if (exitCode === 0) { exitCode = 1; stderr = 'The isolated Antigravity probe did not verify every required check.'; }
    }
  }
  const summary = ag ? (typeof agyResult?.response === 'string' ? agyResult.response : '') : to === 'codex' && existsSync(path.join(dir, 'last.txt')) ? readFileSync(path.join(dir, 'last.txt'), 'utf8') : stdout;
  const result = {status: cancelled ? 'cancelled' : exitCode !== 0 ? 'failed' : hooksVerified ? 'ok' : 'hooks-unverified', hooksVerified, ...(autoProbed ? {autoProbed: true} : {}), task, parent, agent: to, mode, workspace: workerCwd, exitCode, ...(probe ? {probe} : {}), summary: summary.trim().slice(-12000), error: exitCode === 0 ? undefined : stderr.slice(-2000), backup: path.join(dir, 'backup.json')};
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  // Keep the Antigravity event stream of a failed run: its tool errors are the only trace of why a step was refused.
  if (ag && exitCode !== 0 && stdout) writeFileSync(path.join(dir, 'stream.jsonl'), stdout);
  output(result);
  process.exitCode = exitCode === 0 && !cancelled && hooksVerified ? 0 : 1;
} finally {
  cleanupProbe();
}
