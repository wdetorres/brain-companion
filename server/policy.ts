import { z } from 'zod';

export type Principal = { userId:string; clientId:string };
export type SourceClass = string;
export type Labels = { scope:string; sensitivity:string; portability:string; containsClientData:boolean };
export type Admission = { allowed:true; zone:'private'|'restricted' } | { allowed:false; code:'RETENTION_DENIED' };

export class RetentionDenied extends Error {
  readonly code = 'RETENTION_DENIED';
  // reason names the failed check and where it failed. It never repeats the
  // blocked value itself, so it is safe to return to the calling agent.
  readonly reason?:string;
  constructor(reason?:string){super('RETENTION_DENIED: Outside the authorized storage privacy scope. Keep the source at origin.'+(reason?' Reason: '+reason:''));this.reason=reason;}
}

// Content classification is a responsibility of the approved source lane. Reject
// security material (secrets, codes, card, bank and ID numbers) in addition to the
// mandatory boundary labels.
// Only security material is blocked. Personal details the owner chose to keep
// (email addresses, phone numbers, home addresses, health or money notes) are
// allowed. Client data is still governed by the contains_client_data label.
const secretLabel=String.raw`api[_ -]?key|password|passwd|passcode|pass[_ -]?phrase|client[_ -]?secret|secret[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|pin(?:[_ -]?code)?|otp|one[_ -]?time[_ -]?(?:code|password|pin)|verification[_ -]?code|security[_ -]?code|(?:2fa|mfa|totp)[_ -]?(?:code|secret)?|backup[_ -]?codes?|recovery[_ -]?(?:codes?|phrase|key)|seed[_ -]?phrase|mnemonic|cvv|cvc`;
const idLabel=String.raw`ssn|social[_ -]?security(?:[_ -]?number)?|tin|tax[_ -]?(?:id|identification)(?:[_ -]?number)?|passport(?:[_ -]?(?:number|no))?|driver'?s?[_ -]?licen[cs]e(?:[_ -]?(?:number|no))?|national[_ -]?id|philsys|psn|umid|sss[_ -]?(?:number|no)|crn`;
const accountLabel=String.raw`(?:bank[_ -]?)?account[_ -]?(?:number|no)|acct[_ -]?(?:number|no)|routing[_ -]?(?:number|no)|card[_ -]?(?:number|no)`;
function luhn(digits:string):boolean {
  if(digits.length<13||digits.length>19||/^(\d)\1+$/.test(digits))return false;
  let sum=0;
  for(let i=0;i<digits.length;i++){let d=+digits[digits.length-1-i];if(i%2){d*=2;if(d>9)d-=9;}sum+=d;}
  return sum%10===0;
}
function luhnCard(value:string):boolean {
  // Standalone numbers only: digits inside links, ids or words (thread-f:123...)
  // are not card numbers. Unseparated runs must be 15 or 16 digits long.
  for(const m of value.matchAll(/(?<![\w:/=#.?&+-])\d+(?:[ -]\d+)*(?![\w-])/g)){
    const groups=m[0].split(/[ -]/);
    if(groups.length===1){if((groups[0].length===15||groups[0].length===16)&&luhn(groups[0]))return true;continue;}
    // Try every run of whole groups, so a card followed by its expiry month
    // (4111 1111 1111 1111 01) or preceded by another number is still found.
    for(let a=0;a<groups.length;a++){
      let digits='';
      for(let b=a;b<groups.length;b++){
        digits+=groups[b];
        if(digits.length>19)break;
        if((b>a||digits.length===15||digits.length===16)&&luhn(digits))return true;
      }
    }
  }
  return false;
}
// IBANs carry letters after the check digits, so they get their own check:
// country code, two check digits, then the account part, validated by mod 97.
function mod97(compact:string):boolean {
  if(compact.length<15||compact.length>34)return false;
  let rest=0;
  for(const ch of compact.slice(4)+compact.slice(0,4)){const n=/\d/.test(ch)?ch:String(ch.charCodeAt(0)-55);for(const d of n)rest=(rest*10+ +d)%97;}
  return rest===1;
}
function iban(value:string):boolean {
  // Unlabelled: an upper-case IBAN, compact or in groups of four, checked whole.
  for(const m of value.matchAll(/\b[A-Z]{2}\d{2}(?:[A-Z\d]{11,30}|(?: [A-Z\d]{4}){2,7}(?: [A-Z\d]{1,4})?)\b/g))
    if(mod97(m[0].replace(/ /g,'')))return true;
  // Labelled: any case, and trailing words may follow, so every length is tried.
  for(const m of value.matchAll(/\biban\b\s*(?:(?:number|no)\.?\s*)?[:=#]?\s*([a-z]{2}[ \t-]*\d{2}[a-z\d \t-]{11,80})/gi)){
    const compact=m[1].replace(/[ \t-]/g,'').toUpperCase();
    for(let n=15;n<=Math.min(34,compact.length);n++)if(mod97(compact.slice(0,n)))return true;
  }
  return false;
}
// A labelled ID counts only when the value after the label looks like an ID:
// one token (spaces only between digit groups, any number of them) with at
// least four digits.
function labelledId(value:string):boolean {
  for(const m of value.matchAll(new RegExp(String.raw`\b(?:${idLabel})\s*[:=#]\s*([a-z\d](?:[a-z\d-]|[ \t]+(?=\d))*)`,'gi'))){
    const token=m[1];
    if(token.length>=5&&(token.match(/\d/g)?.length??0)>=4)return true;
  }
  return false;
}
const prohibitedKinds:[string,(value:string)=>boolean][]=[
  ['a private key',v=>/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i.test(v)],
  ['a bearer token',v=>/\bBearer\s+[a-z\d._~+/-]{12,}/i.test(v)],
  ['an API key or access token',v=>/\b(?:sk-(?:ant-)?|gh[pousr]_|github_pat_)[a-z\d_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[a-z\d-]{10,}|\bAIza[\w-]{35}/i.test(v)],
  ['a password, code or other secret',v=>new RegExp(String.raw`\b(?:${secretLabel})\s*[:=]\s*\S+`,'i').test(v)],
  ['a card number',luhnCard],
  ['a bank or card account number',v=>iban(v)||new RegExp(String.raw`\b(?:${accountLabel})\s*[:=#]\s*[a-z]{0,4}[\d][\d -]{4,}`,'i').test(v)],
  ['a government ID number',v=>/\b\d{3}-\d{2}-\d{4}\b|\b\d{3}-\d{3}-\d{3}(?:-\d{3,5})?\b/.test(v)
    ||labelledId(v)],
];
// Names the kind of blocked material without returning the matched text.
export function prohibitedKind(value:string):string|undefined {
  return prohibitedKinds.find(([,matches])=>matches(value))?.[0];
}
export function hasProhibitedMaterial(value:string):boolean {
  return prohibitedKind(value)!==undefined;
}

// Only whole source namespaces can be configured. Check the original URI as
// well as its parsed form so traversal and authority tricks cannot change lanes.
export function safeSource(uri:string):boolean {
  if(uri.length>2000 || /[\s\\\x00-\x1f\x7f]|[?&#](?:token|key|auth|sig|signature|access_token|password)=/i.test(uri) || hasProhibitedMaterial(uri))return false;
  try{
    if(/%2e|%2f|%5c/i.test(uri.split(/[?#]/,1)[0])||/[\x00-\x1f\x7f\\]|[?&#](?:token|key|auth|sig|signature|access_token|password)=/i.test(decodeURIComponent(uri)))return false;
  }catch{return false;}
  if(/^urn:[a-z0-9][a-z0-9-]*:.+$/i.test(uri)){
    try{return !hasProhibitedMaterial(decodeURIComponent(uri))&&!/[\s\\\x00-\x1f\x7f]/.test(decodeURIComponent(uri));}catch{return false;}
  }
  if(!/^(?:https?|obsidian):\/\//.test(uri))return false;
  try{
    const url=new URL(uri);
    return !!url.host && !url.username && !url.password && !/\/(?:\.|\.\.)(?:\/|$)/.test(uri) && !hasProhibitedMaterial(decodeURIComponent(uri));
  }catch{return false;}
}

const identifier=z.string().min(1).max(256).regex(/^\S+$/);
const sourcePrefix=z.string().min(5).max(2000).refine(value=>
  !/[?#*]/.test(value) && (/^urn:[a-z0-9][a-z0-9-]*:(?:[a-z0-9._-]+:)*$/i.test(value)
  || (value.endsWith('/') && safeSource(value) && !value.startsWith('urn:'))),'Use an explicit URI namespace');
const grantSchema=z.object({
  clientId:identifier,
  sources:z.array(sourcePrefix).min(1).max(128),
  scopes:z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).min(1).max(128),
  content:z.literal('approved_synthesis'),
  actions:z.array(z.enum(['inbox','read','claude','file','restricted','jev'])).min(1).max(6),
  profile:z.enum(['legacy','v2']).optional(),
}).strict();
export const intakePolicySchema=z.object({
  version:identifier,ownerId:identifier.optional(),vaultReaders:z.array(identifier).max(512).optional(),grants:z.array(grantSchema).max(512),
}).strict().refine(p=>!p.vaultReaders?.length||!!p.ownerId,'Vault reads require a pinned owner').refine(p=>p.grants.every(g=>p.grants.every(other=>g.clientId!==other.clientId || (g.profile??'legacy')===(other.profile??'legacy'))),'A client must have one profile');
export type IntakePolicy=z.infer<typeof intakePolicySchema>;
type Grant=IntakePolicy['grants'][number];
const known=new Set(['normal','private','high','internal','public','personal']);

function grants(p:Principal,source:SourceClass,labels:Labels,policy:IntakePolicy):Grant[] {
  if(!p?.clientId || !p.userId || (policy.ownerId && p.userId!==policy.ownerId)
    || labels.containsClientData!==false || !['private','portable'].includes(labels.portability)
    || !/^[a-z][a-z0-9_-]{0,63}$/.test(labels.sensitivity) || /^(?:client|raw|pii|secret|credential)/.test(labels.scope)
    || /^(?:client|secret|pii|credential|raw|forbidden|prohibited)/.test(labels.sensitivity) || !safeSource(source))return [];
  return policy.grants.filter(g=>g.clientId===p.clientId && g.content==='approved_synthesis'
    && g.scopes.includes(labels.scope) && g.sources.some(prefix=>source.startsWith(prefix)&&source.length>prefix.length));
}

// The authenticated OAuth subject is already pinned to the single vault owner.
// Optional ownerId adds an explicit deployment pin. Never infer identity from YAML.
export function canStoreInbox(p:Principal,source:SourceClass,labels:Labels,policy:IntakePolicy):Admission {
  for(const g of grants(p,source,labels,policy)){
    if(!g.actions.includes('inbox'))continue;
    if(known.has(labels.sensitivity))return {allowed:true,zone:'private'};
    if(labels.portability==='private' && g.actions.includes('restricted'))return {allowed:true,zone:'restricted'};
  }
  return {allowed:false,code:'RETENTION_DENIED'};
}
export function canRead(p:Principal,source:SourceClass,labels:Labels,policy:IntakePolicy):boolean {
  return known.has(labels.sensitivity) && grants(p,source,labels,policy).some(g=>g.actions.includes('read'));
}
export function canFile(p:Principal,source:SourceClass,labels:Labels,policy:IntakePolicy):boolean {
  return known.has(labels.sensitivity) && grants(p,source,labels,policy).some(g=>g.actions.includes('file'));
}
export function canSendToClaude(p:Principal,source:SourceClass,labels:Labels,policy:IntakePolicy):boolean {
  return labels.portability==='portable' && ['normal','public','personal'].includes(labels.sensitivity)
    && grants(p,source,labels,policy).some(g=>g.actions.includes('claude'));
}
export function canSendToJev(p:Principal,source:SourceClass,labels:Labels,policy:IntakePolicy):boolean {
  return labels.portability==='portable' && ['normal','public','personal'].includes(labels.sensitivity)
    && grants(p,source,labels,policy).some(g=>g.actions.includes('jev'));
}
export const isManagedMemory=(path:string)=>/(?:^|\/)m_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.md$/i.test(path);

export const hasMemoryMarker=(text:string)=>/^(?:memory_id|["']memory_id["'])\s*:/m.test(text);
export const managedNote=(n:{path:string;markdown:string})=>isManagedMemory(n.path)||hasMemoryMarker(n.markdown);

// Compatibility mode has its own storage rules. It deliberately has no model,
// confidence, evaluation or routing inputs. The older high-only switch stays narrow.
export function legacyCanStore(p:Principal|undefined,privacy:Omit<Labels,'containsClientData'> & { containsClientData?:boolean },
  options:{allowPrivatePersonalStorage:boolean;allowPrivateSynthesis:boolean;privateScopes:string[]}):boolean {
  const {scope,sensitivity,portability,containsClientData}=privacy;
  if(containsClientData===true)return false;
  if(portability==='private'){
    if(containsClientData!==false)return false;
    if(options.allowPrivatePersonalStorage && scope==='personal' && sensitivity==='high')return true;
    return !!p?.clientId && !!p.userId && options.allowPrivateSynthesis
      && options.privateScopes.includes(scope)
      && ['normal','private','high','internal'].includes(sensitivity);
  }
  return ['','portable'].includes(portability) && ['','normal','public','personal'].includes(sensitivity)
    && !/^(work|client|raw|secret|credential|pii)/.test(scope) && (!options.privateScopes.includes(scope)||scope==='personal'||scope==='career');
}
