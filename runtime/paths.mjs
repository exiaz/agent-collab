import path from 'node:path';
import {existsSync,realpathSync} from 'node:fs';
export function canonical(value){
  let current=path.resolve(value),suffix=[];
  for(;;){
    try{current=path.join(realpathSync.native(current),...suffix);break;}
    catch{const parent=path.dirname(current);if(parent===current)break;suffix.unshift(path.basename(current));current=parent;}
  }
  const normalized=current.replace(/\\/g,'/').replace(/\/$/,'');
  return process.platform==='win32'?normalized.toLowerCase():normalized;
}
export const within=(file,dir)=>file===dir||file.startsWith(dir+'/');
// Agents keep linked worktrees inside config folders: <checkout>/.claude/worktrees/<name> (Claude Code) and
// ~/.codex/worktrees/<id>/<repo> (Codex). The files in such a worktree are project files, not agent configuration.
// A folder without .git is not a checkout and stays part of the config folder.
export const isCheckout=dir=>existsSync(dir+'/.git');
const AGENT_WORKTREE=/\/(?:\.claude\/worktrees\/[^/]+|\.codex\/worktrees\/[^/]+\/[^/]+)(?=\/)/g;
export const isAgentConfig=file=>/(?:^|\/)(?:\.agents|\.claude|\.codex|\.gemini|\.agent-collab)(?:\/|$)/.test(file.replace(AGENT_WORKTREE,(m,at)=>isCheckout(file.slice(0,at)+m)?'':m));
