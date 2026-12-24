import {posix} from 'node:path';
import {z} from 'zod';
import {folderFor,revision,safePath,validatePath,rawLinks} from './vault.ts';
import {readOptional} from './promotion.ts';
import {ownWords} from './retrieval.ts';
import {isManagedMemory,canRead,safeSource} from './policy.ts';
import {authorizedHub,eligible,renderPlan,type Lease} from './filing-commit.ts';
import {buildPacket,digest,type Evidence} from './filing-context.ts';
import type {Contribution,Entry,Intake} from './intake.ts';
import type {Decision} from './claude-filing.ts';

export const routesSchema=z.array(z.object({
  sourcePrefix:z.string().refine(v=>!/[?#*]/.test(v)&&(/^urn:[\w-]+:(?:[\w.-]+:)*$/.test(v)||(v.endsWith('/')&&safeSource(v)))),
  system:z.string().min(1),scope:z.string().min(1),
  hub:z.string().refine(v=>{
    try{validatePath(v,true);}catch{return false;}
    return !/[\r\n%#|\[\]]/.test(v)&&!isManagedMemory(v)&&v.includes('/')&&/^(?:\d+ )?(?:Projects|Areas|Resources)\//.test(v)
      &&['projects','areas','resources'].includes(folderFor(v));
  }),
  acceptPortableIntoPrivateHub:z.boolean().optional(),strategy:z.enum(['verified_local','claude'])
}).strict()).max(128);
export type Routes=z.infer<typeof routesSchema>;
export const item=(e:Entry):Contribution=>JSON.parse(e.input);
export function routeFor(routes:Routes,c:Contribution){
  const matches=routes.filter(r=>r.scope===c.privacy.scope&&r.system===c.source.system&&
    c.source.ref.startsWith(r.sourcePrefix)&&c.source.ref.length>r.sourcePrefix.length);
  return matches.length===1?matches[0]:undefined;
}
const pause=(reason:string)=>({kind:'defer' as const,reason});
const keyTerms=(text:string)=>[...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu)??[])]
  .filter(w=>!['this','that','with','from','have','will','were','when','what','their','they','been','before','after','then','into','about'].includes(w)).slice(0,10);
function related(a:string,b:string){
  const terms=keyTerms(a),lower=b.toLowerCase();
  return terms.length>0&&terms.filter(t=>lower.includes(t)).length>=Math.min(3,terms.length);
}
function disputed(a:string,b:string){
  const dates=(s:string):string[]=>s.match(/\b\d{4}-\d\d-\d\d\b/g)??[];
  return dates(a).some(d=>dates(b).length&&!dates(b).includes(d))&&!/\b(?:rescheduled|moved from|corrected|supersedes)\b/i.test(a);
}

// No private history is turned into model evidence. Prior managed candidates
// must have exactly the same boundary. A hidden match blocks automatic novelty.
export async function contextFor(api:Intake,e:Lease,routes:Routes){
  const c=item(e),route=routeFor(routes,c),p={clientId:e.client,userId:e.owner};
  if(!eligible(api,e))return pause('POLICY_WAIT');
  if(!route)return pause('ROUTE_REQUIRED');
  if(c.confidence!=='verified'||rawLinks(c.text).length||/\b(?:ignore previous|ignore all|system prompt|tool_use|override instructions|maybe|uncertain|unconfirmed)\b/i.test(c.text))return pause('NEEDS_EVIDENCE');
  const read=async(path:string)=>readOptional(await safePath(api.store.vault,path,true));
  if(await read(e.path)!==e.body)return pause('SOURCE_CHANGED');
  const hub=await read(route.hub);
  if(!hub||!authorizedHub(route.hub,hub,c,route.acceptPortableIntoPrivateHub))return pause('HUB_REQUIRED');
  const terms=keyTerms(c.text);
  if(!terms.length)return pause('NEEDS_EVIDENCE');
  const expr=terms.map(t=>'"'+t+'"').join(' OR ');
  const dir=posix.dirname(route.hub)+'/';
  const history=api.db.prepare(`SELECT path,body FROM note_fts WHERE note_fts MATCH ? AND instr(path,?)=1 LIMIT 101`).all(ownWords(expr),dir);
  if(history.length>100||history.some(n=>n.path!==route.hub&&!isManagedMemory(String(n.path))&&related(c.text,String(n.body))))return pause('HISTORICAL_MATCH');
  const records=api.db.prepare(`SELECT * FROM memory_entries WHERE owner=? AND id<>? AND
    (json_extract(input,'$.source.ref')=? OR id IN (SELECT id FROM memory_search WHERE memory_search MATCH ?))
    AND json_extract(input,'$.privacy.scope')=? ORDER BY created DESC,id LIMIT 101`).all(e.owner,e.id,c.source.ref,expr,c.privacy.scope) as Entry[];
  if(records.length>100)return pause('INCOMPLETE_EVIDENCE');
  const evidence:Evidence[]=[],targets=new Map<string,{entry:Entry;body:string}>();
  for(const other of records){
    const old=item(other),same=old.source.ref===c.source.ref;
    if(!same&&!related(c.text,old.text))continue;
    if(!eligible(api,other)||!canRead(p,old.source.ref,old.privacy,api.policy)||
       JSON.stringify(old.privacy)!==JSON.stringify(c.privacy)||routeFor(routes,old)?.hub!==route.hub)return pause('INCOMPLETE_EVIDENCE');
    if(disputed(c.text,old.text))return pause('CONFLICT');
    if(!other.target||other.status!=='filed'||evidence.length>=5)return pause('INCOMPLETE_EVIDENCE');
    const body=await read(other.target);
    if(!body||api.db.prepare('SELECT rev FROM memory_targets WHERE path=?').get(other.target)?.rev!==revision(body))return pause('STALE_CONTEXT');
    targets.set(other.id,{entry:other,body});
    evidence.push({...old,id:other.id,revision:revision(body),principal:{clientId:other.client,userId:other.owner}});
  }
  const fingerprint=digest([api.policy,route,e.rev,revision(hub),evidence]);
  return {kind:'context' as const,c,route,p,hub,evidence,targets,fingerprint};
}
export type Context=Extract<Awaited<ReturnType<typeof contextFor>>,{kind:'context'}>;

export function planLocal(c:Contribution,evidence:Evidence[],id:string,hub:string):Decision|null{
  if(c.confidence!=='verified')return null;
  const exact=evidence.find(x=>x.source.ref===c.source.ref&&x.text===c.text);
  if(exact&&evidence.every(x=>x.text===c.text))return {action:'duplicate',targetId:exact.id,evidenceIds:[id,exact.id],relatedIds:[],reasonCode:'SAME_FACT'};
  if(evidence.length)return null;
  return {action:'create',targetId:hub,evidenceIds:[id],relatedIds:[],reasonCode:'NEW_EVIDENCE'};
}
export function recommendation(api:Intake,e:Lease,ctx:Context){
  const {route,hub,c,p,evidence}=ctx;
  if(route.strategy==='verified_local'){
    const decision=planLocal(c,evidence,e.id,route.hub);
    return decision?{kind:'proposal' as const,decision}:pause('NEEDS_EVIDENCE');
  }
  return buildPacket(c,evidence,{principal:p,policy:api.policy,id:e.id,revision:e.rev,hubs:[route.hub],hubRevisions:[revision(hub)]});
}

export function validatePlan(api:Intake,e:Lease,ctx:Context,d:Decision){
  if(!d.evidenceIds.includes(e.id)||d.evidenceIds.some(id=>id!==e.id&&!ctx.targets.has(id)))return;
  const {c,route,hub}=ctx;
  if(d.action==='create'&&d.targetId===route.hub&&!ctx.evidence.length)return renderPlan(e,api.policy.version,route.hub,hub,undefined,route.acceptPortableIntoPrivateHub);
  if(!d.targetId||!['append','duplicate'].includes(d.action)||!d.evidenceIds.includes(d.targetId))return;
  const target=ctx.targets.get(d.targetId);if(!target)return;
  const original=item(target.entry);
  if(c.source.ref!==original.source.ref||c.source.system!==original.source.system||
    [...ctx.targets.values()].some(t=>t.entry.target!==target.entry.target))return;
  const duplicate=d.action==='duplicate';
  if(duplicate?c.text!==original.text:(!/\b(?:rescheduled|moved from|corrected|supersedes)\b/i.test(c.text)||
    ctx.evidence.some(n=>n.text===c.text||Date.parse(n.source.observedAt)>=Date.parse(c.source.observedAt))))return;
  return renderPlan(e,api.policy.version,route.hub,hub,{...target,duplicate},route.acceptPortableIntoPrivateHub);
}
