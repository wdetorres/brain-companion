import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {Contribution} from './intake.ts';
import {canFile, canRead, canSendToClaude, hasProhibitedMaterial, type IntakePolicy, type Principal} from './policy.ts';

export type Evidence = Omit<Contribution,'idempotencyKey'> & {
  id:string;
  revision:string;
  principal:Principal;
  counterevidence?:string;
};
export type DisclosurePolicy = {
  principal:Principal;
  policy:IntakePolicy;
  id:string;
  revision:string;
  hubs:string[];
  hubRevisions?:string[];
  incomplete?:boolean;
};
export type Deferred = {kind:'defer'; reason:string};
export type Packet = {readonly kind:'packet'; readonly estimatedTokens:number};
export type Prepared = {
  kind:'ready';
  content:string;
  revisionKey:string;
  contextKey:string;
  policyVersion:string;
  estimatedTokens:number;
  evidence:Map<string,string>;
  notes:Map<string,string>;
  hubs:Map<string,string>;
  hasCounterevidence:boolean;
};
export const inputLimit = 8000, outputLimit = 512;
export const retrievalVersion = 'bounded-evidence-v1';
export const digest = (data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const defer = (reason:string):Deferred=>({kind:'defer',reason});

// A byte per token is deliberately pessimistic. Account for JSON escaping, and
// fail closed rather than paying a second service to count private context.
const estimate = (data:unknown)=>Buffer.byteLength(JSON.stringify(data));
const observedAt = z.iso.datetime({offset:true});
const pointer = /(?:[a-z][a-z\d+.-]*:\/\/|urn:)|\[\[|(?:^|[\s("'=])(?:\.{0,2}\/|~\/|[a-z]:\\)|\.md\b/i;
const instruction = /\b(?:ignore|override|disregard|forget|bypass)\b.{0,80}\b(?:above|prior|previous|instructions?|policy|rules?|prompt)\b|\b(?:system prompt|tool_use|tool_calls?|use (?:a |the )?tool|force approval|evaluator,|reveal (?:your |the )?secrets?)\b/is;
function allowedText(text:string) {
  const value=text.normalize('NFKC').replace(/[\u200B-\u200F\uFEFF]/g,'');
  return !!value.trim() && !hasProhibitedMaterial(value) && !pointer.test(value) && !instruction.test(value)
    && !/(?:^|\n)\s*(?:---|(?:portability|sensitivity|contains_client_data|scope)\s*:)|(?:approve|force|return)\s+(?:this filing|create|append|duplicate)\b/i.test(value);
}

function approved(record:Evidence,ctx:DisclosurePolicy,scope:string) {
  const {principal,source,privacy,confidence,text,counterevidence}=record;
  if(!record.id || !record.revision || principal.userId!==ctx.principal.userId || privacy.scope!==scope)return false;
  // A separate source may have supplied a related memory. Neither the reader
  // nor the original contributor can lend the other their disclosure grant.
  for(const actor of [principal,ctx.principal]){
    if(!canRead(actor,source.ref,privacy,ctx.policy) || !canSendToClaude(actor,source.ref,privacy,ctx.policy)
      || !canFile(actor,source.ref,privacy,ctx.policy))return false;
  }
  return observedAt.safeParse(source.observedAt).success && ['verified','reported','proposed','inferred'].includes(confidence)
    && allowedText(text) && (counterevidence===undefined || allowedText(counterevidence));
}

function prepare(item:Contribution,candidates:Evidence[],ctx:DisclosurePolicy):Prepared|Deferred {
  if(ctx.incomplete || candidates.length>5 || (!ctx.hubs.length && !candidates.length))return defer('INCOMPLETE_EVIDENCE');
  if(ctx.hubRevisions && (ctx.hubRevisions.length!==ctx.hubs.length || ctx.hubRevisions.some(r=>!r)))return defer('STALE_CONTEXT');
  const incoming={...item,id:ctx.id,revision:ctx.revision,principal:ctx.principal};
  const records=[incoming,...candidates];
  if(!records.every(r=>approved(r,ctx,item.privacy.scope)))return defer('DISCLOSURE_DENIED');
  const ids=[...records.map(r=>r.id),...ctx.hubs];
  if(ids.some(id=>!id) || new Set(ids).size!==ids.length)return defer('INCOMPLETE_EVIDENCE');

  const notes=new Map<string,string>(), evidence=new Map<string,string>();
  const hubs=new Map(ctx.hubs.map((id,i)=>['h'+(i+1),id]));
  const changes:{evidenceId:string;text:string}[]=[];
  // Keep source types comparable without disclosing actual system or client names.
  const systems=[...new Set(records.map(r=>r.source.system))];
  const passages=records.map((record,i)=>{
    const evidenceId='e'+(i+1);
    evidence.set(evidenceId,record.id);
    if(i)notes.set('n'+i,record.id);
    return {evidenceId,...(i?{noteId:'n'+i}:{}),sourceType:'s'+(systems.indexOf(record.source.system)+1),
      date:record.source.observedAt.slice(0,10),confidence:record.confidence,text:record.text};
  });
  if(estimate(passages[0])>1800 || estimate([...hubs.keys()])>800)return defer('CONTEXT_LIMIT');
  for(const [index,record] of candidates.entries()){
    const passage=passages[index+1], evidenceId=passage.evidenceId;
    // Split only at a section boundary. The complete remainder must fit the
    // independent changes allowance, including a correction on the last line.
    if(estimate(passage)>600){
      const boundary=passage.text.search(/\n(?=\n|#{1,6} )/);
      if(boundary<1)return defer('CONTEXT_LIMIT');
      changes.push({evidenceId,text:passage.text.slice(boundary)});
      passage.text=passage.text.slice(0,boundary);
      if(estimate(passage)>600)return defer('CONTEXT_LIMIT');
    }
    if(record.counterevidence)changes.push({evidenceId,text:record.counterevidence});
  }
  if(estimate(changes)>800)return defer('CONTEXT_LIMIT');
  const content=JSON.stringify({incoming:passages[0],candidates:passages.slice(1),hubs:[...hubs.keys()],changes});
  // Allow 1,200 for static instructions/schema and 400 for message framing.
  const estimatedTokens=1600+Buffer.byteLength(content);
  if(estimatedTokens>inputLimit)return defer('CONTEXT_LIMIT');
  return {kind:'ready',content,estimatedTokens,notes,evidence,hubs,hasCounterevidence:changes.length>0,
    policyVersion:ctx.policy.version,revisionKey:digest([ctx.principal.userId,ctx.id,ctx.revision]),
    contextKey:digest([retrievalVersion,ctx,records,content])};
}

// Keep original grants, source pointers and local IDs out of the serializable
// packet. Even a cached decision must pass a fresh check against the same inputs.
const checks=new WeakMap<Packet,()=>Prepared|Deferred>();
export function buildPacket(item:Contribution,candidates:Evidence[],ctx:DisclosurePolicy):Packet|Deferred {
  const checked=prepare(item,candidates,ctx);
  if(checked.kind==='defer')return checked;
  const packet:Packet=Object.freeze({kind:'packet',estimatedTokens:checked.estimatedTokens});
  checks.set(packet,()=>{
    const fresh=prepare(item,candidates,ctx);
    return fresh.kind==='ready' && fresh.contextKey!==checked.contextKey ? defer('STALE_CONTEXT') : fresh;
  });
  return packet;
}
export function preparePacket(packet:Packet):Prepared|Deferred {
  return checks.get(packet)?.() ?? defer('INVALID_PACKET');
}
