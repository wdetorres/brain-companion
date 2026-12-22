import { readdir, readFile, lstat, realpath } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { resolve, relative, dirname, posix, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { hasProhibitedMaterial, managedNote, safeSource } from './policy.ts';
import { createNoteResolver } from '../src/links.ts';
import { categories, type MemoryCategory } from '../src/shared.ts';
import type { Note, Source } from '../src/shared.ts';

export const revision = (text:string) => createHash('sha256').update(text).digest('hex');
export function validatePath(path:string, write=false):void {
  if(!path || path.length>512 || path.includes('\\') || path.includes('\0') || path.startsWith('/') || !path.endsWith('.md') || path.split('/').some(p=>!p || p==='..' || p.startsWith('.'))) throw Error('Invalid note path');
  if(write && path.split('/').some(p=>p.startsWith('_') || /^(AGENTS|BRAIN|CONTEXT|PARA|SKILL|CLAUDE|GEMINI|README)\.md$/i.test(p))) throw Error('Operational policy files are read-only');
}
export async function safePath(root:string, path:string, write=false):Promise<string> {
  validatePath(path,write); const base=await realpath(root); const target=resolve(base,path);
  if(relative(base,target).startsWith('..')) throw Error('Path escapes vault');
  let current=base; for(const part of path.split('/')) {current=resolve(current,part); try {const s=await lstat(current);if(s.isSymbolicLink())throw Error('Symlinks are not permitted');} catch(e:any){if(e.code==='ENOENT')break;throw e;}}
  return target;
}
export function folderFor(path:string):string {
  const first=path.split('/')[0].replace(/^\d+[\s._-]*/,'').toLowerCase();
  return first.startsWith('project')?'projects':first.startsWith('area')?'areas':first.startsWith('resource')?'resources':first.startsWith('archive')?'archives':first.startsWith('inbox')?'inbox':first.startsWith('_')?'system':'brain';
}
export function rawLinks(body:string):string[] {
  const clean=body.replace(/```[\s\S]*?```/g,'').replace(/~~~[\s\S]*?~~~/g,'').replace(/`[^`\n]*`/g,'');
  return [...clean.matchAll(/!?\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|(?<!!)\[[^\]]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)].map(m=>(m[1]||m[2]).split('#')[0]).filter(v=>v&&!/^[a-z][a-z\d+.-]*:/i.test(v));
}
export type CachedNote = { signature:string; note:Note };
export const noteSignature = (stat:Stats) => [stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
export function parseNote(path:string, markdown:string, modifiedAt:string):Note {
  const fm=markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let meta:Record<string,any>={}, invalidPrivacy=!fm && /^\s*---\s*(?:\n|$)/.test(markdown);
  try {
    if(fm){
      const parsed=parse(fm[1],{maxAliasCount:20});
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Expected metadata mapping');
      meta=parsed;
    }
  }catch{invalidPrivacy=true;}
  const canonical=['sensitivity','portability','scope','contains_client_data'];
  for(const key of Object.keys(meta)){
    const normalized=key.replace(/[\s_-]/g,'').toLowerCase();
    if(canonical.some(k=>k.replaceAll('_','')===normalized&&k!==key))invalidPrivacy=true;
    if(['privacy','<<','containssecrets','containspii','containscredentials','rawtranscript','containsrawclientdata'].includes(normalized)&&meta[key]!==false)invalidPrivacy=true;
  }
  if(['sensitivity','portability','scope'].some(k=>k in meta&&(typeof meta[k]!=='string'||!meta[k].trim()))||
    ('contains_client_data' in meta&&typeof meta.contains_client_data!=='boolean'))invalidPrivacy=true;
  const sensitivity=String(meta.sensitivity??'').trim().toLowerCase(),portability=String(meta.portability??'').trim().toLowerCase(),scope=String(meta.scope??'').trim().toLowerCase();
  const privacy={sensitivity,portability,scope,containsClientData:meta.contains_client_data};
  const body=fm?markdown.slice(fm[0].length):markdown;
  const sources:Source[]=Array.isArray(meta.sources)?meta.sources.filter((s:any)=>s&&typeof s.title==='string'&&typeof s.uri==='string'&&typeof s.observedAt==='string'):[];
  if('sources' in meta&&(!Array.isArray(meta.sources)||meta.sources.length!==sources.length||sources.some(s=>!safeSource(s.uri))))invalidPrivacy=true;
  if(sources.some(s=>Object.keys(s).some(k=>!['uri','title','observedAt','excerpt'].includes(k))||
     (s.excerpt!==undefined&&typeof s.excerpt!=='string')))invalidPrivacy=true;
  // Nested boundary declarations must not be mistaken for an ordinary summary.
  const visited=new WeakSet<object>();
  const inspectMetadata=(node:unknown,depth:number):boolean=>{
    if(depth>25)return false;
    if(!node||typeof node!=='object'||visited.has(node))return true;
    visited.add(node);
    for(const [name,value] of Object.entries(node)){
      const key=name.replace(/[\s_-]/g,'').toLowerCase();
      if(depth&&['sensitivity','portability','scope','containsclientdata','privacy','containspii','containscredentials','containssecrets'].includes(key))return false;
      if(['source','sourceref','sourceurl','sourceuri','uri','url'].includes(key)&&typeof value==='string'&&
        /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value.trim())&&!safeSource(value))return false;
      if(!inspectMetadata(value,depth+1))return false;
    }
    return true;
  };
  if(!inspectMetadata(meta,0))invalidPrivacy=true;
  const ordinaryPath = !path.split('/').some(p=>p.startsWith('_')||/^(AGENTS|BRAIN|CONTEXT|PARA|SKILL|CLAUDE|GEMINI|README)\.md$/i.test(p));
  const eligible = ordinaryPath && !invalidPrivacy && !managedNote({path,markdown}) && !hasProhibitedMaterial(markdown);
  const privatePersonalStorage = eligible && scope==='personal' && sensitivity==='high' && portability==='private' && meta.contains_client_data===false;
  const assessmentAllowed = eligible && meta.contains_client_data !== true && ['','normal','public','personal'].includes(sensitivity) && ['', 'portable'].includes(portability) && (!/^(work|client)/.test(scope) || portability === 'portable');
  return {path,privacy,invalidPrivacy,assessmentAllowed,privatePersonalStorage,reviewReason:typeof meta.review_reason==='string'?meta.review_reason.slice(0,1000):undefined,category:categories.includes(meta.memory_category ?? meta.type) ? (meta.memory_category ?? meta.type) as MemoryCategory : undefined,title:typeof meta.title==='string'?meta.title:body.match(/^#\s+(.+)$/m)?.[1]||basename(path,'.md'),folder:folderFor(path),markdown,body,revision:revision(markdown),links:[],unresolved:[],tags:Array.isArray(meta.tags)?meta.tags.filter((s:unknown)=>typeof s==='string'):[],sources,modifiedAt};
}
export async function readVault(root:string, cache?:Map<string,CachedNote>):Promise<Note[]> {
  const files:string[]=[];
  async function walk(dir:string){for(const item of await readdir(resolve(root,dir),{withFileTypes:true})){if(item.name.startsWith('.')||item.isSymbolicLink())continue;const p=posix.join(dir,item.name);if(item.isDirectory())await walk(p);else if(item.isFile()&&p.endsWith('.md'))files.push(p);}}
  await walk(''); const notes:Note[]=[];
  for(const path of files.sort()) {
    const target=await safePath(root,path); const stat=await lstat(target); if(stat.size>2*1024*1024)continue;
    const signature=noteSignature(stat);const cached=cache?.get(path);
    const note=cached?.signature===signature?{...cached.note,links:[],unresolved:[]}:parseNote(path,await readFile(target,'utf8'),stat.mtime.toISOString());
    cache?.set(path,{signature,note});notes.push(note);
  }
  const present=new Set(notes.map(n=>n.path));if(cache)for(const path of cache.keys())if(!present.has(path))cache.delete(path);
  const resolveLink=createNoteResolver(notes);
  for(const n of notes){for(const raw of rawLinks(n.body)){
    const match=resolveLink(n.path,raw);
    if(match&&match!==n.path)n.links.push(match);else if(!match)n.unresolved.push(raw);
  } n.links=[...new Set(n.links)];n.unresolved=[...new Set(n.unresolved)];}
  return notes;
}
