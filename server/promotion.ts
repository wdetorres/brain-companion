import { open, link, unlink, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createNoteResolver } from '../src/links.ts';
import type { Note, FileChange } from '../src/shared.ts';
import { rawLinks, parseNote } from './vault.ts';

export async function readOptional(path:string){try{return await readFile(path,'utf8');}catch(e:any){if(e.code==='ENOENT')return null;throw e;}}
export async function syncDirectory(path:string){const fd=await open(path,'r');try{await fd.sync();}finally{await fd.close();}}
export async function createNoteFile(target:string,markdown:string){
  const temp=target+'.'+randomUUID()+'.tmp';
  try{const fd=await open(temp,'wx',0o600);try{await fd.writeFile(markdown,'utf8');await fd.sync();}finally{await fd.close();}
    // A hard link publishes the complete file without replacing an existing destination.
    await link(temp,target);await syncDirectory(dirname(target));
  }finally{await unlink(temp).catch(()=>{});}
}
export function promotionLinkChanges(notes:Note[],source:Note,destination:Note):string[]{
  const before=notes,after=[...before.filter(n=>n.path!==source.path&&n.path!==destination.path),destination];
  const oldResolve=createNoteResolver(before),newResolve=createNoteResolver(after);const affected=new Set<string>();
  for(const n of before){
    if(n.path===source.path||n.path===destination.path)continue;
    for(const raw of rawLinks(n.body)){
      const old=oldResolve(n.path,raw);if(old&&newResolve(n.path,raw)!==(old===source.path?destination.path:old))affected.add(n.path);
    }
  }
  const targets=new Set(rawLinks(destination.body).map(raw=>newResolve(destination.path,raw)).filter(Boolean));
  for(const raw of rawLinks(source.body)){const target=oldResolve(source.path,raw);if(target&&!targets.has(target===source.path?destination.path:target))affected.add(source.path);}
  return [...affected];
}
export function undoLinkChanges(notes:Note[],files:FileChange[],move?:{from:string;to:string;retainsFrom?:boolean}):string[]{
  const unaffected=notes.filter(n=>!files.some(f=>f.path===n.path));
  const before=[...unaffected,...files.filter(f=>f.before!==null).map(f=>parseNote(f.path,f.before!,''))];
  const after=[...unaffected,...files.filter(f=>f.after!==null).map(f=>parseNote(f.path,f.after!,''))];
  if(move&&!move.retainsFrom)return promotionLinkChanges(before,before.find(n=>n.path===move.from)!,after.find(n=>n.path===move.to)!);
  const oldResolve=createNoteResolver(before),newResolve=createNoteResolver(after),affected=new Set<string>();
  for(const n of unaffected)for(const raw of rawLinks(n.body)){
    const old=oldResolve(n.path,raw);if(old&&newResolve(n.path,raw)!==old)affected.add(n.path);
  }
  if(move?.retainsFrom){
    const restored=after.find(n=>n.path===move.to);
    if(restored)for(const raw of rawLinks(restored.body)){
      const old=oldResolve(move.from,raw);
      const next=newResolve(move.to,raw);
      // Restored content can keep a self-reference or still link to the surviving note.
      if(next!==old&&!(old===move.from&&next===move.to))affected.add(move.to);
    }
  }
  return [...affected];
}

// Rewrite only the wiki links in one note's body that resolve to `from`, so
// they point at `to`. Headings and aliases are kept. Other text is untouched.
export function relinkMarkdown(notes:Note[],note:Note,from:string,to:string):string{
  const resolve=createNoteResolver(notes),head=note.markdown.slice(0,note.markdown.length-note.body.length);
  // Code blocks and inline code, with any number of backticks, are left
  // exactly as written. A link the rewrite skips still holds the move.
  const body=note.body.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|(`+)[\s\S]*?\2)|(!?\[\[)([^\]|#]+)((?:#[^\]|]*)?(?:\|[^\]]*)?\]\])/g,
    (m,code:string|undefined,_ticks:string|undefined,open:string,raw:string,rest:string)=>
      code!==undefined||resolve(note.path,raw)!==from?m:open+to.replace(/\.md$/,'')+rest);
  return head+body;
}
// Notes outside the Inbox whose links to `source` can be rewritten before it
// moves, or false when the move would still change a resolved link.
export function relinkPlan(notes:Note[],source:Note,destination:Note):string[]|false{
  const affected=promotionLinkChanges(notes,source,destination);
  if(!affected.length)return [];
  if(affected.some(p=>p===source.path||p===destination.path||p.startsWith('00 Inbox/')))return false;
  const rewritten=notes.map(n=>affected.includes(n.path)?parseNote(n.path,relinkMarkdown(notes,n,source.path,destination.path),n.modifiedAt):n);
  if(affected.some(p=>rewritten.find(n=>n.path===p)!.markdown===notes.find(n=>n.path===p)!.markdown))return false;
  // The rewritten links point at a path that does not exist yet, so the move
  // must then leave every other resolved link exactly as it was.
  return promotionLinkChanges(rewritten,source,destination).length?false:affected;
}
