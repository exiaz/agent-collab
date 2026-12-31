// Shell command classification and delegation policy. Used by global guard and tests.
import {existsSync, readFileSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {canonical, within} from './paths.mjs';
const MAX_DEPTH = 3;

export function splitShell(src) {
  const segments = []; let argv = [], word = '', has = false, redirect = false, dynamic = false, literal = false;
  const pushWord = () => { if (has) argv.push(word); word = ''; has = false; };
  const pushSeg = () => { pushWord(); if (argv.length || redirect) segments.push({ argv, redirect, dynamic, literal }); argv = []; redirect = false; dynamic = false; literal = false; };
  const heredocs = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    // PowerShell $name='text' stores text; it starts no program, also when the text ends in an agent name.
    if ((c === "'" || c === '"') && !argv.length && /^\$[\w:]+=$/.test(word)) literal = true;
    if (c === "'") { has = true; const j = src.indexOf("'", i + 1); const end = j < 0 ? src.length : j; word += src.slice(i + 1, end); i = end; continue; }
    if (c === '"') {
      has = true; i++;
      for (; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === '\\' && '"\\$`'.includes(src[i + 1] ?? '')) { word += src[++i]; continue; }
        if (src[i] === '`' || (src[i] === '$' && src[i + 1] === '(')) dynamic = true;
        word += src[i];
      }
      continue;
    }
    if (c === '`' || (c === '$' && src[i + 1] === '(')) { dynamic = true; word += c; has = true; continue; }
    if (c === '\n') {
      pushSeg();
      for (const delim of heredocs.splice(0)) {
        let pos = i + 1;
        for (;;) {
          const nl = src.indexOf('\n', pos); const line = src.slice(pos, nl < 0 ? src.length : nl).replace(/\r$/, '');
          pos = nl < 0 ? src.length : nl + 1;
          if (line.trim() === delim || nl < 0) break;
        }
        i = pos - 1;
      }
      continue;
    }
    if (c === ';' || c === '|' || c === '&') { if (src[i + 1] === c) i++; if (c === '&' && src[i + 1] === '>') { redirect = true; continue; } pushSeg(); continue; }
    if (c === '<') {
      if (src[i + 1] === '<' && src[i + 2] !== '<') {
        let j = i + 2; if (src[j] === '-') j++;
        while (src[j] === ' ') j++;
        let d = ''; const q = src[j] === "'" || src[j] === '"' ? src[j++] : '';
        while (j < src.length && !/[\s;|&]/.test(src[j]) && src[j] !== q) d += src[j++];
        if (q) j++;
        heredocs.push(d); i = j - 1; continue;
      }
      continue;
    }
    if (c === '>') {
      let j = i + 1; if (src[j] === '>') j++;
      if (src[j] === '&') { i = j; while (/\d/.test(src[i + 1] ?? '')) i++; has = false; word = ''; continue; }
      while (src[j] === ' ') j++;
      let target = ''; while (j < src.length && !/[\s;|&]/.test(src[j])) target += src[j++];
      if (!/^(\/dev\/null|nul|\$null)$/i.test(target)) redirect = true;
      if (/^\d+$/.test(word)) { word = ''; has = false; }
      i = j - 1; continue;
    }
    if (/\s/.test(c)) { pushWord(); continue; }
    word += c; has = true;
  }
  pushSeg();
  return segments;
}

const READ_CMDS = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'pwd', 'echo', 'printf', 'which', 'where', 'where.exe', 'whoami', 'date', 'sort', 'uniq', 'diff', 'cut', 'tr', 'stat', 'file', 'du', 'df', 'printenv', 'test', '[', 'true', 'false', 'sleep', 'basename', 'dirname', 'realpath', 'readlink', 'tree', 'hostname', 'cd', 'pushd', 'popd', 'set-location', 'get-content', 'get-childitem', 'select-string', 'get-location', 'test-path', 'get-item', 'get-process', 'measure-object', 'write-output', 'write-host', 'get-command', 'get-date', 'get-filehash', 'resolve-path', 'format-list', 'format-table', 'select-object', 'where-object', 'sort-object', 'foreach-object', 'convertfrom-json', 'convertto-json', 'gc', 'gci', 'ls.exe']);
const AGENT_CLIS = new Set(['codex', 'codex.cmd', 'codex.exe', 'claude', 'claude.exe', 'agy', 'agy.cmd', 'agy.exe', 'antigravity', 'antigravity.cmd', 'antigravity.exe', 'gemini', 'gemini.cmd', 'gemini.exe']);
const GIT_DENY = new Set(['commit', 'merge', 'push', 'reset', 'rebase', 'clean', 'stash', 'switch', 'checkout', 'restore', 'revert', 'cherry-pick', 'pull', 'am', 'update-ref', 'gc', 'prune', 'rm', 'mv']);
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'describe', 'cat-file', 'check-ignore', 'shortlog', 'merge-base', 'for-each-ref', 'rev-list', 'diff-tree', 'diff-files', 'diff-index', 'name-rev', 'show-ref', 'version', 'help', 'whatchanged', 'count-objects', 'ls-remote', 'check-attr', 'var']);
const base = s => s.replace(/^.*[\\/]/, '').toLowerCase();
const AGENT_NAMES = new Set(['codex', 'claude', 'agy', 'antigravity', 'gemini', 'opencode', 'cursor-agent', 'aider', 'goose']);
const ORCA_CLIS = new Set(['orca', 'orca-cli']);
const ORCA_LOCAL = new Set(['status', 'list', 'ls', 'show', 'read', 'logs', 'wait', 'inspect', 'help']);
const COMPANION_LOCAL = new Set(['status', 'result', 'cancel', 'setup', 'task-resume-candidate', 'help', '--help']);
const AGENT_PACKAGES = new Map([['@openai/codex', 'codex'], ['@anthropic-ai/claude-code', 'claude'], ['@google/gemini-cli', 'gemini'], ['opencode-ai', 'opencode']]);
const worst = (a, b) => (RANK[b] > RANK[a] ? b : a);

// Return the argv that a launcher starts (npx, dlx, Start-Process, wsl), [] when it is unknown, or null when cmd is not a launcher.
function launcherTarget(cmd, args) {
  const name = cmd.replace(/\.(?:cmd|exe|ps1)$/, '');
  let rest = null;
  if (['npx', 'pnpx', 'bunx'].includes(name)) rest = args;
  else if (['npm', 'pnpm', 'yarn', 'bun'].includes(name) && ['exec', 'x', 'dlx'].includes(args[0])) rest = args.slice(1);
  if (rest) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--') return pkgArgv(rest.slice(i + 1));
      if (/^(?:-p|--package|-c|--call)$/.test(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      return pkgArgv(rest.slice(i));
    }
    return [];
  }
  if (['start-process', 'saps', 'start'].includes(name)) {
    const f = args.findIndex(a => /^-(?:filepath|file|fi)$/i.test(a));
    const target = f >= 0 ? args[f + 1] : args.find(a => a && !a.startsWith('-') && !a.startsWith('/'));
    return target ? [target, ...args.filter((a, i) => i > args.indexOf(target))] : [];
  }
  if (name === 'wsl') {
    for (let i = 0; i < args.length; i++) {
      if (['-d', '--distribution', '-u', '--user', '--cd'].includes(args[i])) { i++; continue; }
      if (['-e', '--exec', '--'].includes(args[i])) return args.slice(i + 1);
      if (args[i].startsWith('-')) continue;
      return args.slice(i);
    }
    return [];
  }
  return null;
}
const pkgArgv = argv => {
  if (!argv.length) return [];
  const pkg = argv[0].replace(/(?!^)@[^/]*$/, '').toLowerCase();
  return [AGENT_PACKAGES.get(pkg) ?? pkg.replace(/^@[^/]+\//, ''), ...argv.slice(1)];
};

function classifyGit(args, ctx) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    i += (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') ? 2 : 1;
  }
  const sub = (args[i] ?? '').toLowerCase(), rest = args.slice(i + 1);
  if (!sub) return 'read';
  if (sub === 'commit' && ctx.allowCommit && !rest.some(a => /^--am/.test(a))) return 'write';
  if (sub === 'push' && ctx.allowPush && rest.every(a => a.startsWith('-')
    ? /^(?:-u|-v|-q|--set-upstream|--verbose|--quiet|--dry-run|--porcelain|--atomic|--tags|--follow-tags|--)$/.test(a)
    : !/^[+:]/.test(a))) return 'write';
  if (GIT_DENY.has(sub)) return 'deny';
  if (GIT_READ.has(sub)) return 'read';
  if (sub === 'branch') return rest.some(a => /^(-[dDmMcC]|--(delete|move|copy|set-upstream-to|unset-upstream|edit-description))/.test(a)) ? 'deny' : rest.some(a => !a.startsWith('-') && !a.startsWith('--list')) && !rest.some(a => /^(-l|--list|-a|-r|-v|-vv|--show-current|--contains|--merged|--no-merged)/.test(a)) ? 'deny' : 'read';
  // Orchestrator and planner only: exactly `git worktree remove <path>` (no --force); the guard then checks the target.
  if (sub === 'worktree') return (rest[0] ?? 'list') === 'list' ? 'read' : (rest[0] === 'remove' && rest.length === 2 && !rest[1].startsWith('-') && ctx.allowWorktreeRemove) ? 'write' : 'deny';
  if (sub === 'tag') return rest.some(a => /^(-d|--delete|-f|--force)/.test(a)) ? 'deny' : rest.every(a => a.startsWith('-')) ? 'read' : 'write';
  if (sub === 'remote') return rest.length === 0 || ['-v', 'show', 'get-url'].includes(rest[0]) ? 'read' : 'deny';
  if (sub === 'config') return rest.some(a => /^(--get|--get-all|--list|-l|--get-regexp)/.test(a)) ? 'read' : 'write';
  if (sub === 'stash' || sub === 'submodule') return 'deny';
  return 'write';
}

function classifyArgv(argv, ctx, depth) {
  while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) argv = argv.slice(1);
  if (!argv.length) return 'read';
  const cmd = base(argv[0]), args = argv.slice(1);
  if (['bash', 'sh', 'zsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe'].includes(cmd)) {
    const k = args.findIndex(a => /^(-c|-command|-lc|\/c|\/k)$/i.test(a));
    if (k >= 0 && args[k + 1] !== undefined && depth < MAX_DEPTH) return classifyShell(args.slice(k + 1).join(' '), ctx, depth + 1);
    return 'write';
  }
  if (['env', 'command', 'time', 'nohup', 'timeout', 'timeout.exe', 'nice', 'stdbuf', 'xargs', 'caffeinate'].includes(cmd)) {
    const rest = [];
    // timeout takes a duration before the command; nice/stdbuf/xargs options may take a value.
    let skipPositional = cmd === 'timeout' || cmd === 'timeout.exe';
    for (let i = 0; i < args.length; i++) {
      if (cmd === 'env' && (args[i] === '-u' || args[i] === '--unset')) { i++; continue; }
      if (['nice', 'stdbuf', 'xargs', 'timeout', 'timeout.exe'].includes(cmd) && /^-(?:n|s|k|I|L|P|d|E|i|o|e)$/.test(args[i])) { i++; continue; }
      if (args[i].startsWith('-')) continue;
      if (skipPositional) { skipPositional = false; continue; }
      rest.push(...args.slice(i));
      break;
    }
    // xargs with no command runs echo; any other wrapped command is classified as itself, at least write for xargs.
    const inner = rest.length ? classifyArgv(rest, ctx, depth + 1) : 'read';
    return cmd === 'xargs' ? worst('write', inner) : inner;
  }
  if (cmd === 'git' || cmd === 'git.exe') return classifyGit(args, ctx);
  if (cmd === 'node' || cmd === 'node.exe') {
    const k = args.findIndex(a => !a.startsWith('-'));
    const script = k >= 0 ? args[k] : undefined;
    if (script && ctx.isSelfScript?.(script)) return 'self';
    if (script && /(?:^|[\\/])(?:codex|claude)\.js$/i.test(script)) return 'delegate';
    // The Codex plugin companion starts Codex jobs; only its bookkeeping subcommands are not delegation.
    if (script && /(?:^|[\\/])codex-companion\.mjs$/i.test(script)) return COMPANION_LOCAL.has(String(args[k + 1] ?? '').toLowerCase()) ? 'write' : 'delegate';
    if ((args.length === 1 && (args[0] === '-v' || args[0] === '--version')) ||
        (args.length === 2 && (args[0] === '--check' || args[0] === '-c') && !args[1].startsWith('-'))) return 'read';
    return 'write';
  }
  const launched = launcherTarget(cmd, args);
  if (launched) return worst('write', launched.length ? classifyArgv(launched, ctx, depth + 1) : 'write');
  const agentName = cmd.replace(/\.(?:cmd|exe|ps1|bat)$/, '');
  if (ORCA_CLIS.has(agentName)) return args.length && ORCA_LOCAL.has(String(args[0]).toLowerCase()) ? 'write' : args.every(a => /^(-v|--version|--help|-h)$/.test(a)) ? 'read' : 'delegate';
  // Version, help, model lists and `codex doctor` start no agent; everything else (including a bare CLI) does.
  if (AGENT_CLIS.has(cmd) || AGENT_NAMES.has(agentName)) return args.length && (args.every(a => /^(-v|--version|--help|-h|help|--status|models|doctor)$/.test(a)) || (args.includes('--help') && args.every(a => /^[a-z][a-z-]*$|^--help$/.test(a)))) ? 'read' : 'delegate';
  if (cmd === 'find') return args.some(a => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(a)) ? 'write' : 'read';
  // sed e/w flags and commands run programs or write files.
  if (cmd === 'sed') return args.some(a => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place') || /\/[gIpmM0-9]*[ew][gIpmM0-9]*$/.test(a) || /(?:^|;)\s*[0-9,$]*\s*[ewW]\b/.test(a)) ? 'write' : 'read';
  if (cmd === 'rg') return args.some(a => /^--pre(?:=|$)/.test(a)) ? 'write' : 'read';
  // PowerShell script blocks run arbitrary commands inside read cmdlets.
  if (READ_CMDS.has(cmd) && args.some(a => a.includes('{') || a.includes('}'))) return 'write';
  if (cmd === 'sort') return args.some(a => /^(-o|--output)/.test(a)) ? 'write' : 'read';
  if (cmd === 'npm' || cmd === 'npm.cmd') return ['ls', 'list', '--version', '-v', 'view', 'outdated', 'help'].includes(args[0]) ? 'read' : 'write';
  if (READ_CMDS.has(cmd)) return 'read';
  return 'write';
}

const RANK = { read: 0, write: 1, self: 2, delegate: 2, deny: 3 };
export function classifyShell(command, ctx = {}, depth = 0) {
  let worst = 'read';
  for (const seg of splitShell(String(command ?? ''))) {
    // A quoted heading such as "--- agy/claude" is PowerShell output, not a command.
    let v = (seg.literal && !seg.dynamic) || /^[-=#*]+\s/.test(seg.argv[0] ?? '') ? 'write' : seg.argv.length ? classifyArgv(seg.argv, ctx, depth) : 'read';
    if ((seg.redirect || seg.dynamic) && v === 'read') v = 'write';
    if (RANK[v] > RANK[worst]) worst = v;
  }
  return worst;
}

// The new folder of a plain `git worktree add`, or null when the command is a different one or has an option that is not
// listed here (for example --force or -B). Such a command changes only Git metadata and the new folder.
const WORKTREE_ADD_FLAGS = new Set(['-q', '--quiet', '-d', '--detach', '--checkout', '--no-checkout', '--track', '--no-track', '--guess-remote', '--no-guess-remote', '--lock']);
export function worktreeAddTarget(argv) {
  if (!/^git(?:\.exe)?$/i.test(argv[0] ?? '') || argv[1] !== 'worktree' || argv[2] !== 'add') return null;
  let target = null;
  for (let i = 3; i < argv.length; i++) {
    if (argv[i] === '-b' || argv[i] === '--reason') { i++; continue; }
    if (WORKTREE_ADD_FLAGS.has(argv[i])) continue;
    if (argv[i].startsWith('-')) return null;
    target ??= argv[i];
  }
  return target;
}

// The argv of every command, also of the commands in the string of a shell wrapper (bash -c "git clean").
const SHELL_WRAPPER = /^(?:.*[\\/])?(?:(?:ba|z|da|k)?sh|cmd|powershell|pwsh|eval)(?:\.exe)?$/i;
export function nestedArgv(command, depth = 0) {
  return splitShell(command).flatMap(({argv: words}) => {
    const argv = words[0] === '&' ? words.slice(1) : words;
    const inner = depth < 3 && argv.some(a => SHELL_WRAPPER.test(a)) ? argv.filter(a => /\s/.test(a)) : [];
    return [argv, ...inner.flatMap(text => nestedArgv(text, depth + 1))];
  });
}
export function hasGitClean(command) {
  return nestedArgv(command).some(argv => { const at = argv.findIndex(a => /(?:^|[\\/(`])git(?:\.exe)?$/i.test(a)); return at >= 0 && argv.includes('clean', at + 1); });
}

// Validate shell commands for --commit workers: only git status/diff/rev-parse, scoped git add, and one new git commit.
export function isCommitWorkerShell(command, allowedScopes, cwd) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n]/.test(command)) return false;
  const segments = splitShell(command);
  if (!segments.length) return false;
  const baseCwd = canonical(cwd);
  const allowedSet = new Set((allowedScopes ?? []).map(s => canonical(path.resolve(cwd, s))));
  for (const seg of segments) {
    if (seg.redirect || seg.dynamic || !seg.argv.length) return false;
    const cmd = base(seg.argv[0]);
    if (cmd !== 'git' && cmd !== 'git.exe') return false;
    let i = 1, segCwd = cwd;
    while (i < seg.argv.length && seg.argv[i].startsWith('-')) {
      if (seg.argv[i] === '-C' && seg.argv[i + 1]) {
        const nextCwd = path.resolve(segCwd, seg.argv[i + 1]);
        if (!within(canonical(nextCwd), baseCwd)) return false;
        segCwd = nextCwd;
        i += 2;
      } else {
        return false;
      }
    }
    const sub = (seg.argv[i] ?? '').toLowerCase(), rest = seg.argv.slice(i + 1);
    if (sub === 'status' || sub === 'diff' || sub === 'rev-parse') continue;
    if (sub === 'add') {
      if (!allowedSet.size) return false;
      const paths = [];
      let afterDash = false;
      for (const a of rest) {
        if (!afterDash && a === '--') { afterDash = true; continue; }
        if (!afterDash && a.startsWith('-')) {
          if (a === '-v' || a === '--verbose') continue;
          return false;
        }
        if (a === '.' || a === '*') return false;
        paths.push(a);
      }
      if (!paths.length) return false;
      for (const p of paths) {
        if (!allowedSet.has(canonical(path.resolve(segCwd, p)))) return false;
      }
      continue;
    }
    if (sub === 'commit') {
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === '-m' || a === '--message' || a === '-F' || a === '--file') {
          if (j + 1 >= rest.length) return false;
          j++;
          continue;
        }
        if (/^--(?:message|file)=/.test(a)) continue;
        if (a === '-q' || a === '--quiet' || a === '-s' || a === '--signoff') continue;
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

// Replaced by "x", not removed: "web worker memakai opus" must not become the order "memakai opus".
const TECH_COMPOUND_RE = /\b(?:event\s+delegat\w*|(?:web|service|shared|cloudflare|background)\s+workers?|worker\s+(?:thread|threads|pool|queue|process|node|script|file|class|service)|delegat(?:e|ion)\s+(?:pattern|method|protocol|safeguard|rule|rules|guard|hook|policy|check))\b/gi;
const NEGATED_DELEGATION_RE = /\b(?:jangan(?:\s+dulu)?|tidak\s+usah|tidak\s+perlu|tidak\s+mau|gak\s+usah|gak\s+mau|ga\s+usah|ga\s+mau|nggak\s+usah|nggak\s+mau|ngga\s+usah|tanpa|matikan|nonaktifkan|batal|cancel|do\s+not(?:\s+use)?|don't(?:\s+use)?|never|without|no(?:\s+need\s+to)?|stop|disable|avoid|skip|(?:tidak|tak|gak|ga|nggak|ngga|enggak|bukan|belum|not)\s+(?:gunakan|pakai|pake|jalankan|use|using))\s+(?:[a-z0-9_-]+\s+){0,3}(?:delegasi\w*|delegat\w*|worker|sub-?agent|agen|agent|swarm|teamwork|codex|claude|antigravity|agy|haiku|sonnet|opus|terra|sol|astra|neon|hydrogen)\b/gi;
// Words with the same meaning become one verb, so the grant and negation rules below do not each need every synonym.
const USE_SYNONYM_RE = /\b(?:gunakanlah|gunain|pakailah|pakek|manfaatkan|manfaatin|kerahkan|kerahin|terjunkan|libatkan|libatin|utili[sz]e|leverage|employ|engage|enlist)\b/gi;
// "deploy" also means a release: only a subagent or swarm makes it a use verb ("deploy worker ke production" stays a release).
const DEPLOY_AGENT_RE = /\bdeploy\s+(?=(?:[a-z0-9_-]+\s+){0,2}(?:sub-?agents?|swarm)\b)/gi;
// "agent paralel" means subagents, but only directly after a verb that uses them ("buat fitur agent paralel" is about the product),
// and not in a report ("deploy agent paralel masih gagal") or a release ("deploy agent paralel ke production").
const PARALLEL_AGENT_RE = new RegExp('\\b(?=paral|agen)(?<=\\b(?:deploy|gunakan|pakai|pake|use|using|jalankan|aktifkan|panggil|spawn|launch|run|dengan|lewat|via|with)\\s+(?:(?:\\d{1,3}|beberapa|banyak|multiple|several|some)\\s+)?)'
  + '(?:paral+el\\s+(?:agents?|agen)|(?:agents?|agen)\\s+(?:(?:secara|in)\\s+)?paral+el)\\b'
  + '(?!\\s+(?:(?:masih|selalu|tetap|juga|still|always|is|are)\\s+){0,2}(?:gagal|error|diblokir|ditolak|fail(?:s|ed)?|blocked|denied)\\b|\\s+(?:ke|to|di|on)\\s+(?:prod\\w*|staging|server|cloud)\\b)', 'gi');
// "saya tidak bisa pakai subagent" reports a problem. After "kalau" it is a condition: "kalau tidak bisa pakai codex gunakan sonnet".
const CANNOT_USE_RE = /\b(?=[tgnecu])(?<!\b(?:jika|kalau|kalo|bila|if|when)\s+(?:\w+\s+){0,2})\b(?:(?:tidak|tak|gak|ga|nggak|ngga|enggak)\s+(?:bisa|dapat)|can't|cannot|unable\s+to|gagal)\s+(?:gunakan|pakai|pake|use|jalankan|panggil|spawn|launch|run|delegasikan|delegate)\b/i;
// These forms also describe ("aplikasi ini menggunakan opus"): they count only in a clause that starts as a request.
const DESCRIPTIVE_USE_RE = /\b(?:menggunakan|memakai|makai|memanfaatkan|mengerahkan|melibatkan|dengan\s+bantuan|with\s+(?:the\s+)?help\s+(?:of|from))\b/gi;
const TASK_VERBS = 'cek|periksa|review|audit|scan|tes|test|uji|verifikasi|perbaiki|fix|kerjakan|selesaikan|lanjutkan|lanjut|teruskan|buat|bikin|tulis|edit|ubah|tambahkan|implementasi\\w*|riset|research|cari|analisis|analisa|investigasi|debug|refactor|rapikan|optimalkan|bangun|kembangkan|check|verify|implement|write|build|continue|analy[sz]e|investigate';
const REQUEST_START_RE = new RegExp('^(?:(?:(?:setelah|sesudah|habis)\\s+(?:itu|selesai)|coba|bantu|lakukan|langsung|(?:saya|aku|gue|gw)\\s+(?:mau|ingin|minta|pengen)|kamu|anda|harus|wajib|boleh|silakan|silahkan)\\s+)*(?:menggunakan|memakai|makai|memanfaatkan|mengerahkan|melibatkan|dengan\\s+bantuan|(?:' + TASK_VERBS + ')\\b)', 'i');
// A prohibition also covers "subagents" and "workers". File names (AGENTS.md, agents/worker.md) stay as they are.
const PLURAL_AGENT_RE = /\b(sub-?agent|worker|agent)s\b(?![\\/]|\.\w)/gi;
// "6.3 astra" and "gpt-6.3-astra" are the model astra. The counts have limits: this runs on every prompt, also a long one.
const MODEL_VERSION_RE = /\b(?:(?:gpt|gemini|claude)-)?\d{1,2}(?:[.-]\d{1,2}){0,2}[\s-]{1,3}(?=(?:haiku|sonnet|opus|terra|sol|astra|neon|hydrogen)\b)/gi;
// The part of a clause that asks or describes ("cek apakah app memakai codex", "file yang memakai opus") is no request.
// It ends at the next step ("lalu gunakan", "then delegate").
const CLAUSE_REST = '(?:(?!\\b(?:lalu|kemudian|terus|then)\\s+(?:(?:tolong|please)\\s+)?(?:gunakan|pakai|pake|use|deleg\\w+|minta|suruh|panggil|serahkan|kirim|tugaskan|spawn|launch)\\b).)*';
const SUBORDINATE_RE = new RegExp('(?:\\b(?:apakah|whether)\\b'
  + '|(?<=\\b(?:check|verify|see|test|investigate)\\s)if\\b'
  + '|(?<=\\b(?:cek|periksa|investigasi|analisis|analisa|check|verify|see|investigate|analy[sz]e)\\s)(?:kenapa|mengapa|bagaimana|gimana|why|how)\\b'
  + '|\\b(?:yang|yg|that|which)\\s+(?:(?:sudah|masih|sedang|akan|juga|already|still)\\s+)?(?:(?:gunakan|pakai|pake|use[sd]?|using|menggunakan|memakai|makai|memanfaatkan|mengerahkan|melibatkan)\\b|di\\w{3,}\\s+(?:dengan|oleh)\\b)'
  + '|\\b(?:kompatib\\w*|compatib\\w*|beda|perbedaan|perbandingan|bandingkan|compare)\\s+(?:\\S+\\s+){0,4}(?:dengan|with)\\b'
  + ')' + CLAUSE_REST, 'gi');
// "jika sudah lolos" is a condition on the work, not a past event. Only this phrase is removed: any other "sudah" still refuses.
const WORK_DONE_RE = /\b(?:jika|kalau|kalo|bila|apabila|if|once|when)\s+(?:[\w.-]+\s+){0,2}(?:sudah|already)\s+(?:lolos|lulus|selesai|beres|oke?|aman|hijau|bersih|pass(?:ed)?|done|green|finished|fixed)\b/gi;
// "karena kuota saya sudah 30%" is the reason for an order, not a past event. The reason ends at a condition or an objection, which can still refuse.
// "since" is not here: "use codex since yesterday" is a report.
const REASON_RE = /\b(?:karena|karna|krn|soalnya|sebab|berhubung|mengingat|because)\b(?:(?!\b(?:jika|kalau|kalo|bila|apabila|asal\w*|setelah|sesudah|sampai|hingga|tunggu|tapi|tetapi|namun|if|once|when|unless|until|after|wait|but|however|provided)\b).)*/i;
const NOT_SIMPLE_RE = /\b(?:yang|yg|that|which|apakah|whether|hanya|cuma|only)\b/i;
const normalizeVerbs = text => {
  const out = text.replace(/\u2019/g, "'").replace(MODEL_VERSION_RE, '').replace(USE_SYNONYM_RE, 'gunakan').replace(PARALLEL_AGENT_RE, 'subagent').replace(DEPLOY_AGENT_RE, 'gunakan ').replace(/\bjalanin\b/gi, 'jalankan').replace(/\bdelegasiin\b/gi, 'delegasikan');
  return REQUEST_START_RE.test(out) ? out.replace(DESCRIPTIVE_USE_RE, 'gunakan') : out;
};
const EXPLICIT_DELEGATION_PATTERNS = [
  /\bdelegasikan\b/i,
  /\b(?:aktifkan|jalankan|pakai|gunakan|minta)\s+delegasi\b/i,
  /\bdelegasi\s+ke\b/i,
  /\b(?:please\s+)?delegate\s+(?:this|it|that|the|to|work|task|tasks|review|implementation|fix|bug|feature|coding|scan|research|audit|commit)\b/i,
  /(?:^|\s)\/(?:swarm|teamwork)\b/i,
  /\b(?:kirim|lempar|serahkan|tugaskan|oper|limpahkan|percayakan|alihkan|titipkan|berikan|kasih|delegasi)\s+(?:(?:semua|task|tugas|kerjaan|pekerjaan|ini|itu|\d+|dan)\s+){0,4}ke(?:pada)?\s+(?:[a-z0-9_-]+\s+){0,2}(?:worker|sub-?agent|agen|agent|codex|claude|antigravity|agy|haiku|sonnet|opus|terra|sol|astra|neon|hydrogen|swarm)\b/i,
  /\b(?:minta|suruh|panggil|spawn|buka|buat|jalankan|aktifkan|gunakan|pakai)\s+(?:[a-z0-9_-]+\s+){0,2}(?:worker|sub-?agent|swarm|teamwork)\b/i,
  /\b(?:minta|suruh|panggil|spawn)\s+(?:[a-z0-9_-]+\s+){0,2}(?:codex|claude|antigravity|agy|haiku|sonnet|opus|terra|sol|astra)\b/i,
  /\b(?:kerjakan|review|audit|cek|scan|implementasi\w*|edit|buat|fix|tolong)\s+(?:[a-z0-9_-]+\s+){0,2}(?:via|lewat|pakai|dengan)\s+(?:codex|claude|antigravity|agy|worker|sub-?agent|swarm)\b/i,
  // No product names here: "lanjutkan integrasi dengan codex" is about the product.
  /\b(?:lanjut|lanjutkan|teruskan|selesaikan|kembangkan|continue|proceed)\s+(?:[a-z0-9_-]+\s+){0,2}(?:via|lewat|melalui|pakai|dengan|with)\s+(?:[a-z0-9_-]+\s+){0,2}(?:sub-?agents?|swarm)\b/i,
  // Only model names here: "cek kompatibilitas hook baru dengan codex" is about the product.
  new RegExp('\\b(?:' + TASK_VERBS + ')\\s+(?:[a-z0-9_-]+\\s+){0,4}(?:via|lewat|melalui|dengan|oleh|with|by)\\s+(?:[a-z0-9_-]+\\s+){0,2}(?:haiku|sonnet|opus|terra|sol|astra|neon|hydrogen)\\b', 'i'),
  /\b(?:use|launch|spawn|invoke|assign(?:\s+to)?|send(?:\s+to)?|hand\s*-?off(?:\s+to)?|route(?:\s+to)?)\s+(?:a\s+|an\s+|the\s+|this\s+|that\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:worker|sub-?agent|swarm)\b/i,
  /\b(?:launch|spawn|invoke|assign\s+to|send\s+to|hand\s*-?off\s+to|route\s+to|ask)\s+(?:a\s+|an\s+|the\s+|this\s+|that\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:codex|claude|antigravity|agy|haiku|sonnet|opus|terra|sol|astra)\b/i,
  /\b(?:run|call)\s+(?:a\s+|an\s+|the\s+|this\s+|that\s+)?(?:sub-?agent|swarm|worker)\b/i,
];

// Role-style grants: "gunakan haiku sebagai scanner", "pakai sonnet untuk eksekusi", "use codex as reviewer".
const USE_VERB_RE = /\b(?:gunakan|pakai|pake|use|using|suruh|minta|panggil|spawn|launch|assign|jalankan|serahkan|tugaskan|kirim|lempar|oper)\b/i;
const AGENT_NAME_RE = /\b(?:worker|workers|sub-?agents?|haiku|sonnet|opus|codex|claude|antigravity|agy|gemini|terra|sol|astra|neon|hydrogen|gpt-[a-z0-9.-]+)\b/i;
// Model code names are never a casual product mention: a use verb plus one of them is enough ("pakai sol", "gunakan opus").
const MODEL_NAME_RE = /\b(?:haiku|sonnet|opus|terra|sol|astra|neon|hydrogen|gpt-[a-z0-9.-]+)\b/i;
// Product names ("claude code", "antigravity") also need a purpose word after "untuk/for/to": "pakai codex untuk membantu".
// Switching the model of this session is not a delegation: "gunakan sonnet di sesi ini", "use opus as the default model".
const SESSION_RE = /\b(?:sesi|session|default|model|chat\s+ini|percakapan)\b/i;
const PURPOSE_RE = /\b(?:untuk|buat|supaya|agar|for|to)\s+[a-z]{3,}/i;
const ROLE_RE = /\b(?:worker|workers|sub-?agents?|scanner|scan|scout|coder|coding|eksekusi|eksekutor|executor|execution|execute|implementer|implementasi|implement|reviewer|review|auditor|audit|tester|testing|researcher|riset|research|fixer|fix|bantu|membantu|bantuan|help|assist|cek|check|verifikasi|verify|tes|test|kerjakan|tulis|write|build|perbaiki|lanjutkan|continue|analisis|analisa|analyze|investigasi|investigate|debug|cari|search|find)\b/i;
const PAST_RE = /\b(?:kemarin|tadi|barusan|sudah|pernah|dulu|yesterday|earlier|already|previously)\b/i;
const CLAUSE_FILLER_RE = /^(?:(?:tolong|please|lalu|kemudian|terus|dan|and|then|also|juga|sekarang|now|jika\s+perlu|kalau\s+perlu|bila\s+perlu|if\s+needed|kalau\s+bisa)[\s,:]+)+/i;
const QUESTION_START_RE = /^(?:(?:(?:jelaskan|explain)\s+)?(?:cara|how)|apa|apakah|kenapa|mengapa|bagaimana|gimana|bisakah|bolehkah|haruskah|perlukah|dapatkah|maukah|may|why|what|how|does|do|is|can|could|should)\b/i;

const CHOICE_END_RE = /\b(?:atau\s+(?:tidak|belum|bukan|enggak|nggak|gak)|or\s+not)\s*[.!,;]?$/i;
// "Gunakan subagent. Boleh?" is one question.
// Only a simple order can have a "jika sudah lolos" condition. In a question or a description, "sudah" stays a refusal.
const ORDER_START_RE = /^(?:gunakan|pakai|pake|use|delegasi\w*|delegate|minta|suruh|panggil|serahkan|kirim|tugaskan)\b/i;
const TAG_QUESTION_RE = /[.;\n]\s{0,4}(?=(?:apa(?:kah)?\s+)?(?:boleh|bisa|perlu|setuju|gimana|bagaimana|oke?|okay|ya|may\s+i|can\s+i|is\s+that\s+ok(?:ay)?)(?:\s+(?:gak|nggak|tidak|ya))?\s{0,2}\?)/gi;

// A grant is a non-question, non-negated clause that starts with a delegation phrase or names an agent, a use verb and a role.
export function hasExplicitDelegationPrompt(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const unquoted = text.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|(^|\s)'[^'\n]*'/g, ' ');
  // A question mark covers its whole sentence, also the clauses before a comma.
  const clauses = unquoted.replace(TECH_COMPOUND_RE, 'x').replace(/[^\S\n]+/g, ' ').replace(TAG_QUESTION_RE, ', ').split(/(?<=[.!?;\n])(?!\d)/)
    .filter(sentence => !sentence.trim().endsWith('?')).flatMap(sentence => sentence.split(/(?<=,)(?!\d)/));
  for (const raw of clauses) {
    const whole = raw.trim().replace(CLAUSE_FILLER_RE, '').trim();
    if (!whole || QUESTION_START_RE.test(whole) || CHOICE_END_RE.test(whole)) continue;
    const verbs = normalizeVerbs(whole);
    if (new RegExp(NEGATED_DELEGATION_RE.source, 'i').test(verbs.replace(PLURAL_AGENT_RE, '$1')) || CANNOT_USE_RE.test(verbs)) continue;
    const order = (REQUEST_START_RE.test(verbs) || ORDER_START_RE.test(verbs)) && !NOT_SIMPLE_RE.test(whole);
    let request = order ? whole.replace(WORK_DONE_RE, ' ') : whole; // without "jika tes sudah lulus", also because "tes" is no role there
    if (order && PAST_RE.test(request)) request = request.replace(REASON_RE, ' '); // the order must also grant without its reason
    if (PAST_RE.test(request)) continue; // a past-tense mention is not a request
    // Every refusal above and SESSION_RE below read the whole clause: a cut must not hide a reason to refuse.
    const clause = normalizeVerbs(request.replace(SUBORDINATE_RE, ' ').trim());
    if (EXPLICIT_DELEGATION_PATTERNS.some(re => re.exec(clause)?.index === 0)) return true;
    if (/\bdelegasikan\b|\bdelegate\s+(?:to|this|it|the)\b/i.test(clause)) return true;
    if (USE_VERB_RE.test(clause) && ((MODEL_NAME_RE.test(clause) && !SESSION_RE.test(whole)) || (AGENT_NAME_RE.test(clause) && (ROLE_RE.test(clause) || PURPOSE_RE.test(clause))))) return true;
  }
  return false;
}

export function revokesDelegationPrompt(text) {
  return typeof text === 'string' && new RegExp(NEGATED_DELEGATION_RE.source, 'i').test(normalizeVerbs(text.replace(TECH_COMPOUND_RE, 'x')).replace(DESCRIPTIVE_USE_RE, 'gunakan').replace(PLURAL_AGENT_RE, '$1'));
}

const NEGATED_TAKEOVER_RE = /\b(?:jangan(?:\s+dulu)?|tidak\s+usah|tidak\s+perlu|tidak\s+mau|gak\s+usah|gak\s+mau|ga\s+usah|ga\s+mau|nggak\s+usah|nggak\s+mau|batal|cancel|do\s+not|don't|never|no|stop)\s+(?:[a-z0-9_-]+\s+){0,3}(?:take\s*-?over|ambil\s+alih|timpa|override|lanjutkan\s+(?:editan|perubahan)|continue\s+(?:edits|changes))\b/i;
const EXPLICIT_TAKEOVER_PATTERNS = [
  /\b(?:take\s*-?over|ambil\s+alih)\b/i,
  /\b(?:override|abaikan|lepas|hapus|clear)\s+(?:dirty|kunci\s+dirty|lock\s+dirty|dirty\s+owner(?:ship)?|dirty\s+lock)\b/i,
  /\b(?:lanjutkan|teruskan|timpa|edit\s+saja)\s+(?:[a-z0-9_-]+\s+){0,2}(?:editan|perubahan|kerja(?:an)?|file|diff)\s+(?:(?:dari|milik|punya)\s+)?(?:antigravity|agy|claude|codex|agen\s+lain|agent\s+lain|sesi\s+lain)\b/i,
  /\b(?:continue|resume|overwrite|take\s+over)\s+(?:[a-z0-9_-]+\s+){0,2}(?:uncommitted\s+)?(?:edits|changes|work)\s+(?:(?:by|from|of)\s+)?(?:antigravity|agy|claude|codex|other\s+agent|another\s+session)\b/i,
];

const stripQuotedText = text => text.replace(/```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|(^|\s)'[^'\n]*'/g, ' ');

export function hasExplicitTakeoverPrompt(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const unquoted = stripQuotedText(text);
  for (const raw of unquoted.split(/(?<=[.!?;,\n])/)) {
    const clause = raw.trim().replace(CLAUSE_FILLER_RE, '').trim();
    if (!clause || clause.endsWith('?') || QUESTION_START_RE.test(clause)) continue;
    if (NEGATED_TAKEOVER_RE.test(clause)) continue;
    if (EXPLICIT_TAKEOVER_PATTERNS.some(re => re.test(clause))) return true;
  }
  return false;
}

// Agents named in the takeover clauses ("ambil alih punya codex"); null means all owners.
export function takeoverAgents(text) {
  if (!hasExplicitTakeoverPrompt(text)) return null;
  const names = new Set();
  for (const raw of stripQuotedText(text).split(/(?<=[.!?;,\n])/)) {
    const clause = raw.trim();
    if (!EXPLICIT_TAKEOVER_PATTERNS.some(re => re.test(clause)) || NEGATED_TAKEOVER_RE.test(clause)) continue;
    if (/\bclaude\b/i.test(clause)) names.add('claude');
    if (/\bcodex\b/i.test(clause)) names.add('codex');
    if (/\b(?:antigravity|agy|gemini)\b/i.test(clause)) names.add('antigravity');
    // A clause with no agent name ("ambil alih") is a full takeover.
    if (!/\b(?:claude|codex|antigravity|agy|gemini)\b/i.test(clause)) return null;
  }
  return names.size ? [...names] : null;
}

const GIT_DISCARD = new Set(['checkout', 'restore', 'reset', 'stash', 'clean', 'switch', 'merge', 'rebase', 'pull', 'cherry-pick', 'revert', 'rm', 'mv', 'am']);
const FILE_MUTATORS = new Set(['rm', 'mv', 'cp', 'sed', 'tee', 'touch', 'truncate', 'del', 'erase', 'ren', 'rename', 'move', 'copy',
  'set-content', 'add-content', 'out-file', 'clear-content', 'remove-item', 'move-item', 'copy-item', 'new-item', 'rename-item', 'ri', 'mi', 'cpi', 'sc']);
export const expandHome = (token, home) => token === '~' ? home : /^~[\\/]/.test(token) ? path.join(home, token.slice(2)) : token;

// Absolute paths whose uncommitted edits a shell command can change or discard. The worktree root stands for "all files".
// shortcut: redirect targets (`> file`) and paths inside scripts are not inspected; upgrade if agents write through them.
export function shellDirtyTargets(command, cwd, root, home, workspaceOf = null) {
  const out = [];
  // Git Bash drive paths (/d/Work/x) map to Windows paths; other tokens resolve against the current folder.
  const resolve = (t, base) => { const e = expandHome(t, home); return shellPathToken(e) ?? path.resolve(base, e); };
  let cur = cwd;
  for (const seg of splitShell(String(command ?? ''))) {
    let argv = seg.argv[0] === '&' ? seg.argv.slice(1) : seg.argv;
    while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) argv = argv.slice(1);
    const cmd = (argv[0] ?? '').replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(?:exe|cmd)$/, '');
    // cd changes the folder for the next segments. shortcut: a dynamic target ($VAR) keeps the earlier folder.
    if (['cd', 'pushd', 'set-location', 'sl', 'chdir'].includes(cmd)) {
      const target = argv.slice(1).find(a => !a.startsWith('-'));
      if (target && !seg.dynamic) cur = resolve(target, cur);
      continue;
    }
    if (cmd === 'git') {
      let i = 1, base = cur;
      while (i < argv.length && argv[i].startsWith('-')) {
        if (argv[i] === '-C' && argv[i + 1]) { base = resolve(argv[i + 1], base); i += 2; }
        else i += ['-c', '--git-dir', '--work-tree', '--namespace'].includes(argv[i]) ? 2 : 1;
      }
      const sub = (argv[i] ?? '').toLowerCase(), rest = argv.slice(i + 1);
      const paths = rest.filter(a => !a.startsWith('-')).map(a => resolve(a, base)).filter(p => existsSync(p));
      // With -C, "the whole worktree" is the worktree of that folder, not the worktree of the session.
      const tree = base === cwd ? root : (workspaceOf?.(base) ?? base);
      if (GIT_DISCARD.has(sub)) out.push(...(paths.length ? paths : [tree]));
      else if (sub === 'add') out.push(...(rest.some(a => /^(?:-A|--all|-u|--update)$/.test(a)) ? [tree] : paths));
      else if (sub === 'commit') out.push(...(rest.some(a => a === '--all' || /^-[A-Za-z]*a[A-Za-z]*$/.test(a)) ? [tree] : paths));
    } else if (FILE_MUTATORS.has(cmd)) {
      const operands = argv.slice(1).filter(a => !a.startsWith('-'));
      // A copy reads its sources and writes only the last operand (the destination).
      const written = ['cp', 'copy', 'copy-item', 'cpi'].includes(cmd) ? operands.slice(-1) : operands;
      out.push(...written.map(a => resolve(a, cur)));
    }
  }
  return [...new Set(out.map(p => canonical(p)))];
}

export function revokesTakeoverPrompt(text) {
  return typeof text === 'string' && NEGATED_TAKEOVER_RE.test(stripQuotedText(text));
}

// Map a shell token to an absolute path to reserve, or null. Git Bash drive paths map to Windows; switches and drive roots are ignored.
export function shellPathToken(token, platform = process.platform) {
  if (typeof token !== 'string' || !token) return null;
  if (platform === 'win32') {
    const bash = token.match(/^\/([A-Za-z])(\/.*)?$/);
    if (bash) return bash[2] && bash[2] !== '/' ? `${bash[1]}:${bash[2]}` : null;
    if (/^[A-Za-z]:[\\/]./.test(token)) return token;
    return null;
  }
  return token.startsWith('/') && token !== '/' && !/^\/[A-Za-z?]{1,3}$/.test(token) ? token : null;
}

// Loose match so that shell text and JSON fields also count; used only for AGENTS.md/CLAUDE.md/GEMINI.md writes.
const STANDING_MARKER_TEXT_RE = /agent-collab\s*:\s*standing-delegation|standing[\s-]delegation\s*:\s*(?:allow|allowed|enabled|true|on)\b/i;
export const STANDING_FILES = new Set(['agents.md', 'claude.md', 'gemini.md']);
export const hasStandingMarkerText = text => typeof text === 'string' && STANDING_MARKER_TEXT_RE.test(text);
export function fileHasStandingMarkerText(file) {
  try { return statSync(file).size <= 1048576 && hasStandingMarkerText(readFileSync(file, 'utf8')); } catch { return false; }
}

const EXCLUDED_STANDING_ROOTS = new Set([
  path.join(os.homedir(), '.gemini', 'config'),
  path.join(os.homedir(), '.gemini'),
  path.join(os.homedir(), '.claude'),
  path.join(os.homedir(), '.codex'),
  path.join(os.homedir(), '.agent-collab'),
].map(canonical));

export function hasProjectStandingDelegation(root) {
  if (typeof root !== 'string' || !root || root.startsWith('no-workspace:')) return false;
  if (EXCLUDED_STANDING_ROOTS.has(canonical(root))) return false;
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    const file = path.join(root, name);
    try {
      if (!existsSync(file)) continue;
      const st = statSync(file);
      if (!st.isFile() || st.size > 131072) continue;
      const stripped = readFileSync(file, 'utf8')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`[^`\r\n]+`/g, '');
      if (/^\s*<!--\s*agent-collab\s*:\s*standing-delegation\s*-->\s*$/im.test(stripped)) return true;
      if (/^\s*(?:[-*]\s*)?standing[\s-]delegation\s*:\s*(?:allow|allowed|enabled|true|on)\s*$/im.test(stripped)) return true;
    } catch {}
  }
  return false;
}
