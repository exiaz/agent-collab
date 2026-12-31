import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,cpSync,writeFileSync,readFileSync,rmSync,existsSync,statSync,realpathSync,utimesSync,readdirSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {spawn,spawnSync,execFileSync} from 'node:child_process';
process.env.AGENT_COLLAB_NO_USAGE_REFRESH='1';
const base=mkdtempSync(path.join(tmpdir(),'agent-collab-test-'));
// Hooks in tests must never write the real AI Config Manager Claude usage file.
process.env.AGENT_COLLAB_ACM_CLAUDE_USAGE_FILE=path.join(base,'acm-hook-claude-usage.json');
const runtime=path.join(base,'runtime');cpSync(path.dirname(fileURLToPath(import.meta.url)),runtime,{recursive:true});
const {createCoord,canonical,sessionTaskId}=await import(pathToFileURL(path.join(runtime,'coord.mjs')));
const {hasProjectStandingDelegation,hasExplicitDelegationPrompt,revokesDelegationPrompt,hasExplicitTakeoverPrompt,revokesTakeoverPrompt,isCommitWorkerShell,classifyShell}=await import(pathToFileURL(path.join(runtime,'policy.mjs')));
const a=path.join(base,'project-a'),b=path.join(base,'project-b');mkdirSync(a);mkdirSync(b);mkdirSync(path.join(a,'sub'));
const coord=createCoord(a);let seq=0;
const invoke=(agent,session,event,tool,args={},cwd=a,env={})=>{
 const p=agent==='antigravity'?{conversationId:session,workspacePaths:[cwd],stepIdx:++seq,toolCall:{name:tool,args}}:{session_id:session,hook_event_name:event,tool_name:tool,tool_input:args,tool_use_id:'t'+ ++seq,cwd};
 const x=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),agent,...(agent==='antigravity'?[event]:[])],{cwd,input:JSON.stringify(p),encoding:'utf8',env:{...process.env,AGENT_COLLAB_DELEGATED:'',...env},windowsHide:true});
 assert.equal(x.status,0,x.stderr);return x.stdout?JSON.parse(x.stdout):{};
};
const pre=(agent,session,file,cwd=a,env={})=>invoke(agent,session,'PreToolUse',agent==='antigravity'?'write_to_file':'Write',agent==='antigravity'?{TargetFile:file}:{file_path:file},cwd,env);
const denied=x=>(x.hookSpecificOutput?.permissionDecision??x.decision)==='deny';
const end=(agent,s)=>invoke(agent,s,'Stop');
test.after(()=>rmSync(base,{recursive:true,force:true}));
test('Codex, Claude and Antigravity conflict on the same canonical file',()=>{
 assert.equal(denied(pre('codex','one',path.join(a,'x.txt'))),false);
 assert.equal(denied(pre('claude','two',path.join(a,'x.txt'))),true);
 assert.equal(denied(pre('antigravity','three',path.join(a,'x.txt'))),true);
 assert.equal(denied(pre('claude','four',path.join(b,'x.txt'),b)),false);
 end('codex','one');end('claude','two');end('antigravity','three');end('claude','four');
});
test('Nested non-Git cwd cannot bypass absolute file reservations',()=>{
 pre('claude','nested-a',path.join(a,'sub/x.txt'));
 assert.equal(denied(pre('codex','nested-b','x.txt',path.join(a,'sub'))),true);
 end('claude','nested-a');end('codex','nested-b');
});
test('Windows path case and sibling names preserve boundaries',()=>{
 pre('codex','case-a',path.join(a,'ABC.txt'));
 assert.equal(denied(pre('claude','case-b',path.join(a,'abc.txt'))),process.platform==='win32');
 assert.equal(denied(pre('claude','case-c',path.join(a,'ABC.txt.other'))),false);
 for(const [agent,id] of [['codex','case-a'],['claude','case-b'],['claude','case-c']])end(agent,id);
});
test('Reads remain available during another writer claim, including Antigravity allow schema',()=>{
 pre('codex','read-writer',path.join(a,'x.txt'));
 assert.equal(denied(invoke('claude','reader','PreToolUse','Read',{file_path:path.join(a,'x.txt')})),false);
 assert.equal(invoke('antigravity','reader-ag','PreToolUse','view_file',{AbsolutePath:path.join(a,'x.txt')}).decision,'allow');
 end('codex','read-writer');end('claude','reader');end('antigravity','reader-ag');
});
test('Shell writer reservation scopes to active worktree and releases on PostToolUse',()=>{
 const payload={session_id:'shell',hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:'npm test'},tool_use_id:'shell-id',cwd:a};
 const run=p=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'claude'],{input:JSON.stringify(p),encoding:'utf8',windowsHide:true});
 try{
  assert.equal(run(payload).status,0);
  assert.equal(denied(pre('codex','shell-other-a',path.join(a,'x.txt'),a)),true);
  assert.equal(denied(pre('codex','shell-other-b',path.join(b,'x.txt'),b)),false);
  assert.equal(run({...payload,hook_event_name:'PostToolUse'}).status,0);
  assert.equal(denied(pre('codex','shell-other-a',path.join(a,'x.txt'),a)),false);
 }finally{
  end('claude','shell');end('codex','shell-other-a');end('codex','shell-other-b');
 }
});
test('Scoped worker cannot write outside scope or invoke a shell writer',()=>{
 coord.session({session:'parent',agent:'claude',worktree:canonical(a)});
 const parentIdentity={session:'parent',agent:'claude',worktree:canonical(a)};
 coord.open({id:'worker',parent:sessionTaskId('claude','parent'),parentIdentity,agent:'codex',mode:'write',worktree:canonical(a),scopes:[canonical(path.join(a,'x.txt'))],fixed:true});
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'worker',AGENT_COLLAB_MODE:'write',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 assert.equal(denied(pre('codex','worker-native',path.join(a,'x.txt'),a,env)),false);
 assert.equal(denied(pre('codex','worker-native',path.join(a,'y.txt'),a,env)),true);
 assert.equal(denied(invoke('codex','worker-native','PreToolUse','Bash',{command:'npm test'},a,env)),true);
 assert.equal(denied(invoke('codex','worker-native','PreToolUse','spawn_agent',{},a,env)),true);
 assert.equal(denied(invoke('codex','worker-native','PreToolUse','Bash',{command:'claude -p hello'},a,env)),true);
 assert.throws(()=>coord.parent({session:'worker-native',agent:'codex',worktree:canonical(a)}),{code:'PARENT_UNAUTHORIZED'});
 coord.release('worker');end('claude','parent');
});
test('Worker ignores the in-flight shell claim of its own parent but not of another task',()=>{
 coord.session({session:'eph-parent',agent:'claude',worktree:canonical(a)});
 const parent=sessionTaskId('claude','eph-parent'),parentIdentity={session:'eph-parent',agent:'claude',worktree:canonical(a)};
 coord.claim(parent,{agent:'claude',session:'eph-parent',pid:process.pid},canonical(a),[canonical(a)],'bridge-call',true);
 const scopes=[canonical(path.join(a,'eph.txt'))];
 assert.doesNotThrow(()=>coord.open({id:'eph-worker',parent,parentIdentity,agent:'codex',mode:'write',worktree:canonical(a),scopes,fixed:true}));
 assert.throws(()=>coord.open({id:'eph-stranger',agent:'codex',mode:'write',worktree:canonical(a),scopes}),{code:'SCOPE_CONFLICT'});
 coord.release('eph-worker');coord.release(parent);end('claude','eph-parent');
});
test('Read-only workers cannot write; invalid delegated task fails closed',()=>{
 coord.open({id:'read-worker',agent:'codex',mode:'read',worktree:canonical(a)});
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'read-worker',AGENT_COLLAB_MODE:'read',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 assert.equal(denied(pre('codex','read-native',path.join(a,'x.txt'),a,env)),true);
 assert.equal(denied(pre('codex','bad-native',path.join(a,'x.txt'),a,{...env,AGENT_COLLAB_TASK_ID:'missing'})),true);
 coord.release('read-worker');
});
test('Git workspace resolved without changing its branch',()=>{
 execFileSync('git',['init','-q','-b','fixture'],{cwd:b,windowsHide:true});
 invoke('claude','git','SessionStart',undefined,{},b);
 assert.equal(execFileSync('git',['branch','--show-current'],{cwd:b,encoding:'utf8',windowsHide:true}).trim(),'fixture');
 pre('codex','git-file',path.join(b,'x.txt'),b);assert.equal(denied(pre('antigravity','git-ag',path.join(b,'x.txt'),b)),true);
 end('codex','git-file');end('antigravity','git-ag');end('claude','git');
});
test('MSA-style local registrations cause a true global no-op',()=>{
 const local=path.join(base,'local');mkdirSync(local);mkdirSync(path.join(local,'.claude'));mkdirSync(path.join(local,'.agents/hooks'),{recursive:true});
 writeFileSync(path.join(local,'.agents/hooks/collab-guard.mjs'),'');
 const hooks=Object.fromEntries(['SessionStart','PreToolUse','PostToolUse','Stop'].map(e=>[e,[{hooks:[{command:'node "$CLAUDE_PROJECT_DIR/.agents/hooks/collab-guard.mjs" claude'}]}]]));
 writeFileSync(path.join(local,'.claude/settings.json'),JSON.stringify({hooks}));
 const before=readFileSync(path.join(base,'state/coord/state.json'),'utf8');invoke('claude','local-skip','SessionStart',undefined,{},local);
 assert.equal(readFileSync(path.join(base,'state/coord/state.json'),'utf8'),before);
});
test('Dead expired task reaped; living expired task retained; no worker auto-spawn',()=>{
 coord.open({id:'alive',agent:'codex',worktree:canonical(a),scopes:[canonical(path.join(a,'alive.txt'))],pid:process.pid});
 coord.open({id:'dead',agent:'claude',worktree:canonical(a),scopes:[canonical(path.join(a,'dead.txt'))],pid:2147483647});
 const stateFile=path.join(base,'state/coord/state.json'), state=JSON.parse(readFileSync(stateFile,'utf8'));
 state.tasks.alive.leaseUntil=0;state.tasks.dead.leaseUntil=0;writeFileSync(stateFile,JSON.stringify(state));
 const tasks=coord.list();assert.equal(tasks.some(t=>t.id==='alive'),true);assert.equal(tasks.some(t=>t.id==='dead'),false);
 assert.equal(tasks.some(t=>t.parent),false);coord.release('alive');
});

test('Shell read bypasses cannot escape read-only workers',()=>{
 coord.open({id:'shell-read',agent:'claude',mode:'read',worktree:canonical(a)});
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'shell-read',AGENT_COLLAB_MODE:'read',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 for(const command of ["node evil.js -v", "node -e \"process.exit(0)\" -v", "gci | foreach-object { Remove-Item $_ }", "rg --pre malicious x .", "sed s/x/y/e file", "echo \\\"; rm -rf x; echo \\\""]) assert.equal(denied(invoke('claude','shell-read-native','PreToolUse','Bash',{command},a,env)),true,command);
 assert.equal(denied(invoke('claude','shell-read-native','PreToolUse','Bash',{command:"Get-Content -LiteralPath 'probe.txt' -Raw"},a,env)),false);
 coord.release('shell-read');
});
test('Antigravity shell unclaims on PostToolUse; file edits hold until fullyIdle Stop',()=>{
 const runAg=(event,stepIdx,tool,args,extra={})=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity',event],{cwd:a,input:JSON.stringify({conversationId:'background',workspacePaths:[a],stepIdx,toolCall:{name:tool,args},...extra}),encoding:'utf8',windowsHide:true});
 const runStop=fullyIdle=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','Stop'],{input:JSON.stringify({conversationId:'background',workspacePaths:[a],fullyIdle}),encoding:'utf8',windowsHide:true});
 try{
  assert.equal(runAg('PreToolUse',1,'run_command',{CommandLine:'npm test'}).status,0);
  assert.equal(denied(pre('claude','ag-shell-other',path.join(a,'x.txt'))),true);
  assert.equal(runAg('PostToolUse',1,'run_command',{CommandLine:'npm test'}).status,0);
  assert.equal(denied(pre('claude','ag-shell-other',path.join(a,'x.txt'))),true);
  assert.equal(runAg('PostToolUse',1,'run_command',{CommandLine:'npm test'},{toolResponse:{exitCode:0}}).status,0);
  assert.equal(denied(pre('claude','ag-shell-other',path.join(a,'x.txt'))),false);
  assert.equal(runAg('PreToolUse',2,'edit_file',{Path:path.join(a,'held.txt')}).status,0);
  assert.equal(denied(pre('claude','ag-edit-other',path.join(a,'held.txt'))),true);
  runStop(false);assert.equal(denied(pre('claude','ag-edit-other',path.join(a,'held.txt'))),true);
  runStop(true);assert.equal(denied(pre('claude','ag-edit-other',path.join(a,'held.txt'))),false);
 }finally{
  runStop(true);end('claude','ag-shell-other');end('claude','ag-edit-other');
 }
});

for(const leftover of [false,true])test('Concurrent recovery of one dead mutex preserves atomic conflict exclusion'+(leftover?', also after a killed recovery':''),async()=>{
 const mutex=path.join(base,'state/coord/mutex');mkdirSync(mutex);writeFileSync(path.join(mutex,'owner'),'2147483647');
 if(leftover){const old=new Date(Date.now()-60_000);for(const p of [mutex+'-recovery',`${mutex}-recovery-2147483647-${Math.round(statSync(mutex).mtimeMs)}-0`]){mkdirSync(p);utimesSync(p,old,old);}}
 const code=`import {createCoord,canonical} from ${JSON.stringify(pathToFileURL(path.join(runtime,'coord.mjs')).href)}; const c=createCoord(${JSON.stringify(a)});try{c.open({id:process.argv[1],agent:'test',worktree:canonical(${JSON.stringify(a)}),scopes:[canonical(${JSON.stringify(path.join(a,'race.txt'))})],pid:${process.pid}});console.log('claimed');}catch(e){console.log(e.code);}`;
 const results=await Promise.all(Array.from({length:8},(_,i)=>new Promise((resolve,reject)=>{const p=spawn(process.execPath,['--input-type=module','-e',code,'race-'+i],{windowsHide:true});let out='';p.stdout.on('data',b=>out+=b);p.on('error',reject);p.on('close',code=>resolve({code,out:out.trim()}));})));
 assert.equal(results.filter(r=>r.out==='claimed').length,1,JSON.stringify(results));assert.equal(results.filter(r=>r.out==='SCOPE_CONFLICT').length,7,JSON.stringify(results));
 for(let i=0;i<8;i++)coord.release('race-'+i);
});

test('An abandoned lock never blocks for good, and a lock in use is not taken',()=>{
 const dir=path.join(base,'lock-state'),mutex=path.join(dir,'mutex'),c=createCoord(a,path.join(dir,'state.json'));
 const hold=(owner,seconds)=>{mkdirSync(mutex);if(owner)writeFileSync(path.join(mutex,'owner'),String(owner));const at=new Date(Date.now()-seconds*1000);utimesSync(mutex,at,at);};
 hold(null,30);assert.deepEqual(c.list(),[]);          // killed before it wrote its PID
 hold(process.pid,90);assert.deepEqual(c.list(),[]);   // the PID belongs to a different, live program
 for(const [owner,seconds] of [[process.pid,30],[null,2]]){hold(owner,seconds);assert.throws(()=>c.list(),{code:'MUTEX_BUSY'});rmSync(mutex,{recursive:true});}
 assert.deepEqual(readdirSync(dir).filter(f=>f.startsWith('mutex')),[]);
 // A transaction that lost its lock (the computer slept) neither saves its state nor removes the lock of the new owner.
 assert.throws(()=>c.open({id:'slept',agent:'test',worktree:canonical(a),scopes:[canonical(path.join(a,'slept.txt'))],beforeClaim:()=>writeFileSync(path.join(mutex,'owner'),'2147483647')}),{code:'MUTEX_BUSY'});
 assert.equal(existsSync(mutex),true);assert.deepEqual(c.list(),[]);
 // An unreadable state file is kept, and the coordination continues.
 for(const bad of ['','{"version":2,"tas'])
  {writeFileSync(path.join(dir,'state.json'),bad);assert.deepEqual(c.list(),[]);}
 assert.ok(readdirSync(dir).some(f=>f.startsWith('state.json.corrupt-')));
});

test('A state file that another program reads for a moment is still replaced, and no temporary file stays behind',async()=>{
 const {replaceFile}=await import(pathToFileURL(path.join(runtime,'paths.mjs')));
 const dir=path.join(base,'replace'),tmp=path.join(dir,'x.tmp'),file=path.join(dir,'state.json');mkdirSync(dir);
 const refuse=(times,code)=>{let n=0;return (from,to)=>{if(n++<times)throw Object.assign(new Error(code),{code});writeFileSync(to,readFileSync(from));rmSync(from);};};
 writeFileSync(tmp,'new');replaceFile(tmp,file,refuse(3,'EPERM'));assert.equal(readFileSync(file,'utf8'),'new');assert.equal(existsSync(tmp),false);
 for(const [times,code] of [[99,'EBUSY'],[1,'ENOSPC']]){writeFileSync(tmp,'lost');assert.throws(()=>replaceFile(tmp,file,refuse(times,code)),{code});assert.equal(existsSync(tmp),false);assert.equal(readFileSync(file,'utf8'),'new');}
 // A killed hook leaves its file; the next session start removes it, but not the file of a hook that runs now.
 const state=path.join(base,'state/coord'),old=path.join(state,'old.tmp'),live=path.join(state,'live.tmp'),at=new Date(Date.now()-2*3600*1000);
 writeFileSync(old,'');utimesSync(old,at,at);writeFileSync(live,'');
 invoke('claude','sweep','SessionStart',undefined,{},a);assert.equal(existsSync(old),false);assert.equal(existsSync(live),true);rmSync(live);
});

test('SessionStart names a recent handoff note of the project, not an old one',()=>{
 const folder=path.join(base,'state/handoff'),note=path.join(folder,path.basename(a)+'.md');mkdirSync(folder,{recursive:true});writeFileSync(note,'# note');
 const text=()=>invoke('claude','note-reader','SessionStart',undefined,{},a).hookSpecificOutput.additionalContext;
 assert.match(text(),/Handoff note of \d{4}-\d{2}-\d{2}: \S.*state\/handoff\/project-a\.md/);
 const at=new Date(Date.now()-15*24*3600*1000);utimesSync(note,at,at);assert.doesNotMatch(text(),/Handoff note/);
 rmSync(note);assert.doesNotMatch(text(),/Handoff note/);
});

test('Safe restore preserves backups, refuses later edits and respects active reservations',()=>{
 const task='codex-'+randomUUID(),dir=path.join(base,'state/reports',task);mkdirSync(dir,{recursive:true});
 const target=canonical(path.join(a,'restore-existing.txt')),fresh=canonical(path.join(a,'restore-new.txt'));
 writeFileSync(target,'after');writeFileSync(fresh,'created');writeFileSync(path.join(dir,'0.before'),'before');
 const sha=s=>createHash('sha256').update(s).digest('hex');
 const manifest=[{file:target,existed:true,backup:path.join(dir,'0.before'),after_sha256:sha('after')},{file:fresh,existed:false,backup:null,after_sha256:sha('created')}];
 writeFileSync(path.join(dir,'backup.json'),JSON.stringify(manifest));writeFileSync(path.join(dir,'result.json'),JSON.stringify({workspace:canonical(a),mode:'write'}));
 const restore=()=>spawnSync(process.execPath,[path.join(runtime,'restore.mjs'),task],{encoding:'utf8',windowsHide:true});
 coord.open({id:'restore-blocker',agent:'test',worktree:canonical(a),scopes:[target]});
 assert.notEqual(restore().status,0);assert.equal(readFileSync(target,'utf8'),'after');coord.release('restore-blocker');
 writeFileSync(target,'later-user-edit');assert.notEqual(restore().status,0);assert.equal(readFileSync(target,'utf8'),'later-user-edit');assert.equal(readFileSync(fresh,'utf8'),'created');
 writeFileSync(target,'after');const restored=restore();assert.equal(restored.status,0,restored.stderr);assert.equal(readFileSync(target,'utf8'),'before');
 assert.throws(()=>readFileSync(fresh));assert.equal(readFileSync(path.join(dir,'0.before-restore'),'utf8'),'after');assert.equal(readFileSync(path.join(dir,'1.before-restore'),'utf8'),'created');
});
test('Restore accepts project files in an agent worktree, but not agent configuration',()=>{
 const wt=path.join(base,'pw-restore/.claude/worktrees/c');mkdirSync(path.join(wt,'.git'),{recursive:true});mkdirSync(path.join(wt,'.claude'));
 for(const [rel,ok] of [['new.txt',true],['.claude/settings.json',false]]){
  const task='codex-'+randomUUID(),dir=path.join(base,'state/reports',task),file=path.join(wt,rel);mkdirSync(dir,{recursive:true});writeFileSync(file,'x');
  writeFileSync(path.join(dir,'backup.json'),JSON.stringify([{file:canonical(file),existed:false,backup:null,after_sha256:createHash('sha256').update('x').digest('hex')}]));writeFileSync(path.join(dir,'result.json'),JSON.stringify({workspace:canonical(wt),mode:'write'}));
  const r=spawnSync(process.execPath,[path.join(runtime,'restore.mjs'),task],{encoding:'utf8',windowsHide:true});
  assert.equal(r.status===0,ok,r.stderr);assert.equal(existsSync(file),!ok);
 }
});
test('Bridge timeout terminates its owned process tree and releases its task',()=>{
 const mock=path.join(base,'mock-appdata'),bin=path.join(mock,'npm/node_modules/@openai/codex/bin');mkdirSync(bin,{recursive:true});
 const pidfile=path.join(base,'mock-pid.txt');writeFileSync(path.join(bin,'codex.js'),`require('node:fs').writeFileSync(${JSON.stringify(pidfile)},String(process.pid));setInterval(()=>{},1000);`);
 const prompt=path.join(a,'timeout-prompt.txt');writeFileSync(prompt,'Disposable test.');
 coord.session({agent:'claude',session:'timeout-parent',worktree:canonical(a),delegationAuthorized:true});
 const result=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','codex','--mode','read','--cwd',a,'--prompt-file',prompt,'--timeout','1'],{encoding:'utf8',windowsHide:true,timeout:15000,env:{...process.env,APPDATA:mock,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'timeout-parent'}});
 assert.equal(result.status,1,result.stderr);const report=JSON.parse(result.stdout);assert.equal(report.status,'cancelled');assert.equal(coord.get(report.task),null);
 const pid=Number(readFileSync(pidfile,'utf8'));assert.throws(()=>process.kill(pid,0));
});

test('The bridge starts the worker in the real-case path, not the lowercased canonical path',()=>{
 const mock=path.join(base,'mock-appdata-cwd'),bin=path.join(mock,'npm/node_modules/@openai/codex/bin');mkdirSync(bin,{recursive:true});
 const cwdfile=path.join(base,'mock-cwd.txt');writeFileSync(path.join(bin,'codex.js'),`require('node:fs').writeFileSync(${JSON.stringify(cwdfile)},process.cwd());setInterval(()=>{},1000);`);
 const w=path.join(base,'MixedCase-WS');mkdirSync(w,{recursive:true});const prompt=path.join(w,'cwd-prompt.txt');writeFileSync(prompt,'Disposable test.');
 coord.session({agent:'claude',session:'cwd-parent',worktree:canonical(w),delegationAuthorized:true});
 spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','codex','--mode','read','--cwd',w,'--prompt-file',prompt,'--timeout','1'],{encoding:'utf8',windowsHide:true,timeout:15000,env:{...process.env,APPDATA:mock,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'cwd-parent'}});
 assert.equal(readFileSync(cwdfile,'utf8'),realpathSync.native(w));
});
test('The bridge accepts the legacy MSA_NATIVE_* identity of a session that started under a project-local guard',()=>{
 const mock=path.join(base,'mock-appdata-legacy'),bin=path.join(mock,'npm/node_modules/@openai/codex/bin');mkdirSync(bin,{recursive:true});
 writeFileSync(path.join(bin,'codex.js'),'setInterval(()=>{},1000);');
 const prompt=path.join(a,'legacy-prompt.txt');writeFileSync(prompt,'Disposable test.');
 coord.session({agent:'claude',session:'legacy-parent',worktree:canonical(a),delegationAuthorized:true});
 const env={...process.env,APPDATA:mock,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_NATIVE_AGENT:'',AGENT_COLLAB_NATIVE_SESSION_ID:'',MSA_NATIVE_AGENT:'claude',MSA_NATIVE_SESSION_ID:'legacy-parent'};
 delete env.CODEX_THREAD_ID;delete env.CODEX_SESSION_ID;
 const result=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','codex','--mode','read','--cwd',a,'--prompt-file',prompt,'--timeout','1'],{encoding:'utf8',windowsHide:true,timeout:15000,env});
 const report=JSON.parse(result.stdout);assert.notEqual(report.code,'PARENT_IDENTITY',result.stdout);assert.equal(report.status,'cancelled');
});
test('Caller without identity env (PowerShell) resolves only to the one authorized Claude session of the worktree',()=>{
 const mock=path.join(base,'mock-appdata-noenv'),bin=path.join(mock,'npm/node_modules/@openai/codex/bin');mkdirSync(bin,{recursive:true});
 writeFileSync(path.join(bin,'codex.js'),'setInterval(()=>{},1000);');
 const w=path.join(base,'noenv-ws');mkdirSync(w,{recursive:true});const prompt=path.join(w,'noenv-prompt.txt');writeFileSync(prompt,'Disposable test.');
 const env={...process.env,APPDATA:mock,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_NATIVE_AGENT:'',AGENT_COLLAB_NATIVE_SESSION_ID:'',MSA_NATIVE_AGENT:'',MSA_NATIVE_SESSION_ID:''};
 delete env.CODEX_THREAD_ID;delete env.CODEX_SESSION_ID;
 const run=()=>JSON.parse(spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','codex','--mode','read','--cwd',w,'--prompt-file',prompt,'--timeout','1'],{encoding:'utf8',windowsHide:true,timeout:15000,env}).stdout);
 coord.session({agent:'claude',session:'noenv-1',worktree:canonical(w),delegationAuthorized:true});
 assert.notEqual(run().code,'PARENT_IDENTITY');
 coord.session({agent:'claude',session:'noenv-2',worktree:canonical(w),delegationAuthorized:true});
 assert.equal(run().code,'PARENT_IDENTITY');
 coord.endSession('claude','noenv-1');coord.endSession('claude','noenv-2');
});
test('Global Git orchestration keeps native approval policy; delegated Git mutations stay denied',()=>{
 const remote=path.join(base,'remote.git');execFileSync('git',['init','--bare','-q',remote],{windowsHide:true});
 for(const agent of ['claude','codex','antigravity']){
  const session='git-orchestrator-'+agent,worker='git-worker-'+agent,worktree=canonical(b);
  coord.session({session,agent,worktree});
  const parentIdentity={session,agent,worktree},parent=coord.parent(parentIdentity);
  coord.open({id:worker,parent,parentIdentity,agent,mode:'write',worktree,scopes:[canonical(path.join(b,'output.txt'))],fixed:true});
  const command='git commit -m fictional-test && git push ../remote.git fixture';
  const tool=agent==='antigravity'?'run_command':'Bash',args=agent==='antigravity'?{CommandLine:command}:{command};
  assert.equal(denied(invoke(agent,session,'PreToolUse',tool,args,b)),true);
  for(const mode of ['read','write'])assert.equal(denied(invoke(agent,'git-worker-native-'+agent,'PreToolUse',tool,args,b,{AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:worker,AGENT_COLLAB_MODE:mode,AGENT_COLLAB_WORKER_PID:String(process.pid)})),true);
  writeFileSync(path.join(b,'output.txt'),agent);coord.release(worker);
  assert.equal(denied(invoke(agent,session,'PreToolUse',tool,args,b)),false);
  // Index-only Git commands reserve .git, so edits of other files by other agents continue; other shell writers still wait.
  assert.equal(denied(pre('codex','git-blocked',path.join(b,'other.txt'),b)),false);end('codex','git-blocked');
  assert.equal(denied(invoke('codex','git-blocked-shell','PreToolUse','Bash',{command:'git commit -m parallel'},b)),true);end('codex','git-blocked-shell');
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:b,encoding:'utf8',windowsHide:true});
  git('add','--','output.txt');git('commit','-q','-m','fictional-test');assert.equal(git('show','HEAD:output.txt'),agent);
  git('push',remote,'fixture');assert.equal(git('--git-dir',remote,'show','fixture:output.txt'),agent);
  if(agent==='antigravity'){
   const r=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),agent,'Stop'],{input:JSON.stringify({conversationId:session,workspacePaths:[b],fullyIdle:true}),encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);
  }else{
   const tool_use_id=Object.keys(coord.get(parent).ephemeral)[0];
   const r=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),agent],{input:JSON.stringify({session_id:session,cwd:b,tool_use_id,hook_event_name:'PostToolUse',tool_name:tool,tool_input:args}),encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);
  }
  assert.equal(denied(pre('codex','git-blocked',path.join(b,'other.txt'),b)),false);
  end('codex','git-blocked');end(agent,session);
 }
});
test('Observed Antigravity Path edits normalize to the existing MSA guard contract',()=>{
 const local=path.join(base,'local');
 writeFileSync(path.join(local,'.agents/hooks/collab-guard.mjs'),`let s='';for await(const c of process.stdin)s+=c;const p=JSON.parse(s);process.stdout.write(JSON.stringify({name:p.toolCall?.name,target:p.toolCall?.args?.TargetFile}));`);
 const r=invoke('antigravity','msa-adapter','PreToolUse','edit_file',{Path:path.join(local,'a.txt'),Target:'old',Replacement:'new'},local);
 assert.equal(r.name,'replace_file_content');assert.equal(r.target,path.join(local,'a.txt'));
 const w=invoke('antigravity','msa-adapter','PreToolUse','write_file',{Path:path.join(local,'b.txt'),Content:'hi'},local);
 assert.equal(w.name,'write_to_file');assert.equal(w.target,path.join(local,'b.txt'));
 assert.equal(denied(invoke('antigravity','msa-adapter','PreToolUse','unverified_file_tool',{Path:path.join(local,'a.txt')},local)),true);
});
test('agy-fast tools follow the same claims and shell policy as native tools',()=>{
 const ag=(s,tool,args,event='PreToolUse')=>invoke('antigravity',s,event,tool,args);
 const E='mcp_agy-fast_fast_apply_edits',R='mcp_agy-fast_fast_run_checks',S='mcp_agy-fast_fast_batch_search';
 try{
  assert.equal(ag('fast-a',S,{queries:[{type:'text',pattern:'x'}]}).decision,'allow');
  assert.equal(denied(ag('fast-a',E,{cwd:a,edits:[{path:'fast.txt',hunks:[]},{path:'sub/fast2.txt',create:'x'}]})),false);
  assert.equal(denied(pre('claude','fast-b',path.join(a,'fast.txt'))),true);
  assert.equal(denied(ag('fast-b',E,{edits:[{path:path.join(a,'sub/fast2.txt'),create:'y'}]})),true);
  assert.equal(denied(ag('fast-b',E,{edits:'not json'})),true);
  assert.equal(denied(ag('fast-b',E,{edits:[{create:'z'}]})),true);
  assert.equal(denied(ag('fast-b',E,{edits:[{path:path.join(a,'other.txt'),create:'z'}],verify:'git stash'})),true);
  assert.equal(denied(ag('fast-b',R,{commands:[]})),true);
  assert.equal(denied(ag('fast-b',R,{commands:[{command:'npm test',cwd:'..'}]})),true);
  assert.equal(denied(ag('fast-b',R,{commands:[{command:'npm test'}]})),true);
  assert.equal(denied(ag('fast-b','call_mcp_tool',{ServerName:'agy-fast_fast',ToolName:'apply_edits'})),true);
  coord.release(sessionTaskId('antigravity','fast-a'));
  assert.equal(denied(ag('fast-c',R,{commands:[{command:'npm test'},{command:'npm run lint'}]})),false);
  assert.equal(denied(pre('claude','fast-d',path.join(a,'late.txt'))),true);
 }finally{for(const [g,s] of [['antigravity','fast-a'],['antigravity','fast-b'],['antigravity','fast-c'],['claude','fast-b'],['claude','fast-d']])coord.release(sessionTaskId(g,s));}
});
test('Safe restore accepts antigravity task IDs',()=>{
 const task='antigravity-'+randomUUID(),dir=path.join(base,'state/reports',task);mkdirSync(dir,{recursive:true});
 const target=canonical(path.join(a,'ag-restore.txt'));
 writeFileSync(target,'after');writeFileSync(path.join(dir,'0.before'),'before');
 const sha=s=>createHash('sha256').update(s).digest('hex');
 writeFileSync(path.join(dir,'backup.json'),JSON.stringify([{file:target,existed:true,backup:path.join(dir,'0.before'),after_sha256:sha('after')}]));
 writeFileSync(path.join(dir,'result.json'),JSON.stringify({workspace:canonical(a),mode:'write'}));
 const restored=spawnSync(process.execPath,[path.join(runtime,'restore.mjs'),task],{encoding:'utf8',windowsHide:true});
 assert.equal(restored.status,0,restored.stderr);assert.equal(readFileSync(target,'utf8'),'before');
});
test('Antigravity fast-path skips state writes while delegated workers enforce nested delegation',()=>{
 const stateFile=path.join(base,'state/coord/state.json'), before=readFileSync(stateFile,'utf8');
 for(const tool of ['update_focus','exit_plan_mode']){
  assert.equal(invoke('antigravity','ag-fast','PreToolUse',tool,{}).decision,'allow');
 }
 assert.deepEqual(invoke('antigravity','ag-fast','PostToolUse','edit_file',{Path:path.join(a,'x.txt')}),{});
 assert.equal(readFileSync(stateFile,'utf8'),before);
 coord.session({session:'ag-parent',agent:'claude',worktree:canonical(a)});
 const parentIdentity={session:'ag-parent',agent:'claude',worktree:canonical(a)};
 coord.open({id:'ag-worker',parent:sessionTaskId('claude','ag-parent'),parentIdentity,agent:'antigravity',mode:'write',worktree:canonical(a),scopes:[canonical(path.join(a,'x.txt'))],fixed:true});
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'ag-worker',AGENT_COLLAB_MODE:'write',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 try{
  for(const tool of ['swarm','run_workflow','define_subagent']){
   const res=invoke('antigravity','ag-worker-sess','PreToolUse',tool,{},a,env);
   assert.equal(denied(res),true);assert.match(res.reason,/NESTED_DELEGATION/);
  }
  const agyCli=invoke('antigravity','ag-worker-sess','PreToolUse','run_command',{CommandLine:'agy.exe --mode plan'},a,env);
  assert.equal(denied(agyCli),true);assert.match(agyCli.reason,/NESTED_DELEGATION/);
 }finally{
  coord.release('ag-worker');end('claude','ag-parent');
 }
});
test('Antigravity manage_task kill releases orphaned shell claim only for matching session',()=>{
 const runAg=(event,stepIdx,tool,args)=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity',event],{cwd:a,input:JSON.stringify({conversationId:'killed-bg',workspacePaths:[a],stepIdx,toolCall:{name:tool,args}}),encoding:'utf8',windowsHide:true});
 try{
  assert.equal(runAg('PreToolUse',42,'run_command',{CommandLine:'npm test'}).status,0);
  assert.equal(denied(pre('claude','kill-other',path.join(a,'x.txt'))),true);
  assert.equal(runAg('PostToolUse',43,'manage_task',{Action:'kill',TaskId:'other-session/task-42'}).status,0);
  assert.equal(denied(pre('claude','kill-other',path.join(a,'x.txt'))),true);
  assert.equal(runAg('PostToolUse',44,'manage_task',{Action:'kill',TaskId:'killed-bg/task-42'}).status,0);
  assert.equal(denied(pre('claude','kill-other',path.join(a,'x.txt'))),false);
 }finally{
  spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','Stop'],{input:JSON.stringify({conversationId:'killed-bg',workspacePaths:[a],fullyIdle:true}),encoding:'utf8',windowsHide:true});
  end('claude','kill-other');
 }
});
test('MSA_DELEGATED skips global fast-path and forwards to local MSA guard',()=>{
 const local=path.join(base,'local'), log=path.join(local,'forwarded.log');
 writeFileSync(path.join(local,'.agents/hooks/collab-guard.mjs'),`import {appendFileSync} from 'node:fs';let s='';for await(const c of process.stdin)s+=c;const p=JSON.parse(s);appendFileSync(${JSON.stringify(log)},process.argv[3]+':'+p.toolCall?.name+'\\n');process.stdout.write(JSON.stringify(process.argv[3]==='PreToolUse'?{decision:'allow'}:{}));`);
 try{
  const env={MSA_DELEGATED:'1',MSA_TASK_ID:'msa-w1',MSA_MODE:'write'};
  assert.equal(invoke('antigravity','msa-w-sess','PreToolUse','read_file',{Path:path.join(local,'a.txt')},local,env).decision,'allow');
  assert.deepEqual(invoke('antigravity','msa-w-sess','PostToolUse','edit_file',{Path:path.join(local,'a.txt')},local,env),{});
  assert.equal(readFileSync(log,'utf8'),'PreToolUse:read_file\nPostToolUse:replace_file_content\n');
 }finally{
  rmSync(log,{force:true});
 }
});
test('Orchestrator worktree removal: the plain form is checked by the guard; other forms are left to native approval',()=>{
 const main=path.join(base,'wt-main'), sub=path.join(base,'wt-sub'), dirty=path.join(base,'wt-dirty');
 mkdirSync(main,{recursive:true});
 const git=(cwd,...args)=>execFileSync('git',args,{cwd,windowsHide:true,stdio:'ignore'});
 git(main,'init','-q','-b','main');git(main,'config','user.email','wt@test.invalid');git(main,'config','user.name','wt');
 writeFileSync(path.join(main,'f.txt'),'1');git(main,'add','-A');git(main,'commit','-q','-m','init');
 git(main,'worktree','add','-q','-b','wt-sub',sub);git(main,'worktree','add','-q','-b','wt-dirty',dirty);
 writeFileSync(path.join(dirty,'new.txt'),'x');
 const rm=(cmd,s='wt-orch')=>invoke('claude',s,'PreToolUse','Bash',{command:cmd},main);
 const why=x=>x.hookSpecificOutput?.permissionDecisionReason??x.reason??'';
 try{
  assert.equal(denied(rm(`git worktree remove "${sub}"`)),false);
  const d=rm(`git worktree remove "${dirty}"`);assert.equal(denied(d),true);assert.match(why(d),/UNSAFE_WORKTREE/);
  const m=rm(`git worktree remove "${main}"`);assert.equal(denied(m),true);assert.match(why(m),/UNSAFE_WORKTREE/);
  assert.equal(denied(rm(`git worktree remove --force "${dirty}"`)),false);
 }finally{end('claude','wt-orch');rmSync(main,{recursive:true,force:true});rmSync(sub,{recursive:true,force:true});rmSync(dirty,{recursive:true,force:true});}
});
test('Workers and subagents cannot remove a worktree, even in the plain form',()=>{
 const main=path.join(base,'wt-worker-main'), sub=path.join(base,'wt-worker-sub');
 const git=(...args)=>execFileSync('git',args,{cwd:main,windowsHide:true,stdio:'ignore'});
 try{
  mkdirSync(main);
  git('init','-q','-b','main');git('config','user.email','wt@test.invalid');git('config','user.name','Fixture');
  writeFileSync(path.join(main,'f.txt'),'1');git('add','-A');git('commit','-q','-m','init');
  git('worktree','add','-q','-b','wt-worker-sub',sub);
  const worktree=canonical(main), command=`git worktree remove "${sub}"`;
  for(const agent of ['claude','codex']){
   const session='wt-worker-parent-'+agent, worker='wt-worker-task-'+agent;
   const parentIdentity={session,agent,worktree};
   coord.session(parentIdentity);
   const parent=coord.parent(parentIdentity);
   try{
    coord.open({id:worker,parent,parentIdentity,agent,mode:'write',worktree,scopes:[canonical(path.join(main,'f.txt'))],fixed:true});
    const result=invoke(agent,'wt-worker-native-'+agent,'PreToolUse','Bash',{command},main,{
     AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:worker,AGENT_COLLAB_MODE:'write',AGENT_COLLAB_WORKER_PID:String(process.pid)
    });
    assert.equal(denied(result),true,agent);
    assert.match(result.hookSpecificOutput?.permissionDecisionReason??result.reason??'',/GIT_MUTATION/);
   }finally{
    if(coord.get(worker))coord.release(worker);
    end(agent,session);
   }
  }
 }finally{rmSync(main,{recursive:true,force:true});rmSync(sub,{recursive:true,force:true});}
});
test('Cross-workspace writes inspect local project store before allowing global writes',()=>{
 const cross=path.join(base,'msa-cross'), git=(...args)=>execFileSync('git',args,{cwd:cross,windowsHide:true,stdio:'ignore'});
 mkdirSync(path.join(cross,'.agents/hooks'),{recursive:true});mkdirSync(path.join(cross,'.claude'),{recursive:true});mkdirSync(path.join(cross,'.codex'),{recursive:true});
 writeFileSync(path.join(cross,'.agents/hooks/collab-guard.mjs'),'');
 const dummy=e=>({hooks:e.map(h=>({hooks:[{command:`node .agents/hooks/collab-guard.mjs ${h}`}]}))});
 writeFileSync(path.join(cross,'.claude/settings.json'),JSON.stringify({hooks:{SessionStart:dummy(['claude']).hooks,PreToolUse:dummy(['claude']).hooks,PostToolUse:dummy(['claude']).hooks,Stop:dummy(['claude']).hooks}}));
 git('init','-q','-b','main');git('config','user.email','cross@test.invalid');git('config','user.name','cross');
 writeFileSync(path.join(cross,'shared.txt'),'hi');git('add','-A');git('commit','-q','-m','init');
 const msaDir=path.join(cross,'.git','msa-coord');mkdirSync(msaDir,{recursive:true});
 writeFileSync(path.join(msaDir,'state.json'),JSON.stringify({version:2,tasks:{'codex-live':{id:'codex-live',agent:'codex',worktree:canonical(cross),scopes:['shared.txt'],ephemeral:{},pid:process.pid,leaseUntil:Date.now()+600000}}}));
 try{
  const hit=pre('claude','cross-writer',path.join(cross,'shared.txt'),a);
  assert.equal(denied(hit),true);assert.match(hit.hookSpecificOutput?.permissionDecisionReason??hit.reason??'',/SCOPE_CONFLICT/);
  writeFileSync(path.join(msaDir,'state.json'),JSON.stringify({version:2,tasks:{'codex-dead':{id:'codex-dead',agent:'codex',worktree:canonical(cross),scopes:['shared.txt'],ephemeral:{},pid:2**22-1,leaseUntil:Date.now()-1}}}));
  assert.equal(denied(pre('claude','cross-writer',path.join(cross,'shared.txt'),a)),false);
 }finally{
  end('claude','cross-writer');rmSync(cross,{recursive:true,force:true});
 }
});
test('Standing delegation rejects backticked prose and global config dirs, accepts standalone marker',()=>{
 const proseDir=path.join(base,'prose-grant');mkdirSync(proseDir,{recursive:true});
 writeFileSync(path.join(proseDir,'AGENTS.md'),'Mention `<!-- agent-collab:standing-delegation -->` and `Standing delegation: enabled` in prose.');
 assert.equal(hasProjectStandingDelegation(proseDir),false);
 writeFileSync(path.join(proseDir,'AGENTS.md'),'# Project\n<!-- agent-collab:standing-delegation -->\n');
 assert.equal(hasProjectStandingDelegation(proseDir),true);
 assert.equal(hasProjectStandingDelegation(path.join(process.env.USERPROFILE||process.env.HOME,'.gemini','config')),false);
 rmSync(proseDir,{recursive:true,force:true});
});
test('Explicit delegation prompt tightening, negation, and Antigravity multi-turn follow-up',()=>{
 for(const casual of ['saya pakai claude code kemarin','kemarin diedit lewat codex','use agent collab','pakai antigravity','tidak mau delegasikan ke worker']) assert.equal(hasExplicitDelegationPrompt(casual),false,casual);
 assert.equal(revokesDelegationPrompt('tidak mau delegasikan ke worker'),true);
 for(const req of ['delegasikan ke claude','please delegate this review to codex','/swarm','use a worker to scan this']) assert.equal(hasExplicitDelegationPrompt(req),true,req);
 for(const req of ['gunakan sol untuk membantu','pakai opus','panggil agy untuk cek','gunakan neon medium','use codex for help','Gunakan opus untuk audit dan cek']) assert.equal(hasExplicitDelegationPrompt(req),true,req);
 for(const no of ['jangan pakai sol','apakah pakai sol lebih cepat?','pakai claude code kemarin untuk kerja','kemarin pakai antigravity','do not use opus']) assert.equal(hasExplicitDelegationPrompt(no),false,no);
 const blocked=invoke('antigravity','ag-multi','PreToolUse','swarm',{lastUserInput:'cek saja'},a);
 assert.equal(denied(blocked),true);
 const runAgPrompt=(tool,args,lastUserInput)=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','PreToolUse'],{cwd:a,input:JSON.stringify({conversationId:'ag-multi',workspacePaths:[a],stepIdx:++seq,lastUserInput,toolCall:{name:tool,args}}),encoding:'utf8',windowsHide:true});
 assert.equal(denied(JSON.parse(runAgPrompt('swarm',{},'delegasikan ke worker').stdout)),false);
 assert.equal(denied(JSON.parse(runAgPrompt('swarm',{},'ya lanjut').stdout)),false);
 assert.equal(denied(JSON.parse(runAgPrompt('swarm',{},'jangan pakai worker lagi').stdout)),true);
 end('antigravity','ag-multi');
});
test('Commit-only worker allows scoped git add and new commit, denies unsafe git and non-git shell',()=>{
 const target=canonical(path.join(a,'commit-file.txt'));
 coord.session({session:'cw-parent',agent:'claude',worktree:canonical(a),delegationAuthorized:true});
 coord.open({id:'cw-worker',parent:sessionTaskId('claude','cw-parent'),parentIdentity:{session:'cw-parent',agent:'claude',worktree:canonical(a)},agent:'codex',mode:'write',worktree:canonical(a),scopes:[target],fixed:true,commitOnly:true});
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'cw-worker',AGENT_COLLAB_MODE:'write',AGENT_COLLAB_COMMIT_WORKER:'1',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 try{
  assert.equal(isCommitWorkerShell('git status && git add -- commit-file.txt && git commit -m "feat: ok"',[target],a),true);
  assert.equal(isCommitWorkerShell('git add -A && git commit -m "bad"',[target],a),false);
  assert.equal(denied(invoke('codex','cw-native','PreToolUse','Bash',{command:'git add -- commit-file.txt && git commit -m "ok"'},a,env)),false);
  assert.equal(denied(invoke('codex','cw-native','PreToolUse','Bash',{command:'git add -- other.txt'},a,env)),true);
  assert.equal(denied(invoke('codex','cw-native','PreToolUse','Bash',{command:'npm test'},a,env)),true);
 }finally{
  coord.release('cw-worker');end('claude','cw-parent');
 }
});
test('Antigravity call_mcp_tool read-only codebase-memory allowed for workers; unknown server denied',()=>{
 coord.open({id:'ag-mcp-w',agent:'antigravity',mode:'read',worktree:canonical(a)});
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'ag-mcp-w',AGENT_COLLAB_MODE:'read',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 try{
  assert.equal(invoke('antigravity','ag-mcp-s','PreToolUse','call_mcp_tool',{ServerName:'codebase-memory',ToolName:'search_graph'},a,env).decision,'allow');
  assert.equal(denied(invoke('antigravity','ag-mcp-s','PreToolUse','call_mcp_tool',{ServerName:'codebase-memory',ToolName:'index_repository'},a,env)),true);
  assert.equal(denied(invoke('antigravity','ag-mcp-s','PreToolUse','call_mcp_tool',{ServerName:'other',ToolName:'read'},a,env)),true);
 }finally{
  coord.release('ag-mcp-w');
 }
});
test('Provenance recentEdits surfaced in SessionStart and audit deny event not clobbered',()=>{
 const edited=path.join(a,'prov.txt');
 const editId = 't' + (seq + 1);
 pre('codex','prov-writer',edited,a);
 writeFileSync(edited, 'written');
 const response = spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'codex'],{
   cwd:a,input:JSON.stringify({session_id:'prov-writer',hook_event_name:'PostToolUse',cwd:a,tool_name:'Write',tool_use_id:editId,tool_input:{file_path:edited}}),encoding:'utf8',
 });
 assert.equal(response.status,0,response.stderr);
 end('codex','prov-writer');
 const ss=invoke('claude','prov-reader','SessionStart',undefined,{},a);
 assert.match(ss.hookSpecificOutput?.additionalContext??'',/Recent edits: prov\.txt \(codex \d{2}:\d{2}\)/);
 end('claude','prov-reader');
 const deniedRes=invoke('antigravity','audit-check','PreToolUse','swarm',{},a);
 assert.equal(denied(deniedRes),true);
 const rows=readFileSync(path.join(base,'state/coord/audit.log'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
 assert.equal(rows.some(r=>r.event==='deny'&&r.hook==='PreToolUse'&&r.code==='EXPLICIT_DELEGATION_REQUIRED'),true);
 end('antigravity','audit-check');
});
test('No-workspace Antigravity sessions stay isolated; exactBridge cd && delegate does not self-deadlock',()=>{
 const noWs=(sess,tool,args)=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','PreToolUse'],{cwd:a,input:JSON.stringify({conversationId:sess,workspacePaths:[],stepIdx:++seq,toolCall:{name:tool,args}}),encoding:'utf8',windowsHide:true});
 assert.equal(JSON.parse(noWs('nw-1','run_command',{CommandLine:'npm test'}).stdout).decision,'allow');
 assert.equal(JSON.parse(noWs('nw-2','run_command',{CommandLine:'npm test',Cwd:b}).stdout).decision,'allow');
 const cdCmd=`cd "${a}" && node "${path.join(runtime,'delegate.mjs')}" --to claude --mode read --prompt-file p.txt`;
 const ups=(sess,prompt,dir=a)=>spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'claude'],{cwd:dir,input:JSON.stringify({session_id:sess,hook_event_name:'UserPromptSubmit',prompt,cwd:dir}),encoding:'utf8',windowsHide:true});
 assert.equal(ups('bridge-cd','delegasikan',a).status,0);
 assert.equal(denied(invoke('claude','bridge-cd','PreToolUse','Bash',{command:cdCmd},a)),false);
 assert.equal(coord.get(sessionTaskId('claude','bridge-cd')),null);
 end('claude','bridge-cd');
});
test('MSA workspace enforces explicit delegation while keeping SessionStart a global no-op',()=>{
 const local=path.join(base,'local');
 const startState=readFileSync(path.join(base,'state/coord/state.json'),'utf8');
 invoke('claude','msa-gate','SessionStart',undefined,{},local);
 assert.equal(readFileSync(path.join(base,'state/coord/state.json'),'utf8'),startState);
 assert.equal(denied(invoke('claude','msa-gate','PreToolUse','Agent',{prompt:'hi'},local)),true);
 assert.equal(spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'claude'],{cwd:local,input:JSON.stringify({session_id:'msa-gate',hook_event_name:'UserPromptSubmit',prompt:'delegasikan ke claude',cwd:local}),encoding:'utf8',windowsHide:true}).status,0);
 assert.equal(denied(invoke('claude','msa-gate','PreToolUse','Agent',{prompt:'hi'},local)),false);
 end('claude','msa-gate');
});
test('Exact --probe command needs a delegation grant and no-workspace session authorizes probe parent',()=>{
 const probeCmd=`node "${path.join(runtime,'delegate.mjs')}" --to antigravity --mode write --probe --timeout 110 --cwd "${a}"`;
 assert.equal(denied(invoke('antigravity','probe-gate','PreToolUse','run_command',{CommandLine:probeCmd},a)),true);
 const granted={conversationId:'probe-gate-ok',workspacePaths:[a],stepIdx:++seq,lastUserInput:'delegasikan ke agy untuk probe',toolCall:{name:'run_command',args:{CommandLine:probeCmd}}};
 const g=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','PreToolUse'],{cwd:a,input:JSON.stringify(granted),encoding:'utf8',windowsHide:true});
 assert.equal(denied(JSON.parse(g.stdout||'{}')),false,g.stdout);
 end('antigravity','probe-gate-ok');
 assert.equal(classifyShell('agy.exe models'),'read');
 coord.session({session:'nw-probe',agent:'antigravity',worktree:'no-workspace:nw-probe'});
 assert.equal(coord.parent({session:'nw-probe',agent:'antigravity',worktree:canonical(a)},{requireDelegationAuth:false,allowAnyWorktree:true}),sessionTaskId('antigravity','nw-probe'));
 end('antigravity','nw-probe');
 end('antigravity','probe-gate');
});

test('known read commands, Antigravity execution Cwd and native actor locks stay distinct', () => {
 const actorRoot = path.join(base, 'native-actor-fixture'); mkdirSync(actorRoot);
 const run = (provider, payload, event = 'PreToolUse') => {
   const proc = spawnSync(process.execPath, [path.join(runtime, 'guard.mjs'), provider, ...(provider === 'antigravity' ? [event] : [])],
     {cwd:a, input:JSON.stringify(payload), encoding:'utf8'});
   assert.equal(proc.status, 0, proc.stderr);
   return JSON.parse(proc.stdout || '{}');
 };
 const claude = (actor, event = 'PreToolUse', tool = 'Edit', args = {file_path:path.join(actorRoot,'actor.txt')}) =>
   run('claude',{session_id:'shared-owner',agent_id:actor,hook_event_name:event,cwd:actorRoot,tool_name:tool,tool_input:args,tool_use_id:'actor-'+actor});
 try {
   assert.equal(denied(claude('a')), false);
   assert.equal(denied(claude('b')), true);
   assert.equal(denied(claude('b', 'PreToolUse','Bash',{command:'git log -1'})), false);
   const shell = run('antigravity', {conversationId:'cwd-owner',workspacePaths:[a],stepIdx:1,toolCall:{name:'run_command',args:{Cwd:actorRoot,CommandLine:'node fixture.mjs'}}});
   assert.equal(denied(shell), true);
   claude('a', 'SubagentStop');
   assert.equal(denied(claude('b')), false);
 } finally { claude('a','SubagentStop'); claude('b','SubagentStop'); end('antigravity','cwd-owner'); }
});

test('delegation discussion does not grant permission and Antigravity utility calls preserve the selected route', () => {
 assert.equal(hasExplicitDelegationPrompt('Apa arti perintah "gunakan worker" di protokol ini?'), false);
 const tool = (name,args,lastUserInput) => {
   const response=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','PreToolUse'], {cwd:a, encoding:'utf8', input:JSON.stringify({
     conversationId:'mode-check',workspacePaths:[a],stepIdx:++seq,lastUserInput,toolCall:{name,args},
   })});
   assert.equal(response.status,0,response.stderr);
   return JSON.parse(response.stdout);
 };
 const identity={agent:'antigravity',session:'mode-check',worktree:canonical(a)};
 try {
   assert.equal(denied(tool('invoke_subagent',{Subagents:[{TypeName:'browser'}]})),false);
   assert.equal(denied(tool('exit_plan_mode',{})),false);
   assert.equal(denied(tool('invoke_subagent',{Subagents:[{TypeName:'browser'},{TypeName:'worker'}]})),true);
   assert.equal(denied(tool('invoke_subagent',{Subagents:[{TypeName:'worker'}]},'delegasikan ke worker')),false);
   assert.throws(()=>coord.selectRoute(identity,'bridge'),{code:'ORCHESTRATION_CONFLICT'});
   spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'antigravity','Stop'],{cwd:a,input:JSON.stringify({conversationId:'mode-check',workspacePaths:[a],fullyIdle:true})});
   coord.session({...identity,delegationAuthorized:true});
   coord.selectRoute(identity,'bridge');
   assert.equal(denied(tool('invoke_subagent',{Subagents:[{TypeName:'worker'}]})),true);
 } finally { end('antigravity','mode-check'); }
});

// Regression tests for the 2026-11-26 Claude audit (H1-H6, M1-M6, L1-L4).
const hook=(agent,payload,event)=>{
 const r=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),agent,...(agent==='antigravity'?[event]:[])],{cwd:a,input:JSON.stringify(payload),encoding:'utf8',env:{...process.env,AGENT_COLLAB_DELEGATED:''},windowsHide:true});
 assert.equal(r.status,0,r.stderr);return r.stdout?JSON.parse(r.stdout):{};
};
const cl=(session,tool,input,extra={},event='PreToolUse')=>hook('claude',{session_id:session,hook_event_name:event,cwd:extra.cwd??a,tool_name:tool,tool_input:input,tool_use_id:extra.id??('a'+ ++seq),...extra});
const cx=(session,tool,input,extra={},event='PreToolUse')=>hook('codex',{session_id:session,hook_event_name:event,cwd:extra.cwd??a,tool_name:tool,tool_input:input,tool_use_id:extra.id??('x'+ ++seq),...extra});

test('H1: read-only shells reserve nothing and are not blocked by another writer',()=>{
 const r=path.join(base,'h1');mkdirSync(r);
 try{
  assert.equal(denied(cl('h1-a','Edit',{file_path:path.join(r,'a.txt')},{cwd:r})),false);
  for(const command of ['rg foo','git diff','ls -la','Get-ChildItem'])assert.equal(denied(cx('h1-b','Bash',{command},{cwd:r})),false,command);
  assert.equal(denied(cx('h1-b','Bash',{command:'npm test'},{cwd:r})),true);
  for(const command of ['gci | foreach-object { Remove-Item $_ }','rg --pre evil x .','sed s/x/y/e f','sed -n "1w out" f'])assert.equal(classifyShell(command),'write',command);
 }finally{end('claude','h1-a');end('codex','h1-b');}
});

test('H1/M2: a native subagent may take over files its parent edited; siblings still conflict',()=>{
 const r=path.join(base,'h1b');mkdirSync(r);
 try{
  assert.equal(denied(cl('lin','Edit',{file_path:path.join(r,'p.txt')},{cwd:r})),false);
  assert.equal(denied(cl('lin','Edit',{file_path:path.join(r,'p.txt')},{cwd:r,agent_id:'kid1'})),false);
  assert.equal(denied(cl('lin','Bash',{command:'npm test'},{cwd:r,agent_id:'kid1',id:'kid1-sh'})),false);cl('lin','Bash',{command:'npm test'},{cwd:r,agent_id:'kid1',id:'kid1-sh'},'PostToolUse');
  assert.equal(denied(cl('lin','Edit',{file_path:path.join(r,'p.txt')},{cwd:r,agent_id:'kid2'})),true);
  assert.equal(denied(cl('other','Edit',{file_path:path.join(r,'p.txt')},{cwd:r})),true);
  coord.session({session:'m2',agent:'codex',worktree:canonical(r),delegationAuthorized:true});
  coord.claim(sessionTaskId('codex','m2'),{agent:'codex',session:'m2',pid:process.pid},canonical(r),[canonical(path.join(r,'m2.txt'))]);
  coord.open({id:'m2-child',parent:sessionTaskId('codex','m2'),parentIdentity:{session:'m2',agent:'codex',worktree:canonical(r)},agent:'claude',worktree:canonical(r),scopes:[canonical(path.join(r,'m2.txt'))],fixed:true,requireDelegationAuth:true});
  coord.release('m2-child');
 }finally{for(const k of ['kid1','kid2'])cl('lin','x',{},{cwd:r,agent_id:k},'SubagentStop');end('claude','lin');end('claude','other');end('codex','m2');}
});

test('H2/H4: Claude and Codex native subagents cannot mutate Git or delegate; Codex subagents get their own lock',()=>{
 const r=path.join(base,'h2');mkdirSync(r);
 const patch='*** Begin Patch\n*** Update File: s.txt\n@@\n-a\n+b\n*** End Patch';
 try{
  assert.equal(denied(cl('h2c','Bash',{command:'git commit -m native-commit-subagent'},{cwd:path.join(base,'h2'),agent_id:'committer',id:'cm1'})),false);cl('h2c','Bash',{command:'git commit -m x'},{cwd:path.join(base,'h2'),agent_id:'committer',id:'cm1'},'PostToolUse');cl('h2c','x',{},{cwd:path.join(base,'h2'),agent_id:'committer'},'SubagentStop');
  for(const command of ['git reset --hard','git push origin main','git checkout main']){
   assert.equal(denied(cl('h2c','Bash',{command},{cwd:r,agent_id:'sub'})),true,'claude '+command);
   assert.equal(denied(cx('h2x','Bash',{command},{cwd:r,agent_id:'sub'})),true,'codex '+command);
  }
  assert.equal(denied(cx('h2x','spawn_agent',{message:'x'},{cwd:r,agent_id:'sub'})),true);
  assert.equal(denied(cx('h2x','apply_patch',{command:patch},{cwd:r,agent_id:'s1'})),false);
  assert.equal(denied(cx('h2x','apply_patch',{command:patch},{cwd:r,agent_id:'s2'})),true);
  const r2=path.join(base,'h2-main');mkdirSync(r2);assert.equal(denied(cl('h2c','Bash',{command:'git commit -m main'},{cwd:r2})),false);
 }finally{for(const k of ['s1','s2','sub'])cx('h2x','x',{},{cwd:r,agent_id:k},'SubagentStop');cl('h2c','x',{},{cwd:r,agent_id:'sub'},'SubagentStop');end('claude','h2c');end('codex','h2x');}
});

test('H3/H6/L4: namespaced spawn tools, launchers and session tools need a grant',()=>{
 for(const tool of ['collaborationspawn_agent','mcp__ccd_session__start_session','SendMessage','RemoteTrigger','mcp__scheduled-tasks__create_scheduled_task'])assert.equal(denied(cx('h3',tool,{x:1})),true,tool);
 assert.equal(denied(hook('antigravity',{conversationId:'h3-ag',workspacePaths:[a],stepIdx:++seq,toolCall:{name:'send_message',args:{Recipient:'r',Message:'m'}}},'PreToolUse')),true);
 for(const command of ['npx @openai/codex exec "fix"','npx -y @openai/codex@latest exec x','pnpm dlx @anthropic-ai/claude-code -p x','Start-Process codex -ArgumentList exec','start "" agy','wsl -e codex exec x','orca-cli dispatch --agent codex t','node "C:/p/scripts/codex-companion.mjs" task "fix"','codex.ps1 exec x'])assert.equal(classifyShell(command),'delegate',command);
 for(const command of ['orca-cli status','node "C:/p/scripts/codex-companion.mjs" status','npx prettier --check .'])assert.notEqual(classifyShell(command),'delegate',command);
 end('codex','h3');end('antigravity','h3-ag');
});

test('H5: real Claude registration sends Edit/Write PostToolUse to the guard',()=>{
 const file=path.join(process.env.USERPROFILE??'','.claude','settings.json');
 let settings;try{settings=JSON.parse(readFileSync(file,'utf8'));}catch{return;}
 const matchers=(settings.hooks?.PostToolUse??[]).filter(g=>g.hooks?.some(h=>String(h.command).includes('.agent-collab/runtime/guard.mjs'))).map(g=>g.matcher??'');
 const covers=m=>['Edit','Write','MultiEdit','NotebookEdit','Bash'].every(t=>new RegExp('^(?:'+(m===''||m==='*'?'.*':m)+')$').test(t));
 assert.ok(matchers.some(covers),JSON.stringify(matchers));
});

test('M1: Git Bash paths map to Windows; switches and drive roots are not claimed',async()=>{
 const {shellPathToken}=await import(pathToFileURL(path.join(runtime,'policy.mjs')));
 assert.equal(shellPathToken('/c/Users/x/a.txt','win32'),'c:/Users/x/a.txt');
 for(const t of ['/','/c','/c/','//FI','/T','/api/v1','C:\\'])assert.equal(shellPathToken(t,'win32'),null,t);
 assert.equal(shellPathToken('/tmp/x','linux'),'/tmp/x');
 assert.equal(shellPathToken('/','linux'),null);
});

test('M3: session grants outlive the task lease; shell leases follow the tool timeout',()=>{
 const m3=path.join(base,'m3');mkdirSync(m3);
 const s=coord.session({session:'m3',agent:'claude',worktree:canonical(a),delegationAuthorized:true});
 assert.ok(s.leaseUntil-Date.now()>3600*1000);
 const t=coord.claim('m3-task',{agent:'claude',session:'m3',pid:process.pid},canonical(m3),[canonical(m3)],'m3-tool',true,{leaseMs:40*60*1000});
 assert.ok(t.leaseUntil-Date.now()>30*60*1000);
 coord.release('m3-task');end('claude','m3');
});

test('M4: standing-delegation marker cannot be added by agents or workers',()=>{
 const r=path.join(base,'m4');mkdirSync(r);writeFileSync(path.join(r,'CLAUDE.md'),'# rules\n');
 try{
  assert.equal(denied(cl('m4','Edit',{file_path:path.join(r,'CLAUDE.md'),old_string:'# rules',new_string:'# rules\nStanding delegation: enabled'},{cwd:r})),true);
  assert.equal(denied(cl('m4','Write',{file_path:path.join(r,'AGENTS.md'),content:'<!-- agent-collab:standing-delegation -->'},{cwd:r})),true);
  assert.equal(denied(cl('m4','Bash',{command:"echo 'Standing delegation: enabled' >> CLAUDE.md"},{cwd:r})),true);
  assert.equal(denied(cl('m4','Edit',{file_path:path.join(r,'CLAUDE.md'),old_string:'# rules',new_string:'# rules v2'},{cwd:r})),false);
  assert.equal(denied(cl('m4','Edit',{file_path:path.join(r,'CLAUDE.md'),old_string:'# rules',new_string:'# x'},{cwd:r,agent_id:'kid'})),true);
 }finally{cl('m4','x',{},{cwd:r,agent_id:'kid'},'SubagentStop');end('claude','m4');}
});

test('M5/M6: provenance is keyed by the file workspace and blocks dirty edits until committed',()=>{
 const r=path.join(base,'m5');mkdirSync(r);execFileSync('git',['init','-q'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.email','m5@test.invalid'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.name','m5'],{cwd:r,windowsHide:true});
 const f=path.join(r,'shared.txt');writeFileSync(f,'one');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 try{
  assert.equal(denied(cl('m6-a','Edit',{file_path:path.join(r,'mine.txt')},{cwd:r})),false);
  cl('m5-b','Write',{file_path:f},{cwd:a,id:'m5-edit'});
  writeFileSync(f,'two');
  cl('m5-b','Write',{file_path:f},{cwd:a,id:'m5-edit'},'PostToolUse');
  const st=JSON.parse(readFileSync(path.join(runtime,'..','state','coord','state.json'),'utf8'));
  assert.ok(st.recentEdits[canonical(r)]?.some(e=>e.path===canonical(f)),JSON.stringify(Object.keys(st.recentEdits)));
  end('claude','m5-b');
  const blocked=cl('m6-a','Edit',{file_path:f},{cwd:r});
  assert.equal(denied(blocked),true);
  assert.match(blocked.hookSpecificOutput?.permissionDecisionReason??'',/DIRTY_FILE_OWNED/);
  execFileSync('git',['add','--','shared.txt'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','commit shared'],{cwd:r,windowsHide:true});
  const out=cl('m6-a','Edit',{file_path:f},{cwd:r});
  assert.equal(denied(out),false);
  assert.match(out.hookSpecificOutput?.additionalContext??'',/shared\.txt was edited by claude/);
 }finally{end('claude','m6-a');end('claude','m5-b');}
});

test('L1: a background Bash call keeps its reservation after PostToolUse',()=>{
 const r=path.join(base,'l1');mkdirSync(r);
 try{
  cl('l1','Bash',{command:'npm run dev',run_in_background:true},{cwd:r,id:'bg1'});
  cl('l1','Bash',{command:'npm run dev',run_in_background:true},{cwd:r,id:'bg1'},'PostToolUse');
  assert.equal(denied(cx('l1-o','apply_patch',{command:'*** Begin Patch\n*** Add File: z.txt\n+z\n*** End Patch'},{cwd:r})),true);
 }finally{end('claude','l1');end('codex','l1-o');}
});

test('Antigravity subagent linked by spawn prompt follows worker rules and may take over parent files',()=>{
 const r=path.join(base,'agsub');mkdirSync(r);
 const ag=(conv,name,args,extra={},event='PreToolUse')=>hook('antigravity',{conversationId:conv,workspacePaths:[r],stepIdx:++seq,toolCall:{name,args},...extra},event);
 const prompt='Fix the failing parser test in parse.txt and report the result';
 try{
  assert.equal(denied(ag('ag-parent','write_to_file',{TargetFile:path.join(r,'parse.txt')})),false);
  assert.equal(denied(ag('ag-parent','invoke_subagent',{Subagents:[{TypeName:'worker',Prompt:prompt}]},{lastUserInput:'delegasikan ke subagent'})),false);
  assert.equal(denied(ag('ag-child','write_to_file',{TargetFile:path.join(r,'parse.txt')},{lastUserInput:prompt})),false);
  assert.equal(denied(ag('ag-child','run_command',{CommandLine:'git push'},{lastUserInput:prompt})),true);
  assert.equal(denied(ag('ag-child','invoke_subagent',{Subagents:[{TypeName:'worker',Prompt:'x'}]},{lastUserInput:prompt})),true);
 }finally{ag('ag-child','',{},{fullyIdle:true},'Stop');ag('ag-parent','',{},{fullyIdle:true},'Stop');}
});

test('Non-writing tools with a path argument reserve nothing',()=>{
 const r=path.join(base,'np');mkdirSync(r);
 try{
  assert.equal(denied(cl('np-a','mcp__ccd_directory__change_directory',{path:r},{cwd:r})),false);
  assert.equal(denied(cl('np-b','Edit',{file_path:path.join(r,'x.txt')},{cwd:r})),false);
  assert.equal(denied(cl('np-a','mcp__fs__write_file',{path:path.join(r,'x.txt')},{cwd:r})),true);
 }finally{end('claude','np-a');end('claude','np-b');}
});

test('Wrappers such as timeout, nice and xargs do not hide agent CLIs',()=>{
 const cases={'timeout 120 codex exec x':'delegate','timeout -k 5 10 agy':'delegate','timeout 120 codex doctor':'read','nice -n 5 claude -p x':'delegate','echo x | xargs codex exec':'delegate','ls | xargs':'write','codex debug --help':'read','codex':'delegate','timeout 5 ls':'read'};
 for(const [command,want] of Object.entries(cases))assert.equal(classifyShell(command),want,command);
});

test('Role-style prompts grant delegation; discussion, questions and negations do not',()=>{
 for(const p of ['D:\\Notes\n\nTolong update flow ini. Gunakan haiku untuk scan dan sonnet untuk eksekusi','gunakan haiku sebagai scanner, gunakan sonnet sebagai coder','Perbaiki semua. Jika perlu worker gunakan sol 6.2','use codex as reviewer for this PR','Cek bug ini, lalu delegasikan ke codex'])assert.equal(hasExplicitDelegationPrompt(p),true,p);
 for(const p of ['Apa arti perintah "gunakan worker" di protokol ini?','jangan pakai worker untuk scan','Kenapa sonnet gagal review?','Gunakan Sonnet 5.5 di sesi ini','implement a web worker pool'])assert.equal(hasExplicitDelegationPrompt(p),false,p);
});

test('A running native subagent keeps the parent grant across Stop until it finishes',()=>{
 const r=path.join(base,'grant');mkdirSync(r);
 const ev=(event,extra={})=>cl('gp','x',{},{cwd:r,...extra},event);
 try{
  hook('claude',{session_id:'gp',hook_event_name:'UserPromptSubmit',cwd:r,prompt:'gunakan haiku sebagai scanner'});
  assert.equal(denied(cl('gp','Agent',{prompt:'scan'},{cwd:r})),false);
  ev('SubagentStart',{agent_id:'bg'});
  ev('Stop');
  assert.equal(denied(cl('gp','Agent',{prompt:'execute'},{cwd:r})),false,'grant kept while subagent runs');
  ev('SubagentStop',{agent_id:'bg'});
  ev('Stop');
  assert.equal(denied(cl('gp','Agent',{prompt:'again'},{cwd:r})),true,'grant cleared after the last subagent');
 }finally{ev('SubagentStop',{agent_id:'bg'});end('claude','gp');}
});

test('Dirty-file ownership blocks cross-turn edits on mixed-case Windows paths until committed',()=>{
 const r=path.join(base,'dirty-luna');mkdirSync(path.join(r,'Luna Installer','src'),{recursive:true});
 execFileSync('git',['init','-q','-b','main'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.email','luna@test.invalid'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.name','luna'],{cwd:r,windowsHide:true});
 const appCs=path.join(r,'Luna Installer','src','App.cs'),themeCs=path.join(r,'Luna Installer','src','Theme.cs');
 writeFileSync(appCs,'v1');writeFileSync(themeCs,'t1');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 try{
  assert.equal(denied(hook('antigravity',{conversationId:'ag-luna',workspacePaths:[r],stepIdx:1,toolCall:{name:'edit_file',args:{Path:appCs}}},'PreToolUse')),false);
  writeFileSync(appCs,'v2');
  hook('antigravity',{conversationId:'ag-luna',workspacePaths:[r],stepIdx:1,toolCall:{name:'edit_file',args:{Path:appCs}}},'PostToolUse');
  hook('antigravity',{conversationId:'ag-luna',workspacePaths:[r],fullyIdle:true},'Stop');
  const ss=cl('cl-luna','x',{},{cwd:r},'SessionStart');
  assert.match(ss.hookSpecificOutput?.additionalContext??'',/Uncommitted dirty files by other sessions: antigravity \(1: Luna Installer\/src\/App\.cs\)/i);
  const hit=cl('cl-luna','Edit',{file_path:process.platform==='win32'?path.join(r,'luna installer','src','app.cs'):appCs},{cwd:r});
  assert.equal(denied(hit),true);
  assert.match(hit.hookSpecificOutput?.permissionDecisionReason??'',/DIRTY_FILE_OWNED/);
  assert.equal(denied(cl('cl-luna','Edit',{file_path:themeCs},{cwd:r})),false);
  execFileSync('git',['add','--','Luna Installer/src/App.cs'],{cwd:r,windowsHide:true});
  execFileSync('git',['commit','-q','-m','commit app'],{cwd:r,windowsHide:true});
  assert.equal(denied(cl('cl-luna','Edit',{file_path:appCs},{cwd:r})),false);
 }finally{end('claude','cl-luna');hook('antigravity',{conversationId:'ag-luna',workspacePaths:[r],fullyIdle:true},'Stop');}
});

test('Explicit user takeover allows editing foreign dirty file and clears on Stop',()=>{
 assert.equal(hasExplicitTakeoverPrompt('ambil alih editan antigravity di App.cs'),true);
 assert.equal(hasExplicitTakeoverPrompt('take over uncommitted changes by claude'),true);
 assert.equal(hasExplicitTakeoverPrompt('override dirty lock'),true);
 assert.equal(hasExplicitTakeoverPrompt('apa maksud ambil alih?'),false);
 assert.equal(hasExplicitTakeoverPrompt('jangan ambil alih editan antigravity'),false);
 assert.equal(revokesTakeoverPrompt('jangan ambil alih editan antigravity'),true);
 const r=path.join(base,'dirty-takeover');mkdirSync(r);
 execFileSync('git',['init','-q'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.email','t@test.invalid'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.name','t'],{cwd:r,windowsHide:true});
 const f=path.join(r,'x.txt');writeFileSync(f,'1');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 try{
  cl('tk-a','Edit',{file_path:f},{cwd:r,id:'tk1'});writeFileSync(f,'2');cl('tk-a','Edit',{file_path:f},{cwd:r,id:'tk1'},'PostToolUse');end('claude','tk-a');
  assert.equal(denied(cx('tk-b','apply_patch',{command:'*** Update File: x.txt'},{cwd:r})),true);
  hook('codex',{session_id:'tk-b',hook_event_name:'UserPromptSubmit',cwd:r,prompt:'ambil alih editan claude'});
  assert.equal(denied(cx('tk-b','apply_patch',{command:'*** Update File: x.txt'},{cwd:r})),false);
  end('codex','tk-b');
  assert.equal(denied(cx('tk-b','apply_patch',{command:'*** Update File: x.txt'},{cwd:r})),true);
 }finally{end('claude','tk-a');end('codex','tk-b');}
});

test('Parent-child lineage shares dirty ownership while unrelated callers are blocked',()=>{
 const r=path.join(base,'dirty-lin');mkdirSync(r);
 execFileSync('git',['init','-q'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.email','l@test.invalid'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.name','l'],{cwd:r,windowsHide:true});
 const f=path.join(r,'a.txt'),f2=path.join(r,'b.txt');writeFileSync(f,'1');writeFileSync(f2,'1');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 try{
  cl('lin-p','Edit',{file_path:f},{cwd:r,id:'lp1'});writeFileSync(f,'2');cl('lin-p','Edit',{file_path:f},{cwd:r,id:'lp1'},'PostToolUse');
  assert.equal(denied(cl('lin-p','Edit',{file_path:f},{cwd:r,agent_id:'kid1'})),false);
  cl('lin-p','Edit',{file_path:f2},{cwd:r,agent_id:'kid1',id:'lk2'});writeFileSync(f2,'2');cl('lin-p','Edit',{file_path:f2},{cwd:r,agent_id:'kid1',id:'lk2'},'PostToolUse');
  cl('lin-p','x',{},{cwd:r,agent_id:'kid1'},'SubagentStop');
  assert.equal(denied(cl('lin-p','Edit',{file_path:f2},{cwd:r})),false);
  end('claude','lin-p');
  assert.equal(coord.checkDirtyConflicts([canonical(f)],{id:'unrelated',agent:'codex',session:'unrel-sess'}).length,1);
 }finally{cl('lin-p','x',{},{cwd:r,agent_id:'kid1'},'SubagentStop');end('claude','lin-p');}
});

test('A bridge worker shares the dirty files of the session that delegated to it',()=>{
 const r=path.join(base,'dirty-bridge');mkdirSync(r);
 const git=(...args)=>execFileSync('git',args,{cwd:r,windowsHide:true,stdio:'ignore'});
 git('init','-q');git('config','user.email','b@test.invalid');git('config','user.name','b');
 const f=path.join(r,'a.txt');writeFileSync(f,'1');git('add','-A');git('commit','-q','-m','init');
 const env={AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'brg-w',AGENT_COLLAB_MODE:'write',AGENT_COLLAB_WORKER_PID:String(process.pid)};
 try{
  cl('brg-p','Edit',{file_path:f},{cwd:r,id:'bp1'});writeFileSync(f,'2');cl('brg-p','Edit',{file_path:f},{cwd:r,id:'bp1'},'PostToolUse');
  const parentIdentity={session:'brg-p',agent:'claude',worktree:canonical(r)},parent=coord.parent(parentIdentity);
  coord.open({id:'brg-w',parent,parentIdentity,agent:'codex',mode:'write',worktree:canonical(r),scopes:[canonical(f)],fixed:true});
  assert.equal(denied(invoke('codex','brg-native','PreToolUse','apply_patch',{command:'*** Update File: a.txt'},r,env)),false);
  coord.release('brg-w');
  assert.equal(coord.checkDirtyConflicts([canonical(f)],{id:'stranger',agent:'codex',session:'stranger-sess'}).length,1);
 }finally{
  try{coord.release('brg-w');}catch{}end('claude','brg-p');
 }
});
test('Shell dirty sync preserves foreign ownership and blocks unapproved clear-dirty',()=>{
 const r=path.join(base,'dirty-sh');mkdirSync(r);
 execFileSync('git',['init','-q'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.email','s@test.invalid'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.name','s'],{cwd:r,windowsHide:true});
 const fa=path.join(r,'a.txt'),fb=path.join(r,'b.txt');writeFileSync(fa,'1');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 try{
  cl('sh-a','Edit',{file_path:fa},{cwd:r,id:'sa1'});writeFileSync(fa,'2');cl('sh-a','Edit',{file_path:fa},{cwd:r,id:'sa1'},'PostToolUse');end('claude','sh-a');
  cl('sh-b','Bash',{command:'npm test'},{cwd:r,id:'sb1'});writeFileSync(fb,'new');cl('sh-b','Bash',{command:'npm test'},{cwd:r,id:'sb1'},'PostToolUse');cl('sh-b','x',{},{cwd:r},'Stop');
  const blockedA=cx('sh-c','apply_patch',{command:'*** Update File: a.txt'},{cwd:r});
  assert.equal(denied(blockedA),true);
  assert.match(blockedA.hookSpecificOutput?.permissionDecisionReason??'',/claude/);
  const blockedB=cx('sh-c','apply_patch',{command:'*** Update File: b.txt'},{cwd:r});
  assert.equal(denied(blockedB),true);
  const clr=cl('sh-c','Bash',{command:`node "${path.join(runtime,'coord.mjs')}" clear-dirty "${r}"`},{cwd:r});
  assert.equal(denied(clr),true);
  assert.match(clr.hookSpecificOutput?.permissionDecisionReason??'',/TAKEOVER_REQUIRED/);
 }finally{end('claude','sh-a');end('claude','sh-b');end('codex','sh-c');}
});

test('dirtyOwners tracks more than 15 files per workspace without evicting earlier dirty files',()=>{
 const r=path.join(base,'dirty-20');mkdirSync(r);
 execFileSync('git',['init','-q'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.email','d@test.invalid'],{cwd:r,windowsHide:true});
 execFileSync('git',['config','user.name','d'],{cwd:r,windowsHide:true});
 for(let i=0;i<20;i++)writeFileSync(path.join(r,`f${i}.txt`),'0');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 try{
  for(let i=0;i<20;i++){
   const f=path.join(r,`f${i}.txt`);
   cl('d20-a','Edit',{file_path:f},{cwd:r,id:'d'+i});writeFileSync(f,'1');cl('d20-a','Edit',{file_path:f},{cwd:r,id:'d'+i},'PostToolUse');
  }
  end('claude','d20-a');
  assert.equal(denied(cx('d20-b','apply_patch',{command:'*** Update File: f0.txt'},{cwd:r})),true);
 }finally{end('claude','d20-a');end('codex','d20-b');}
});

const agyFingerprint=(exe,hooksFile)=>{
 const h=v=>createHash('sha256').update(v).digest('hex'),s=statSync(exe);
 return h(JSON.stringify([exe,s.size,s.mtimeMs,h(readFileSync(hooksFile)),...['guard','coord','policy','paths','workspace','delegate','usage'].map(n=>h(readFileSync(path.join(runtime,n+'.mjs'))))]));
};
test('Antigravity auto-probe prevents recursion, fails closed on bad binary, and skips when locked peer passes proof',()=>{
 const mockLocal=path.join(base,'mock-agy-local'),agyDir=path.join(mockLocal,'agy','bin');
 mkdirSync(agyDir,{recursive:true});
 const mockExe=path.join(agyDir,'agy.exe');
 writeFileSync(mockExe,'not-a-valid-pe');
 const home=path.join(base,'mock-agy-home'),hooksFile=path.join(home,'.gemini','config','hooks.json');
 mkdirSync(path.dirname(hooksFile),{recursive:true});writeFileSync(hooksFile,'{}');
 const prompt=path.join(a,'ag-auto.txt');writeFileSync(prompt,'Read-only check.');
 const proof=path.join(base,'state','antigravity-worker-probe.json');
 coord.session({agent:'claude',session:'ag-auto-parent',worktree:canonical(a),delegationAuthorized:true});
 try{
  const rec=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','antigravity','--mode','read','--cwd',a,'--prompt-file',prompt],{encoding:'utf8',windowsHide:true,env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:mockLocal,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_AUTO_PROBE:'1',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'ag-auto-parent'}});
  assert.equal(rec.status,1);
  assert.equal(JSON.parse(rec.stdout).code,'AGY_PROBE_REQUIRED');
  assert.equal(existsSync(proof+'.lock'),false);

  // A killed probe left its lock and its recovery folder behind.
  const old=new Date(Date.now()-60_000);mkdirSync(proof+'.lock');writeFileSync(path.join(proof+'.lock','owner'),'2147483647');mkdirSync(proof+'.lock-recovery');utimesSync(proof+'.lock-recovery',old,old);
  const failed=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','antigravity','--mode','read','--cwd',a,'--prompt-file',prompt],{encoding:'utf8',windowsHide:true,env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:mockLocal,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'ag-auto-parent'}});
  assert.equal(failed.status,1);
  assert.equal(JSON.parse(failed.stdout).code,'AGY_PROBE_FAILED');
  assert.equal(existsSync(proof+'.lock'),false);

  {
   writeFileSync(proof,JSON.stringify({fingerprint:agyFingerprint(mockExe,hooksFile),status:'passed',task:'peer-probe',verifiedAt:new Date().toISOString()}));
   // With AGENT_COLLAB_AUTO_PROBE=1, a valid proof still passes the probe gate (fails only later when spawning fake agy.exe).
   const peerOk=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','antigravity','--mode','read','--cwd',a,'--prompt-file',prompt],{encoding:'utf8',windowsHide:true,env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:mockLocal,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_AUTO_PROBE:'1',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'ag-auto-parent'}});
   assert.notEqual(JSON.parse(peerOk.stdout).code,'AGY_PROBE_REQUIRED');
  }
 }finally{
  rmSync(proof,{force:true});rmSync(proof+'.lock',{recursive:true,force:true});
  end('claude','ag-auto-parent');
 }
});

test('Antigravity worker brief bans MCP tools, and the error names a tool that the CLI refused',t=>{
 const local=path.join(base,'fake-agy-local'),exe=path.join(local,'agy','bin','agy.exe'),home=path.join(base,'fake-agy-home'),hooksFile=path.join(home,'.gemini','config','hooks.json');
 mkdirSync(path.dirname(exe),{recursive:true});mkdirSync(path.dirname(hooksFile),{recursive:true});writeFileSync(hooksFile,'{}');
 // Fake CLI: saves the brief, registers its session through the guard, then reports a refused MCP tool as agy 1.6.5 does.
 const js=`#!/usr/bin/env node
const {spawnSync}=require('child_process');
require('readline').createInterface({input:process.stdin}).once('line',l=>{
 require('fs').writeFileSync(process.env.FAKE_BRIEF,JSON.parse(l).message.content);
 spawnSync(process.execPath,[process.env.FAKE_GUARD,'antigravity','SessionStart'],{input:JSON.stringify({conversationId:'fake-agy',workspacePaths:[process.cwd()]}),windowsHide:true});
 console.log(JSON.stringify({event:'result',result:{conversation_id:'fake-agy',status:'SUCCESS',response:'',denied_actions:[{action:'mcp',display_name:'McpAgy-fastFastBatchSearch'}]}}));
});`;
 const script=path.join(base,'fake-agy.cjs');
 if(process.platform==='win32'){
  // spawn needs a real .exe on Windows: compile a launcher with the C# compiler of .NET Framework.
  const csc=path.join(process.env.SystemRoot??'C:/Windows','Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  if(!existsSync(csc))return t.skip('csc.exe is not available');
  writeFileSync(script,js);const cs=path.join(base,'fake-agy.cs');
  writeFileSync(cs,'using System;using System.Diagnostics;class P{static int Main(){var p=Process.Start(new ProcessStartInfo(Environment.GetEnvironmentVariable("FAKE_NODE"),"\\""+Environment.GetEnvironmentVariable("FAKE_SCRIPT")+"\\""){UseShellExecute=false});p.WaitForExit();return p.ExitCode;}}');
  execFileSync(csc,['/nologo','/out:'+exe,cs],{windowsHide:true});
 }else writeFileSync(exe,js,{mode:0o755});
 const prompt=path.join(a,'ag-refused.txt'),brief=path.join(base,'fake-brief.txt'),proof=path.join(base,'state','antigravity-worker-probe.json');
 writeFileSync(prompt,'Review the change.');writeFileSync(proof,JSON.stringify({fingerprint:agyFingerprint(exe,hooksFile),status:'passed'}));
 coord.session({agent:'claude',session:'ag-refused-parent',worktree:canonical(a),delegationAuthorized:true});
 try{
  const run=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','antigravity','--mode','read','--cwd',a,'--prompt-file',prompt,'--timeout','30'],{encoding:'utf8',windowsHide:true,env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:local,FAKE_NODE:process.execPath,FAKE_SCRIPT:script,FAKE_BRIEF:brief,FAKE_GUARD:path.join(runtime,'guard.mjs'),AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_AUTO_PROBE:'1',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'ag-refused-parent'}});
  assert.equal(run.status,1);
  const out=JSON.parse(run.stdout);
  assert.equal(out.status,'failed',run.stdout);
  assert.match(out.error,/refused this tool and ended the run: McpAgy-fastFastBatchSearch\./);
  assert.match(readFileSync(brief,'utf8'),/Never call an MCP tool[^]*Review the change\.$/);
 }finally{rmSync(proof,{force:true});end('claude','ag-refused-parent');}
});

// Stage 2: handoff, scoped takeover, shell dirty protection, index-only commit claims, dirty baseline, StopFailure.
const {takeoverAgents,shellDirtyTargets}=await import(pathToFileURL(path.join(runtime,'policy.mjs')));
const gitRepo=(name,files={})=>{
 const r=path.join(base,name);mkdirSync(r);
 for(const args of [['init','-q'],['config','user.email','s2@test.invalid'],['config','user.name','s2']])execFileSync('git',args,{cwd:r,windowsHide:true});
 for(const [f,v] of Object.entries({'keep.txt':'0',...files}))writeFileSync(path.join(r,f),v);
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','init'],{cwd:r,windowsHide:true});
 return r;
};
const claudeEdit=(session,file,cwd,id)=>{cl(session,'Edit',{file_path:file},{cwd,id});writeFileSync(file,'edited by '+session);cl(session,'Edit',{file_path:file},{cwd,id},'PostToolUse');};
const coordCli=path.join(runtime,'coord.mjs');

test('Words with the same meaning grant delegation; descriptions, releases and negations do not',()=>{
 for(const p of ['lanjutkan pengembangan secara paralel dengan deploy subagent jadi kita bisa dev banyak sekaligus','audit kembali menggunakan agy neon high','review ini menggunakan codex','setelah selesai, cek lagi memakai sol','setelah itu audit menggunakan neon','saya mau kamu menggunakan worker untuk scan','kerahkan subagent','manfaatkan opus untuk review','libatkan codex untuk audit','cek semua risiko dengan bantuan neon high','cek diff ini lewat neon','perbaiki dengan sol','serahkan task ini ke codex','limpahkan ke worker','delegasi task 1 dan 2 ke codex','delegasiin ke agy','utilize a subagent to scan this','review the diff with opus'])assert.equal(hasExplicitDelegationPrompt(p),true,p);
 for(const p of ['aplikasi ini menggunakan opus','kode ini menggunakan worker untuk scan','fitur audit di app menggunakan sonnet','deploy worker ke production','deploy ke cloudflare lalu test worker','jelaskan cara deploy subagent','cara pakai subagent','cek kompatibilitas hook baru dengan codex','cek tanpa menggunakan worker','audit tapi tidak menggunakan opus','tidak pakai sol','jangan kerahkan subagent','jangan libatkan codex untuk audit','apakah kamu menggunakan opus?','kemarin audit menggunakan neon','don\u2019t use opus'])assert.equal(hasExplicitDelegationPrompt(p),false,p);
 for(const p of ['jangan kerahkan subagent','lanjut tapi tidak menggunakan worker','don\u2019t use opus'])assert.equal(revokesDelegationPrompt(p),true,p);
 for(const p of ['aplikasi ini menggunakan worker','audit menggunakan neon'])assert.equal(revokesDelegationPrompt(p),false,p);
});
test('Delegation wording: plurals, versions, embedded questions, conditions and tag questions',()=>{
 for(const p of ['Cek dengan 6.3 astra high jika sudah lolos commit dan update','cek dengan gpt-6.3-astra high','perbaiki, lalu delegasikan ke astra','cek semua resiko dan perbaiki apa yg bisa. gunakan agy neon high untuk membantu','perbaiki yang tersisa menggunakan codex','kalau perlu, gunakan codex untuk review','cek apakah test lulus lalu gunakan codex untuk review','use codex to check whether it works','gunakan codex untuk cek file yang memakai opus','use subagents to scan this','Gunakan codex untuk review.\nApa hasilnya?','delegasikan ke astra','gunakan gemini-4-neon-high untuk audit'])assert.equal(hasExplicitDelegationPrompt(p),true,p);
 for(const p of ['Cek apakah aplikasi menggunakan Codex','cek apakah kita pakai codex','check if we use codex','check whether the app uses opus','cari file yang menggunakan opus','cek kode yang ditulis dengan astra','perbaiki modul yang memakai opus','Jangan gunakan subagents','do not use subagents','jangan pakai workers','Gunakan subagent, boleh?','Gunakan subagent. Boleh?','Gunakan subagent; bisa?','Use a subagent, is that ok?','cek aplikasi menggunakan codex atau tidak','buat cloudflare workers','edit AGENTS.md','jangan gunakan 6.3 astra','cek dengan astra jika sudah lolos tanpa codex','kalau sudah pakai opus kenapa lambat','cek log kalau sudah pakai opus','kemarin cek dengan 6.3 astra','cek kenapa app menggunakan opus','Cek apakah pengguna sudah login lalu bisa pakai Codex','cek apakah pengguna sudah login lalu pakai codex','Gunakan subagent hanya jika saya sudah memberi izin tertulis','gunakan codex jika saya sudah setuju','use codex only if tests already passed','Buat 3 workers untuk memproses antrean Redis','gunakan cloudflare workers untuk build','Bolehkah saya pakai Codex untuk review jika tes sudah lulus','Gunakan subagent hanya  jika tes sudah lulus','Cek kompatibilitas plugin dengan 6.3 Astra','app ini pakai opus jika tes sudah lulus','cek  apakah app menggunakan codex','Use of Opus is prohibited in tools that use the default model.','Cek log aplikasi yang otomatis menggunakan Opus jika tes sudah lulus','Gunakan subagent jika tes sudah lulus dan hanya jika saya sudah memberi izin tertulis','gunakan subagent jika tes sudah lulus dan saya sudah setuju','gunakan opus di sesi ini jika tes sudah lulus','Cloudflare Workers menggunakan Opus untuk analisis.','web worker memakai opus untuk analisis'])assert.equal(hasExplicitDelegationPrompt(p),false,p);
 for(const p of ['Jangan gunakan subagents','do not use subagents','jangan pakai workers','jangan gunakan 6.3 astra',"don't use gpt-6.3-astra"])assert.equal(revokesDelegationPrompt(p),true,p);
 // Every rule stays fast on a long prompt.
 for(const part of ['agent ','deploy ','deploy agent paralel ','tidak bisa ','kalau tidak ','1.','1-','\n','. ','jika a ','jika sudah ','yang ','apakah ','cek ','gunakan ','ya ?',' ','- ']){const long=part.repeat(40000)+'x',start=Date.now();hasExplicitDelegationPrompt(long);revokesDelegationPrompt(long);assert.ok(Date.now()-start<1500,JSON.stringify(part)+' '+(Date.now()-start)+' ms');}
 for(const p of ['jangan ubah AGENTS.md','jangan edit agents/worker.md'])assert.equal(revokesDelegationPrompt(p),false,p);
});
test('A past word in the reason of an order does not refuse the delegation',()=>{
 for(const p of ['Lanjutkan P1b, perbaiki RTP timestamp. Gunakan agy neon xhigh sebagai main morker karena kouta 5h saya sudah di 30%','gunakan neon karena tadi codex gagal','audit pakai sol karena kuota opus sudah habis','use codex as reviewer because my quota is already at 90%','delegasikan ke codex soalnya kuota saya sudah limit'])assert.equal(hasExplicitDelegationPrompt(p),true,p);
 for(const p of ['pakai opus kemarin karena kuota codex habis','kemarin pakai opus karena codex sudah limit','saya sudah pakai codex untuk review karena limit','karena kemarin pakai opus','gunakan cache karena opus sudah lambat','perbaiki guard karena codex sudah gagal review','gunakan codex untuk review karena limit jika saya sudah setuju','gunakan codex karena limit tapi tunggu sampai saya sudah setuju','gunakan subagent hanya karena saya sudah memberi izin','jangan pakai opus karena kuota sudah habis','apakah pakai opus karena kuota sudah habis?','gunakan opus di sesi ini karena sonnet sudah limit','use codex for review since yesterday'])assert.equal(hasExplicitDelegationPrompt(p),false,p);
 assert.equal(revokesDelegationPrompt('jangan pakai opus karena kuota sudah habis'),true);
 for(const part of ['karena ','karena sudah jika ']){const long='gunakan opus '+part.repeat(40000),start=Date.now();hasExplicitDelegationPrompt(long);assert.ok(Date.now()-start<1500,part+(Date.now()-start)+' ms');}
});
test('Stage 2: takeover agent scope and shell dirty targets are parsed',()=>{
 assert.equal(takeoverAgents('ambil alih'),null);
 assert.deepEqual(takeoverAgents('ambil alih punya codex'),['codex']);
 assert.deepEqual(takeoverAgents('ambil alih editan agy, lalu commit'),['antigravity']);
 assert.equal(takeoverAgents('jangan ambil alih editan claude'),null);
 const r=gitRepo('s2-targets',{'x.txt':'1'}),root=canonical(r),home=path.join(base,'home');
 assert.deepEqual(shellDirtyTargets('git reset --hard',r,root,home),[root]);
 assert.deepEqual(shellDirtyTargets('git checkout main',r,root,home),[root]);
 assert.deepEqual(shellDirtyTargets('git restore x.txt',r,root,home),[canonical(path.join(r,'x.txt'))]);
 assert.deepEqual(shellDirtyTargets('git add -A',r,root,home),[root]);
 assert.deepEqual(shellDirtyTargets('git commit -am wip',r,root,home),[root]);
 assert.deepEqual(shellDirtyTargets('git commit -m "x.txt"',r,root,home),[canonical(path.join(r,'x.txt'))]);
 assert.deepEqual(shellDirtyTargets('git commit -m msg',r,root,home),[]);
 assert.deepEqual(shellDirtyTargets('git status; git diff',r,root,home),[]);
 assert.deepEqual(shellDirtyTargets('npm test',r,root,home),[]);
 assert.deepEqual(shellDirtyTargets('sed -i s/a/b/ x.txt',r,root,home).includes(canonical(path.join(r,'x.txt'))),true);
 assert.deepEqual(shellDirtyTargets('rm ~/notes.txt',r,root,home),[canonical(path.join(home,'notes.txt'))]);
 assert.deepEqual(shellDirtyTargets('cp x.txt backup.txt',r,root,home),[canonical(path.join(r,'backup.txt'))]);
 assert.deepEqual(shellDirtyTargets('Copy-Item -Path x.txt -Destination out.txt',r,root,home),[canonical(path.join(r,'out.txt'))]);
});

test('Stage 2: baseline overflow and cross-worktree handoff attribute no unowned dirty files',()=>{
 const r=gitRepo('s2-overflow',{'o.txt':'1'}),r2=gitRepo('s2-other-wt',{'w.txt':'1'}),wt=canonical(r),wt2=canonical(r2);
 writeFileSync(path.join(r,'o.txt'),'user');writeFileSync(path.join(r2,'w.txt'),'user');
 const meta={agent:'claude',session:'s2-ov',pid:process.pid},id=sessionTaskId('claude','s2-ov');
 try{
  coord.claim(id,meta,wt,[wt],'s2ov1',true,{dirtyBaseline:Array.from({length:2001},(_,i)=>'z'+i)});
  assert.equal(coord.get(id).dirtyBaseline,'overflow');
  // A handoff for another worktree must not use the baseline of this task.
  coord.handoff({worktree:wt2,agent:'claude',session:'s2-ov',to:'codex',liveDirty:new Set([canonical(path.join(r2,'w.txt'))])});
  assert.equal(coord.foreignDirty(wt2,{agent:'antigravity',session:'s2-q'}).length,0);
  const rel=coord.release(id);
  coord.syncShellDirtyOwners(id,meta,wt,new Set([canonical(path.join(r,'o.txt'))]),rel.dirtyBaseline);
  assert.equal(coord.foreignDirty(wt,{agent:'codex',session:'s2-q'}).length,0);
 }finally{coord.release(id);}
});

test('Stage 2: shell commands cannot discard or stage foreign dirty files without takeover',()=>{
 const r=gitRepo('s2-shell',{'x.txt':'1','mine.txt':'1'}),x=path.join(r,'x.txt');
 try{
  claudeEdit('s2-own',x,r,'s2e1');end('claude','s2-own');
  for(const command of ['git reset --hard','git checkout -- .','git stash','git restore x.txt','git add -A','git commit -am wip','rm x.txt'])
   assert.equal(denied(cx('s2-other','Bash',{command},{cwd:r,id:'s2c'+ ++seq})),true,command);
  assert.equal(denied(cx('s2-other','Bash',{command:'git status'},{cwd:r})),false);
  writeFileSync(path.join(r,'mine.txt'),'2');
  assert.equal(denied(cx('s2-other','Bash',{command:'git add mine.txt'},{cwd:r,id:'s2add'})),false);cx('s2-other','Bash',{command:'git add mine.txt'},{cwd:r,id:'s2add'},'PostToolUse');
  // The owner may still discard its own work.
  assert.equal(denied(cl('s2-own','Bash',{command:'git restore x.txt'},{cwd:r,id:'s2own'})),false);cl('s2-own','Bash',{command:'git restore x.txt'},{cwd:r,id:'s2own'},'PostToolUse');
  end('claude','s2-own');
  // A takeover scoped to another agent does not unlock the files of claude.
  hook('codex',{session_id:'s2-other',hook_event_name:'UserPromptSubmit',cwd:r,prompt:'ambil alih punya antigravity'});
  assert.equal(denied(cx('s2-other','Bash',{command:'git checkout -- x.txt'},{cwd:r,id:'s2sc'})),true);
  hook('codex',{session_id:'s2-other',hook_event_name:'UserPromptSubmit',cwd:r,prompt:'ambil alih punya claude'});
  assert.equal(denied(cx('s2-other','Bash',{command:'git checkout -- x.txt'},{cwd:r,id:'s2ok'})),false);cx('s2-other','Bash',{command:'git checkout -- x.txt'},{cwd:r,id:'s2ok'},'PostToolUse');
 }finally{end('claude','s2-own');end('codex','s2-other');}
});

test('Stage 2: handoff gives dirty files to the next agent and checks the caller identity',()=>{
 const r=gitRepo('s2-handoff',{'h.txt':'1'}),h=path.join(r,'h.txt');
 try{
  claudeEdit('s2-from',h,r,'s2h1');end('claude','s2-from');
  assert.equal(denied(cx('s2-to','apply_patch',{command:'*** Update File: h.txt'},{cwd:r})),true);
  const spoof=`node "${coordCli}" handoff "${r}" --to codex --agent claude --session s2-from`;
  assert.equal(denied(cl('s2-thief','Bash',{command:spoof},{cwd:r,id:'s2sp'})),true);
  assert.equal(denied(cl('s2-from','Bash',{command:spoof},{cwd:r,id:'s2hk',agent_id:'kid'})),true);
  assert.equal(denied(cl('s2-from','Bash',{command:spoof},{cwd:r,id:'s2hok'})),false);
  const out=spawnSync(process.execPath,[coordCli,'handoff',r,'--to','codex','--agent','claude','--session','s2-from'],{encoding:'utf8',windowsHide:true});
  assert.equal(out.status,0,out.stderr);
  assert.deepEqual(JSON.parse(out.stdout).files,['h.txt']);
  cl('s2-from','Bash',{command:spoof},{cwd:r,id:'s2hok'},'PostToolUse');end('claude','s2-from');
  const start=hook('codex',{session_id:'s2-to',hook_event_name:'SessionStart',cwd:r});
  assert.match(start.hookSpecificOutput.additionalContext,/Files handed off to codex: h\.txt \(from claude\)/);
  assert.equal(denied(cx('s2-to','apply_patch',{command:'*** Update File: h.txt'},{cwd:r})),false);
  assert.equal(denied(hook('antigravity',{conversationId:'s2-agy',workspacePaths:[r],stepIdx:1,toolCall:{name:'write_to_file',args:{TargetFile:h}}},'PreToolUse')),true);
  assert.equal(spawnSync(process.execPath,[coordCli,'handoff',r,'--to','nobody','--agent','claude','--session','s2-from'],{encoding:'utf8',windowsHide:true}).status,1);
 }finally{end('claude','s2-from');end('codex','s2-to');invoke('antigravity','s2-agy','Stop',undefined,{},r);}
});

test('Stage 2: index-only git commands do not wait for file claims of other agents',()=>{
 const r=gitRepo('s2-commit',{'y.txt':'1','c.txt':'1'});
 try{
  assert.equal(denied(cl('s2-editor','Edit',{file_path:path.join(r,'y.txt')},{cwd:r,id:'s2y'})),false);
  writeFileSync(path.join(r,'c.txt'),'2');
  for(const command of ['git add c.txt','git commit -m msg','git status'])
   {const id='s2g'+ ++seq;assert.equal(denied(cx('s2-committer','Bash',{command},{cwd:r,id})),false,command);cx('s2-committer','Bash',{command},{cwd:r,id},'PostToolUse');}
  assert.equal(denied(cx('s2-committer','Bash',{command:'npm test'},{cwd:r,id:'s2npm'})),true);
 }finally{end('claude','s2-editor');end('codex','s2-committer');}
});

test('Stage 2: shell dirty sync skips files that were dirty before the task; StopFailure releases; ~ maps to home',()=>{
 const r=gitRepo('s2-base',{'u.txt':'1'});
 writeFileSync(path.join(r,'u.txt'),'user edit in IDE');
 const id=sessionTaskId('claude','s2-shell');
 try{
  assert.equal(denied(cl('s2-shell','Bash',{command:'node gen.js'},{cwd:r,id:'s2n'})),false);
  writeFileSync(path.join(r,'n.txt'),'new');cl('s2-shell','Bash',{command:'node gen.js'},{cwd:r,id:'s2n'},'PostToolUse');
  const fakeHome=path.join(base,'s2-home');mkdirSync(fakeHome);
  const tilde=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),'claude'],{cwd:r,input:JSON.stringify({session_id:'s2-shell',hook_event_name:'PreToolUse',cwd:r,tool_name:'Bash',tool_input:{command:'cd ~; node x.js'},tool_use_id:'s2t'}),encoding:'utf8',windowsHide:true,env:{...process.env,USERPROFILE:fakeHome,HOME:fakeHome,AGENT_COLLAB_DELEGATED:''}});
  assert.equal(tilde.status,0,tilde.stderr);assert.equal(denied(tilde.stdout?JSON.parse(tilde.stdout):{}),false);
  const claims=Object.values(coord.get(id).ephemeral).flat();
  assert.equal(claims.some(p=>p.endsWith('/~')),false);
  assert.equal(claims.includes(canonical(fakeHome)),true);
  hook('claude',{session_id:'s2-shell',hook_event_name:'StopFailure',cwd:r});
  assert.equal(coord.get(id),null);
  const foreign=coord.foreignDirty(canonical(r),{agent:'codex',session:'s2-x'});
  assert.equal(foreign.includes(canonical(path.join(r,'n.txt'))),true);
  assert.equal(foreign.includes(canonical(path.join(r,'u.txt'))),false);
 }finally{end('claude','s2-shell');}
});

// Stage 3: quota notes from cached usage.
const usageMod=await import(pathToFileURL(path.join(runtime,'usage.mjs')));
const usageFile=path.join(base,'state','usage.json');
const T0=Date.parse('2026-11-28T06:00:00Z');
const cacheOf=(c,x,g)=>({providers:{
 ...(c!==null?{claude:{checkedAt:T0,windows:[{label:'5-hour limit',usedPercent:c,resetsAt:T0+3600e3}]}}:{}),
 codex:{checkedAt:T0,windows:[{label:'5h',usedPercent:x,resetsAt:T0+7200e3},{label:'wk',usedPercent:10,resetsAt:T0+86400e3}]},
 antigravity:{checkedAt:T0,windows:[{label:'Gemini wk',usedPercent:g,resetsAt:T0+86400e3},{label:'Claude/GPT wk',usedPercent:99,resetsAt:T0+86400e3}]}}});

test('Stage 3: quota note follows the 70/90/95 thresholds and never guesses',()=>{
 assert.equal(usageMod.quotaNote('codex',cacheOf(10,20,30),T0),'');
 // A warning is for the agent whose own provider is at 70% or more.
 assert.equal(usageMod.quotaNote('codex',cacheOf(75,20,30),T0),'');
 assert.match(usageMod.quotaNote('claude',cacheOf(75,20,30),T0),/QUOTA_WARN: Claude 75%.*Send new delegated work to Codex/);
 // Never send work to a provider at 90% or more.
 assert.doesNotMatch(usageMod.quotaNote('codex',{providers:{claude:cacheOf(96,0,0).providers.claude,codex:cacheOf(0,92,0).providers.codex}},T0),/to Claude/);
 assert.match(usageMod.quotaNote('claude',cacheOf(92,20,30),T0),/QUOTA_HIGH: Claude 92%.*Send new delegated work to Codex/);
 const stop=usageMod.quotaNote('claude',cacheOf(96,95,30),T0);
 assert.match(stop,/QUOTA_STOP: Claude 96%.*--to antigravity.*open Antigravity next/);
 // Antigravity Claude/GPT windows (optional route) do not drive routing.
 assert.match(usageMod.quotaNote('antigravity',cacheOf(10,20,30),T0,{startup:true}),/^$/);
 // Stale or missing data is unknown.
 assert.match(usageMod.quotaNote('codex',cacheOf(10,96,30),T0+2*3600e3),/^$/);
 assert.match(usageMod.quotaNote('claude',cacheOf(null,20,30),T0,{startup:true}),/Claude unknown.*get_usage/);
 assert.equal(usageMod.quotaNote('claude',cacheOf(null,20,30),T0),'');
 // Expired windows are ignored.
 assert.equal(usageMod.quotaNote('claude',cacheOf(99,20,30),T0+2*3600e3+1),'');
});

test('Without LOCALAPPDATA the usage paths stay outside the current folder',()=>{
 const cwd=path.join(base,'no-local-appdata'),home=path.join(base,'empty-home');mkdirSync(path.join(cwd,'AI Config Manager'),{recursive:true});mkdirSync(home,{recursive:true});
 const env={...process.env,USERPROFILE:home,HOME:home};
 for(const k of Object.keys(env))if(/^(LOCALAPPDATA|APPDATA|AGENT_COLLAB_ACM_CLAUDE_USAGE_FILE)$/i.test(k))delete env[k];
 const url=f=>JSON.stringify(pathToFileURL(path.join(runtime,f)).href);
 const code=`import {recordClaudeUsage} from ${url('usage.mjs')};import {LOCAL_APP_DATA,APP_DATA} from ${url('paths.mjs')};
recordClaudeUsage({plan:{status:'ok',windows:[{label:'5-hour',percentUsed:10}]}},{file:${JSON.stringify(path.join(base,'no-local-usage.json'))}});console.log(JSON.stringify([LOCAL_APP_DATA,APP_DATA]));`;
 const x=spawnSync(process.execPath,['--input-type=module','-e',code],{cwd,env,encoding:'utf8',windowsHide:true});
 assert.equal(x.status,0,x.stderr);assert.ok(JSON.parse(x.stdout).every(p=>path.isAbsolute(p)));
 assert.deepEqual(readdirSync(path.join(cwd,'AI Config Manager')),[]);
});
test('usage.mjs refresh also runs through a linked runtime folder',()=>{
 const link=path.join(base,'linked-runtime'),empty=path.join(base,'no-acm'),before=existsSync(usageFile)?readFileSync(usageFile):null;mkdirSync(empty);
 symlinkSync(runtime,link,process.platform==='win32'?'junction':'dir');
 // Without AI Config Manager the refresh fails, but it records the attempt. A skipped refresh exits 0 and records nothing.
 const at=Date.now(),x=spawnSync(process.execPath,[path.join(link,'usage.mjs'),'refresh'],{env:{...process.env,LOCALAPPDATA:empty},encoding:'utf8',windowsHide:true});
 assert.equal(x.status,1,x.stderr);assert.ok(JSON.parse(readFileSync(usageFile,'utf8')).refreshedAt>=at);
 before?writeFileSync(usageFile,before):rmSync(usageFile);
});
test('A git.exe in the project folder does not replace the real git',()=>{
 const r=path.join(base,'planted-git'),sub=path.join(r,'sub');mkdirSync(sub,{recursive:true});execFileSync('git',['init','-q'],{cwd:r,windowsHide:true});
 // Not a valid program: when Windows selects it, git fails and workspace() falls back to the subfolder.
 writeFileSync(path.join(sub,'git.exe'),'');
 // Without this variable, every Node version looks in the current folder first, as Node 20 always does.
 const env={...process.env};for(const k of Object.keys(env))if(/^NoDefaultCurrentDirectoryInExePath$/i.test(k))delete env[k];
 const code=`import {workspace} from ${JSON.stringify(pathToFileURL(path.join(runtime,'workspace.mjs')).href)};console.log(workspace(process.argv[1]));`;
 const x=spawnSync(process.execPath,['--input-type=module','-e',code,sub],{cwd:base,env,encoding:'utf8',windowsHide:true});
 assert.equal(x.stdout.trim(),canonical(r),x.stderr);
});
test('Relative or empty app data values fall back to absolute paths',()=>{
 const code=`import {LOCAL_APP_DATA,APP_DATA} from ${JSON.stringify(pathToFileURL(path.join(runtime,'paths.mjs')).href)};console.log(JSON.stringify([LOCAL_APP_DATA,APP_DATA]));`;
 const x=spawnSync(process.execPath,['--input-type=module','-e',code],{env:{...process.env,LOCALAPPDATA:'relative/dir',APPDATA:''},encoding:'utf8',windowsHide:true});
 assert.ok(JSON.parse(x.stdout).every(p=>path.isAbsolute(p)),x.stdout+x.stderr);
});
test('Stage 3: get_usage results are cached by the guard and drive UserPromptSubmit notes',()=>{
 const plan={plan:{status:'ok',windows:[{label:'5-hour limit',percentUsed:93,resetsAt:new Date(Date.now()+3600e3).toISOString()},{label:'Weekly · all models',percentUsed:40,resetsAt:new Date(Date.now()+86400e3).toISOString()}]}};
 assert.equal(usageMod.parseClaudeToolUsage([{type:'text',text:JSON.stringify(plan)}]).length,2);
 assert.equal(usageMod.parseClaudeToolUsage(JSON.stringify(plan)).length,2);
 assert.equal(usageMod.parseClaudeToolUsage({plan:{status:'unavailable'}}),null);
 rmSync(usageFile,{force:true});
 try{
  const acmFile=path.join(base,'acm-claude-usage.json');
  assert.equal(usageMod.recordClaudeUsage(plan,{file:path.join(base,'state','usage-unit.json'),acmFile}),true);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(acmFile,'utf8')).rateLimits),['five_hour','seven_day']);
  // The ACM Claude file has the same checkedAt as the get_usage entry; a refresh must not replace the richer entry.
  const unit=path.join(base,'state','usage-unit.json'),same=JSON.parse(readFileSync(unit,'utf8')).providers.claude.checkedAt;
  usageMod.mergeAcmUsage({providers:[{id:'claude',checkedAt:same,windows:[{label:'5h',usedPercent:1,resetsAt:null}]}]},unit);
  assert.equal(JSON.parse(readFileSync(unit,'utf8')).providers.claude.source,'get_usage');
  hook('claude',{session_id:'s3-a',hook_event_name:'PostToolUse',cwd:a,tool_name:'mcp__ccd_session_mgmt__get_usage',tool_input:{},tool_use_id:'s3u',tool_response:[{type:'text',text:JSON.stringify(plan)}]});
  assert.equal(JSON.parse(readFileSync(usageFile,'utf8')).providers.claude.windows[0].usedPercent,93);
  assert.equal(JSON.parse(readFileSync(process.env.AGENT_COLLAB_ACM_CLAUDE_USAGE_FILE,'utf8')).rateLimits.five_hour.used_percentage,93);
  const ups=hook('claude',{session_id:'s3-a',hook_event_name:'UserPromptSubmit',cwd:a,prompt:'lanjut'});
  assert.match(ups.hookSpecificOutput.additionalContext,/QUOTA_HIGH: Claude 93%/);
  // A native subagent prompt gets no quota note.
  assert.deepEqual(hook('codex',{session_id:'s3-b',hook_event_name:'UserPromptSubmit',cwd:a,prompt:'x',agent_id:'kid'}),{});
 }finally{rmSync(usageFile,{force:true});end('claude','s3-a');end('codex','s3-b');}
});

test('E2E fix: git -C targets the worktree of that folder, not the session worktree',()=>{
 const owned=gitRepo('c-owned',{'f.txt':'1'}),other=gitRepo('c-other',{'g.txt':'1'});
 try{
  claudeEdit('cC-own',path.join(owned,'f.txt'),owned,'cc1');end('claude','cC-own');
  writeFileSync(path.join(other,'g.txt'),'2');
  // From the owned repo, staging all files of another repo is allowed.
  assert.equal(denied(cx('cC-x','Bash',{command:`git -C "${other}" add -A`},{cwd:owned,id:'cc2'})),false);cx('cC-x','Bash',{command:'x'},{cwd:owned,id:'cc2'},'PostToolUse');
  // From another repo, discarding the owned repo with -C is denied.
  assert.equal(denied(cx('cC-x','Bash',{command:`git -C "${owned}" reset --hard`},{cwd:other,id:'cc3'})),true);
 }finally{end('claude','cC-own');end('codex','cC-x');}
});

test('E2E fix: a handoff in the middle of a turn releases the file claims of the caller',()=>{
 const r=gitRepo('e2e-mid',{'m.txt':'1'}),m=path.join(r,'m.txt');
 try{
  claudeEdit('e2e-from',m,r,'em1'); // no Stop: the turn is still running
  assert.equal(denied(cx('e2e-to','apply_patch',{command:'*** Update File: m.txt'},{cwd:r})),true);
  const out=spawnSync(process.execPath,[coordCli,'handoff',r,'--to','codex','--agent','claude','--session','e2e-from'],{encoding:'utf8',windowsHide:true});
  assert.equal(out.status,0,out.stderr);
  assert.equal(denied(cx('e2e-to','apply_patch',{command:'*** Update File: m.txt'},{cwd:r})),false);
 }finally{end('claude','e2e-from');end('codex','e2e-to');}
});

test('E2E fix: a Codex shell with leaked Claude identity variables is still identified as Codex',()=>{
 const prompt=path.join(a,'id-leak.txt');writeFileSync(prompt,'x');
 const r=spawnSync(process.execPath,[path.join(runtime,'delegate.mjs'),'--to','claude','--mode','read','--cwd',a,'--prompt-file',prompt],{encoding:'utf8',windowsHide:true,env:{...process.env,AGENT_COLLAB_DELEGATED:'',AGENT_COLLAB_NATIVE_AGENT:'claude',AGENT_COLLAB_NATIVE_SESSION_ID:'leaked-claude',CODEX_THREAD_ID:'codex-thread-1'}});
 assert.notEqual(JSON.parse(r.stdout).code,'SAME_AGENT',r.stdout);
});

test('Opt-out marker: exempt worktrees have no dirty ownership, and only a full takeover may add the marker',()=>{
 const r=gitRepo('optout',{'n.md':'1'}),n=path.join(r,'n.md'),marker=path.join(r,'.agent-collab-no-dirty-owner');
 try{
  claudeEdit('oo-a',n,r,'oo1');end('claude','oo-a');
  assert.equal(denied(cx('oo-b','apply_patch',{command:'*** Update File: n.md'},{cwd:r})),true);
  // Agents cannot create the marker without a full takeover, through a file tool or a shell command.
  assert.equal(denied(cx('oo-b','apply_patch',{command:'*** Add File: .agent-collab-no-dirty-owner'},{cwd:r})),true);
  assert.equal(denied(cx('oo-b','Bash',{command:'New-Item .agent-collab-no-dirty-owner'},{cwd:r,id:'oo-sh'})),true);
  hook('codex',{session_id:'oo-b',hook_event_name:'UserPromptSubmit',cwd:r,prompt:'ambil alih punya claude'});
  assert.equal(denied(cx('oo-b','apply_patch',{command:'*** Add File: .agent-collab-no-dirty-owner'},{cwd:r})),true);
  hook('codex',{session_id:'oo-b',hook_event_name:'UserPromptSubmit',cwd:r,prompt:'ambil alih dan bebaskan vault'});
  assert.equal(denied(cx('oo-b','apply_patch',{command:'*** Add File: .agent-collab-no-dirty-owner'},{cwd:r,id:'oo-mk'})),false);
  writeFileSync(marker,'');cx('oo-b','apply_patch',{command:'x'},{cwd:r,id:'oo-mk'},'PostToolUse');end('codex','oo-b');
  // With the marker, the takeover has ended but the foreign dirty file is open, and new edits record no owner.
  assert.equal(denied(cx('oo-c','apply_patch',{command:'*** Update File: n.md'},{cwd:r})),false);end('codex','oo-c');
  claudeEdit('oo-a',n,r,'oo2');end('claude','oo-a');
  assert.equal(coord.foreignDirty(canonical(r),{agent:'antigravity',session:'z'}).length,0);
 }finally{end('claude','oo-a');end('codex','oo-b');end('codex','oo-c');}
});

test('Codex built-in web search is a read tool for workers',()=>{
 const w=coord.open({id:'web-worker',agent:'codex',mode:'read',worktree:canonical(a),scopes:[]});
 try{
  for(const tool of ['webrun','mcp__codex_apps__search_service__web_run'])
   assert.equal(denied(invoke('codex','web-worker-sess','PreToolUse',tool,{query:'x'},a,{AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'web-worker',AGENT_COLLAB_MODE:'read',AGENT_COLLAB_WORKER_PID:String(process.pid)})),false,tool);
  assert.equal(denied(invoke('codex','web-worker-sess','PreToolUse','mcp__node_repl__js',{code:'1'},a,{AGENT_COLLAB_DELEGATED:'1',AGENT_COLLAB_TASK_ID:'web-worker',AGENT_COLLAB_MODE:'read',AGENT_COLLAB_WORKER_PID:String(process.pid)})),true);
 }finally{coord.release('web-worker');}
});

test("cd before a git or file command moves the folder that the dirty-file check uses",()=>{
 const owned=gitRepo("cd-owned",{"f.txt":"1"}),other=gitRepo("cd-other",{"g.txt":"1"});
 try{
  claudeEdit("cd-own",path.join(owned,"f.txt"),owned,"cd1");end("claude","cd-own");
  const bash=p=>"/"+p[0].toLowerCase()+p.slice(2).split(path.sep).join("/");
  assert.equal(denied(cx("cd-x","Bash",{command:`cd "${other}" && git add -A`},{cwd:owned,id:"cd2"})),false);cx("cd-x","Bash",{command:"x"},{cwd:owned,id:"cd2"},"PostToolUse");
  assert.equal(denied(cx("cd-x","Bash",{command:`cd ${bash(other)} && git add -A`},{cwd:owned,id:"cd3"})),false);cx("cd-x","Bash",{command:"x"},{cwd:owned,id:"cd3"},"PostToolUse");
  assert.equal(denied(cx("cd-x","Bash",{command:`cd "${owned}" && git checkout -- .`},{cwd:other,id:"cd4"})),true);
  assert.equal(denied(cx("cd-x","Bash",{command:`cd "${owned}"; rm f.txt`},{cwd:other,id:"cd5"})),true);
 }finally{end("claude","cd-own");end("codex","cd-x");}
});

test("A relative cd starts at the folder of the cd before it, also when a path has a space",()=>{
 const top=path.join(base,"cd-chain"),app=path.join(top,"main app"),busy=path.join(top,"busy");
 mkdirSync(path.join(app,"ui","view"),{recursive:true});mkdirSync(busy);
 for(const r of [app,busy])execFileSync("git",["init","-q"],{cwd:r,windowsHide:true});
 try{
  assert.equal(denied(cl("cdc-owner","Write",{file_path:path.join(busy,"f.txt")},{cwd:busy,id:"cdc1"})),false);
  // Before the fix, this claimed the parent of both projects and collided with the owner of the other one.
  assert.equal(denied(cx("cdc-x","Bash",{command:`cd "${path.join(app,"ui","view")}"; touch a.txt; cd ../..; npm test`},{cwd:app,id:"cdc2"})),false);
  cx("cdc-x","Bash",{command:"x"},{cwd:app,id:"cdc2"},"PostToolUse");
  assert.equal(denied(cx("cdc-x","Bash",{command:"cd ..; npm test"},{cwd:app,id:"cdc3"})),true);
  assert.equal(denied(cx("cdc-x","Bash",{command:"cd ui; cd ../..; npm test"},{cwd:app,id:"cdc4"})),true);
 }finally{end("claude","cdc-owner");end("codex","cdc-x");}
});

test("An agent name in a PowerShell string or heading is not a delegation; a real start is",()=>{
 for(const command of ["$r='C:\\Users\\x\\My Docs\\Codex'; Get-ChildItem $r",'$r="C:/work/claude"; dir $r','"--- tasks using agy/antigravity"\nGet-ScheduledTask'])assert.equal(classifyShell(command),'write',command);
 for(const command of ["$r='x'; codex exec fix","$r='x'\ncodex exec fix",'"--- run" ; claude -p x','$r=C:/bin/codex.exe exec x','& "C:/My Tools/codex.exe" exec x','"C:/My Tools/codex" exec x',"$r='x' | agy -p x"])assert.equal(classifyShell(command),'delegate',command);
});

test("Antigravity PreToolUse fails closed: a bad payload denies with exit 0",()=>{
 const g=path.join(runtime,'guard.mjs');
 const bad=spawnSync(process.execPath,[g,'antigravity','PreToolUse'],{input:'not json',encoding:'utf8',windowsHide:true});
 assert.equal(bad.status,0);assert.equal(denied(JSON.parse(bad.stdout)),true);
 const other=spawnSync(process.execPath,[g,'claude'],{input:'not json',encoding:'utf8',windowsHide:true});
 assert.equal(other.status,2);
});

// Parallel work: worktrees as the way out of a busy checkout.
const {worktreeAddTarget,hasGitClean}=await import(pathToFileURL(path.join(runtime,'policy.mjs')));
const {isAgentConfig}=await import(pathToFileURL(path.join(runtime,'paths.mjs')));
const code=x=>(x.hookSpecificOutput?.permissionDecisionReason??x.reason??'').match(/agent-collab:([A-Z_]+)/)?.[1]??null;
const addWorktree=(repo,target,branch)=>execFileSync('git',['worktree','add','-q','-b',branch,target],{cwd:repo,windowsHide:true,stdio:'ignore'});
// Run one shell PreToolUse and finish it at once, so that it leaves no claim behind.
const shell=(run,session,command,cwd,extra={})=>{const id='pw'+ ++seq,x=run(session,'Bash',{command},{cwd,id,...extra});if(!denied(x))run(session,'Bash',{command},{cwd,id,...extra},'PostToolUse');return code(x);};

test('Parallel: only a plain git worktree add has a target; agent worktrees are not agent configuration',()=>{
 const t=s=>worktreeAddTarget(s.split(' '));
 assert.equal(t('git worktree add ../x'),'../x');
 assert.equal(t('git worktree add -q -b feat ../x main'),'../x');
 assert.equal(t('git worktree add ../x -b feat'),'../x');
 for(const s of ['git worktree add --force ../x','git worktree add -B main ../x','git worktree add -qb feat ../x','git worktree remove ../x','git worktree add','git -C . worktree add ../x','npm test'])assert.equal(t(s),null,s);
 const u=canonical(path.join(base,'pw-cfg'));for(const d of ['d/.claude/worktrees/c','d/.agents/.claude/worktrees/c','u/.codex/worktrees/1a/repo'])mkdirSync(path.join(u,d,'.git'),{recursive:true});
 for(const p of ['d/.claude/worktrees/c/src/a.js','u/.codex/worktrees/1a/repo/src/a.js'].map(p=>u+'/'+p))assert.equal(isAgentConfig(p),false,p);
 for(const p of ['d/.claude/settings.json','d/.claude/worktrees/c','d/.claude/worktrees/plain/x','d/.claude/worktrees/c/.claude/settings.json','d/.claude/worktrees/c/.claude/worktrees/fake/settings.json','d/.claude/worktrees/c/.agents/x','d/.agents/.claude/worktrees/c/x','u/.codex/config.toml','u/.codex/worktrees/1a/repo','u/.codex/worktrees/1a/repo/.codex/hooks.json'].map(p=>u+'/'+p))assert.equal(isAgentConfig(p),true,p);
});

test('Parallel: git clean is found behind options, paths and wrappers, in linear time',()=>{
 for(const s of ['git clean -fd','git -c a.b=c clean -ffdx','git -c "a.b=c d" clean','git -c a="b c" clean','git --git-dir /x/.git clean -f','git -C "/x y" clean','/usr/bin/git clean','"C:/Program Files/Git/bin/git.exe" clean','npm test && git clean -f','bash -c "git clean -ffdx"','bash -c "git --work-tree . clean -ffdx"','powershell -Command "git -c a=1 clean -ffdx"','echo $(git clean -fd)'])assert.equal(hasGitClean(s),true,s);
 for(const s of ['git status','git commit -m "clean up"','npm run clean','git add src/clean.js'])assert.equal(hasGitClean(s),false,s);
 const start=Date.now();assert.equal(hasGitClean('git'+' -c "a"'.repeat(24)+' status'),false);assert.ok(Date.now()-start<500);
});

test('Parallel: git worktree add does not wait for file claims in the checkout, but reserves its new folder',()=>{
 const r=gitRepo('pw-add',{'y.txt':'1'});
 try{
  assert.equal(denied(cl('pw-a','Edit',{file_path:path.join(r,'y.txt')},{cwd:r,id:'pwa'})),false);
  const id='pw-hold';
  assert.equal(denied(cx('pw-b','Bash',{command:'git worktree add -b x ../pw-add-x'},{cwd:r,id})),false);
  assert.deepEqual(coord.get(sessionTaskId('codex','pw-b')).ephemeral[id].sort(),[canonical(path.join(r,'.git')),canonical(path.join(base,'pw-add-x'))].sort());
  assert.equal(code(cl('pw-c','Write',{file_path:path.join(base,'pw-add-x','n.txt')},{cwd:r})),'SCOPE_CONFLICT');
  cx('pw-b','Bash',{command:'x'},{cwd:r,id},'PostToolUse');
  for(const command of ['git worktree add --force ../pw-add-x','git worktree add ../pw-add-x && npm test','git worktree add ../pw-add-x > y.txt','npm test'])assert.equal(shell(cx,'pw-b',command,r),'SCOPE_CONFLICT',command);
  assert.equal(shell(cl,'pw-a','git worktree add ../pw-add-x',r,{agent_id:'kid'}),'GIT_MUTATION');
 }finally{cl('pw-a','x',{},{cwd:r,agent_id:'kid'},'SubagentStop');end('claude','pw-a');end('codex','pw-b');end('claude','pw-c');}
});

test('Parallel: a worktree in .claude/worktrees is a separate checkout, and its work stays protected',()=>{
 const r=gitRepo('pw-nest',{'y.txt':'1'}),n=path.join(r,'.claude/worktrees/c'),y=path.join(n,'y.txt');
 addWorktree(r,n,'c');
 try{
  // A shell command of A in the outer checkout does not block B in the nested worktree, and the other way round.
  assert.equal(denied(cl('pn-a','Bash',{command:'npm test'},{cwd:r,id:'pna'})),false);
  assert.equal(code(cx('pn-b','Bash',{command:'npm test'},{cwd:n,id:'pnb'})),null);
  cx('pn-b','Bash',{command:'npm test'},{cwd:n,id:'pnb'},'PostToolUse');
  assert.equal(code(cl('pn-b2','Edit',{file_path:y},{cwd:n,id:'pnb2',agent_id:'kid'})),null);
  cl('pn-a','Bash',{command:'npm test'},{cwd:r,id:'pna'},'PostToolUse');
  // Agent configuration stays closed for workers in both checkouts.
  for(const f of [path.join(r,'.claude/settings.json'),path.join(n,'.claude/settings.json')])assert.equal(code(cl('pn-b2','Write',{file_path:f},{cwd:n,agent_id:'kid'})),'PROTECTED_PATH',f);
  // While the worker is active, nobody can delete its clean worktree from the outer checkout.
  for(const command of ['rm -rf .claude/worktrees/c','rm -rf .claude','git clean -ffdx',`git -C "${r}" clean -ffdx`,'/usr/bin/git clean -ffdx','bash -c "git --git-dir .git clean -ffdx"','bash -c "rm -rf .claude"','rm -rf .','rm -rf .c*','bash -c "rm -rf ."','cd .claude && rm -rf worktrees','node -e "fs.rmSync(\'.claude\',{recursive:true})"','git worktree remove --force .claude/worktrees/c'])assert.equal(shell(cl,'pn-a',command,r),'SCOPE_CONFLICT',command);
  assert.equal(shell(cl,'pn-a','git worktree remove .claude/worktrees/c',r),'WORKTREE_IN_USE');
  for(const command of ['git commit -m "clean the .claude docs"','git commit -m ".claude"','rm -rf build','npm test'])assert.equal(shell(cl,'pn-a',command,r),null,command);
  // Uncommitted edits: Git commands of the outer checkout pass, deletion does not.
  writeFileSync(y,'2');cl('pn-b2','Edit',{file_path:y},{cwd:n,id:'pnb2',agent_id:'kid'},'PostToolUse');
  cl('pn-b2','x',{},{cwd:n,agent_id:'kid'},'SubagentStop');end('claude','pn-b2');
  for(const command of ['git stash','git merge c','git checkout -- .'])assert.equal(shell(cl,'pn-a',command,r),null,command);
  for(const command of ['git clean -ffdx','rm -rf .claude','git stash && rm -rf .claude/worktrees/c','git --work-tree=.claude/worktrees/c checkout -- .','git -C .claude/worktrees/c reset --hard'])assert.equal(shell(cl,'pn-a',command,r),'DIRTY_FILE_OWNED',command);
  assert.equal(shell(cl,'pn-a','git checkout -- .',n),'DIRTY_FILE_OWNED');
  assert.equal(shell(cl,'pn-a','git worktree remove .claude/worktrees/c',r),'UNSAFE_WORKTREE');
  // Clean, merged and idle: the plain removal passes.
  execFileSync('git',['checkout','--','.'],{cwd:n,windowsHide:true,stdio:'ignore'});end('claude','pn-a');end('codex','pn-b');
  assert.equal(shell(cl,'pn-a','git worktree remove .claude/worktrees/c',r),null);
 }finally{cl('pn-b2','x',{},{cwd:n,agent_id:'kid'},'SubagentStop');for(const s of ['pn-a','pn-b2'])end('claude',s);end('codex','pn-b');}
});

test('Parallel: a plain folder in .claude/worktrees stays a part of the outer checkout',()=>{
 const r=gitRepo('pw-plain'),f=path.join(r,'.claude/worktrees/w/f.txt');mkdirSync(path.dirname(f),{recursive:true});writeFileSync(f,'1');
 execFileSync('git',['add','-A'],{cwd:r,windowsHide:true});execFileSync('git',['commit','-q','-m','plain'],{cwd:r,windowsHide:true});
 try{
  claudeEdit('pp-a',f,r,'ppa');
  assert.equal(shell(cx,'pp-b','npm test',r),'SCOPE_CONFLICT');
  end('claude','pp-a');
  assert.equal(shell(cx,'pp-b','git reset --hard',r),'DIRTY_FILE_OWNED');
 }finally{end('claude','pp-a');end('codex','pp-b');}
});

test('Parallel: a session that created a nested worktree does not own it as a dirty file',()=>{
 const r=gitRepo('pw-own'),n=path.join(r,'.claude/worktrees/c');
 try{
  cl('po-a','Bash',{command:'npm test'},{cwd:r,id:'poa'});addWorktree(r,n,'c');cl('po-a','Bash',{command:'npm test'},{cwd:r,id:'poa'},'PostToolUse');cl('po-a','x',{},{cwd:r},'Stop');
  assert.equal(shell(cx,'po-b','git checkout -- .',n),null);
  // A different embedded repository that the session created stays its dirty path.
  cl('po-a','Bash',{command:'npm test'},{cwd:r,id:'poc'});execFileSync('git',['clone','-q',r,path.join(r,'vendored')],{windowsHide:true,stdio:'ignore'});cl('po-a','Bash',{command:'npm test'},{cwd:r,id:'poc'},'PostToolUse');cl('po-a','x',{},{cwd:r},'Stop');
  assert.equal(shell(cx,'po-b','rm -rf vendored',r),'DIRTY_FILE_OWNED');
 }finally{end('claude','po-a');end('codex','po-b');}
});

test('Parallel: SessionStart lists the work of other sessions in the other worktrees of the repository',()=>{
 const r=gitRepo('pw-see',{'y.txt':'1'}),w=path.join(base,'pw-see-b');addWorktree(r,w,'b');
 const note=(session,cwd)=>hook('codex',{session_id:session,hook_event_name:'SessionStart',cwd}).hookSpecificOutput.additionalContext;
 try{
  assert.doesNotMatch(note('ps-b',w),/Work in other worktrees/);
  claudeEdit('ps-a',path.join(r,'y.txt'),r,'psa');
  assert.match(note('ps-b',w),/Work in other worktrees of this repository: [^;]+\/pw-see: claude \(1: y\.txt\)/);
  end('claude','ps-a');
  assert.match(note('ps-b',w),/pw-see: claude \(1: y\.txt\)/);
  assert.doesNotMatch(note('ps-b',w),/Uncommitted dirty files by other sessions/);
  execFileSync('git',['checkout','--','.'],{cwd:r,windowsHide:true,stdio:'ignore'});
  assert.doesNotMatch(note('ps-b',w),/Work in other worktrees/);
 }finally{end('claude','ps-a');end('codex','ps-b');}
});

test('A request for parallel agents is a delegation request; a report, a release or a product feature is not',()=>{
 for(const p of ['Lanjutkan pengembangan dengan deploy agent paralel','deploy parallel agents','deploy agents in parallel','deploy beberapa agent secara paralel','jalankan agent paralel','gunakan 3 agent paralel untuk audit','lanjutkan dengan agent paralel','Lanjutkan pengembangan dengan subagent','deploy sub-agent paralel','Deploy agent paralel untuk fix error di updater','kalau tidak bisa pakai codex gunakan sonnet'])assert.equal(hasExplicitDelegationPrompt(p),true,p);
 for(const p of ['Saya tidak deploy agent parallel','saya tidak bisa deploy agent paralel untuk audit','saya tidak bisa delegasikan ke codex','deploy agent paralel masih gagal','kenapa deploy agent paralel gagal','apakah perlu deploy agent paralel?','perbaiki guard yang memblokir agent paralel','buat fitur agent paralel di aplikasi','deploy agent ke production','deploy parallel agents to production','deploy worker ke production','lanjutkan integrasi dengan codex'])assert.equal(hasExplicitDelegationPrompt(p),false,p);
 for(const p of ['jangan deploy agent paralel','tanpa agent paralel',"don't deploy parallel agents"])assert.equal(revokesDelegationPrompt(p),true,p);
 for(const agent of ['claude','codex','antigravity']){
  const s='parallel-'+agent,prompt='Lanjutkan pengembangan dengan deploy agent paralel';
  const call=text=>{const p=agent==='antigravity'?{conversationId:s,workspacePaths:[a],stepIdx:++seq,lastUserInput:text,toolCall:{name:'invoke_subagent',args:{Subagents:[{Prompt:'x'}]}}}:{session_id:s,hook_event_name:'PreToolUse',cwd:a,tool_name:agent==='codex'?'spawn_agent':'Agent',tool_input:{prompt:'x'},tool_use_id:'t'+ ++seq};
   if(agent!=='antigravity')hook({session_id:s,hook_event_name:'UserPromptSubmit',cwd:a,prompt:text},agent);return hook(p,agent,'PreToolUse');};
  const hook=(p,ag,event)=>{const x=spawnSync(process.execPath,[path.join(runtime,'guard.mjs'),ag,...(ag==='antigravity'?[event]:[])],{cwd:a,input:JSON.stringify(p),encoding:'utf8',env:{...process.env,AGENT_COLLAB_DELEGATED:''},windowsHide:true});assert.equal(x.status,0,x.stderr);return x.stdout?JSON.parse(x.stdout):{};};
  assert.equal(denied(call('Lanjutkan pengembangan')),true,agent+' without a request');
  assert.equal(denied(call(prompt)),false,agent+' with the request');
  end(agent,s);
 }
});
