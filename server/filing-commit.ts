import {randomUUID} from 'node:crypto';
import {dirname, posix} from 'node:path';
import {rename,unlink} from 'node:fs/promises';
import {connectionMarkdown,createNoteResolver} from '../src/links.ts';
import {canFile,canRead,canStoreInbox,isManagedMemory} from './policy.ts';
import {parseNote,rawLinks,revision,safePath} from './vault.ts';
import {createNoteFile,readOptional,syncDirectory} from './promotion.ts';
import type {Contribution,Entry,Intake} from './intake.ts';

export type Lease=Entry&{lease:string;plan:string|null;expires:number;attempts:number};
type Change={path:string;before:string|null;after:string};
export type Plan={target:Change;hub:Change;redirect:Change;version:string;effect:'create'|'append'|'duplicate';parentId?:string;allowNarrowerHub?:boolean};
export function eligible(api:Intake,e:Entry){
  const p={userId:e.owner,clientId:e.client},c:Contribution=JSON.parse(e.input);
  const gate=canStoreInbox(p,c.source.ref,c.privacy,api.policy);
  return api.active(p)&&gate.allowed&&gate.zone==='private'&&canFile(p,c.source.ref,c.privacy,api.policy)&&canRead(p,c.source.ref,c.privacy,api.policy);
}
export function authorizedHub(path:string,body:string,c:Contribution,allowNarrowerHub=false){
  const n=parseNote(path,body,'');
  const labels=n.privacy;
  return !!labels&&!n.invalidPrivacy&&labels.containsClientData===false&&labels.scope===c.privacy.scope&&
    (labels.portability===c.privacy.portability||(allowNarrowerHub&&labels.portability==='private'&&c.privacy.portability==='portable'))&&labels.sensitivity===c.privacy.sensitivity;
}

export function renderPlan(e:Lease,version:string,hubPath:string,hubText:string,
  prior?:{entry:Entry;body:string;duplicate:boolean},allowNarrowerHub=false):Plan{
  const c:Contribution=JSON.parse(e.input);
  const path=prior?.entry.target??posix.join(posix.dirname(hubPath),'m_'+randomUUID()+'.md');
  const target=prior?prior.body+(prior.duplicate?'':`\n\n## ${c.source.observedAt}\n\n${c.text}\n\nEvidence ${e.id} · ${c.source.ref} · ${c.confidence}\n`)
    :e.body.replace('\nstatus: inbox\n','\nstatus: filed\n')+connectionMarkdown(path,hubPath);
  const link=connectionMarkdown(hubPath,path);
  const after=hubText.includes(link.trim())?hubText:hubText+link;
  if(Buffer.byteLength(target)>2*1024*1024||Buffer.byteLength(after)>2*1024*1024)throw Error('SIZE_LIMIT');
  return {version,allowNarrowerHub,effect:!prior?'create':prior.duplicate?'duplicate':'append',parentId:prior?.entry.id,
    target:{path,before:prior?.body??null,after:target},hub:{path:hubPath,before:hubText,after},
    redirect:{path:e.path,before:e.body,after:'---\nstatus: filed\nmemory_id: '+e.id+'\n---\nFiled'+connectionMarkdown(e.path,path)}};
}

function guard(api:Intake,e:Lease,plan:Plan){
  const valid=api.db.prepare('SELECT id FROM memory_entries WHERE id=? AND rev=? AND lease=? AND expires>?').get(e.id,e.rev,e.lease,Date.now());
  if(!valid||!eligible(api,e)||plan.version!==api.policy.version||!isManagedMemory(plan.target.path)||
    plan.redirect.path!==e.path||plan.redirect.before!==e.body||posix.dirname(plan.hub.path)!==posix.dirname(plan.target.path))throw Error('STALE_PLAN');
  if(plan.parentId){
    const prior=api.get(plan.parentId);
    if(!prior||prior.owner!==e.owner||prior.target!==plan.target.path||!eligible(api,prior))throw Error('STALE_PLAN');
  }
}
async function publish(api:Intake,change:Change,check:()=>void){
  const dest=await safePath(api.store.vault,change.path,true);
  const current=await readOptional(dest);
  if(current===change.after)return;
  if(current!==change.before)throw Error('REVISION_CHANGED');
  check();
  if(current===null)await createNoteFile(dest,change.after);
  else{
    const temp=dest+'.'+randomUUID()+'.tmp';
    try{
      await createNoteFile(temp,change.after);
      if(await readOptional(dest)!==current)throw Error('REVISION_CHANGED');
      check();await rename(temp,dest);await syncDirectory(dirname(dest));
    }finally{await unlink(temp).catch(()=>{});}
  }
  api.store.index.invalidate();
  if(await readOptional(dest)!==change.after)throw Error('READBACK_FAILED');
}

// The caller holds the single vault writer lock. No network requests here.
// Persist the exact original and rendered bytes before publishing any step.
export async function commitPlan(api:Intake,e:Lease,plan:Plan){
  const check=()=>guard(api,e,plan);
  check();
  const read=async(path:string)=>readOptional(await safePath(api.store.vault,path,true));
  const source=await read(e.path);
  if(source!==e.body&&(!e.plan||source!==plan.redirect.after))throw Error('SOURCE_CHANGED');
  const hub=await read(plan.hub.path);
  if(!hub||!authorizedHub(plan.hub.path,hub,JSON.parse(e.input),plan.allowNarrowerHub))throw Error('HUB_CHANGED');
  if(hub!==plan.hub.before&&hub!==plan.hub.after){
    if(!e.plan||await read(plan.target.path)!==plan.target.after)throw Error('HUB_CHANGED');
    // Only the hub may be rebased. Preserve every newer byte.
    const link=connectionMarkdown(plan.hub.path,plan.target.path);
    plan.hub={path:plan.hub.path,before:hub,after:hub.includes(link.trim())?hub:hub+link};
  }
  const notes=await api.store.index.refresh();
  const resolver=createNoteResolver([...notes.filter(n=>n.path!==plan.target.path),parseNote(plan.target.path,plan.target.after,'')]);
  for(const [from,to] of [[plan.hub,plan.target],[plan.target,plan.hub],[plan.redirect,plan.target]]){
    if(!rawLinks(from.after).some(raw=>resolver(from.path,raw)===to.path))throw Error('UNRESOLVED_LINK');
  }
  check();
  api.db.prepare("UPDATE memory_entries SET plan=?,filing='applying' WHERE id=? AND lease=?").run(JSON.stringify(plan),e.id,e.lease);
  await publish(api,plan.target,check);
  await publish(api,plan.hub,check);
  if(await read(plan.target.path)!==plan.target.after||await read(plan.hub.path)!==plan.hub.after)throw Error('READBACK_FAILED');
  await publish(api,plan.redirect,check);
  for(const f of [plan.redirect,plan.target,plan.hub])if(await read(f.path)!==f.after)throw Error('READBACK_FAILED');
  check();
  api.db.exec('BEGIN IMMEDIATE');
  try{
    api.db.prepare("UPDATE memory_entries SET status='filed',filing=?,target=?,lease=NULL,expires=NULL,reason=NULL WHERE id=? AND lease=?")
      .run(plan.effect==='append'?'consolidated':plan.effect==='duplicate'?'duplicate':'filed',plan.target.path,e.id,e.lease);
    api.db.prepare('INSERT OR REPLACE INTO memory_targets(path,rev) VALUES(?,?)').run(plan.target.path,revision(plan.target.after));
    api.db.exec('COMMIT');
  }catch(err){api.db.exec('ROLLBACK');throw err;}
  await api.store.index.refresh();
}
