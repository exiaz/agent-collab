import os from 'node:os';
import path from 'node:path';
import {existsSync,realpathSync,renameSync,rmSync} from 'node:fs';
// Windows looks for a program without a path (git, taskkill) in the current folder first, so a git.exe in a project would run in every hook.
// Node 20 ignores NoDefaultCurrentDirectoryInExePath, so find the full path in PATH here. A program that is not in PATH gets a path in the folder of node.exe, never in the project folder.
export const exe=name=>{
  if(process.platform!=='win32')return name;
  const dir=(process.env.PATH??'').split(';').map(d=>d.replace(/"/g,'')).find(d=>path.isAbsolute(d)&&existsSync(path.join(d,name+'.exe')));
  return path.join(dir??path.dirname(process.execPath),name+'.exe');
};
// Always absolute: a relative value would run or write files of the current project folder.
const home=()=>{try{return os.homedir();}catch{return path.resolve('/');}}; // no HOME and no passwd entry: the guard must still load
const absolute=(value,...fallback)=>value&&path.isAbsolute(value)?value:path.join(home(),...fallback);
export const LOCAL_APP_DATA=absolute(process.env.LOCALAPPDATA,'AppData','Local');
export const APP_DATA=absolute(process.env.APPDATA,'AppData','Roaming');
export function canonical(value){
  let current=path.resolve(value),suffix=[];
  for(;;){
    try{current=path.join(realpathSync.native(current),...suffix);break;}
    catch{const parent=path.dirname(current);if(parent===current)break;suffix.unshift(path.basename(current));current=parent;}
  }
  const normalized=current.replace(/\\/g,'/').replace(/\/$/,'');
  return process.platform==='win32'?normalized.toLowerCase():normalized;
}
// Windows refuses to replace a file while another program reads it (EPERM, EACCES, or EBUSY). A reader is done in
// milliseconds, so try again for about half a second. The temporary file never stays behind.
export function replaceFile(tmp,file,rename=renameSync){
  for(let n=1;;n++){
    try{return rename(tmp,file);}
    catch(e){
      if(n>10||!['EPERM','EACCES','EBUSY'].includes(e.code)){rmSync(tmp,{force:true});throw e;}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,n*10);
    }
  }
}
export const within=(file,dir)=>file===dir||file.startsWith(dir+'/');
// Agents keep linked worktrees inside config folders: <checkout>/.claude/worktrees/<name> (Claude Code) and
// ~/.codex/worktrees/<id>/<repo> (Codex). The files in such a worktree are project files, not agent configuration.
// A folder without .git is not a checkout and stays part of the config folder.
export const isCheckout=dir=>existsSync(dir+'/.git');
const AGENT_WORKTREE=/\/(?:\.claude\/worktrees\/[^/]+|\.codex\/worktrees\/[^/]+\/[^/]+)(?=\/)/g;
export const isAgentConfig=file=>/(?:^|\/)(?:\.agents|\.claude|\.codex|\.gemini|\.agent-collab)(?:\/|$)/.test(file.replace(AGENT_WORKTREE,(m,at)=>isCheckout(file.slice(0,at)+m)?'':m));
