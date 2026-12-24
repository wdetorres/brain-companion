import {posix} from 'node:path';
import {randomUUID} from 'node:crypto';
import {parse,stringify} from 'yaml';
import {z} from 'zod';
import {connectionMarkdown,createNoteResolver} from '../src/links.ts';
import type {FilingResult,Note,Operation,Source,WorkItem} from '../src/shared.ts';
import {dayKey} from './filing-worker.ts';
import {routesSchema} from './filing-rules.ts';
import {hasProhibitedMaterial,managedNote,type Principal} from './policy.ts';
import {relinkPlan} from './promotion.ts';
import type {BrainStore} from './store.ts';
import {folderFor,parseNote,revision,validatePath} from './vault.ts';

const label=z.string().regex(/^[a-z0-9_-]{1,64}$/);
const config=z.object({
  routes:z.array(z.object({
    scope:label,hubScope:label,sensitivity:z.enum(['normal','private','high','internal']),
    hub:routesSchema.element.shape.hub
  }).strict()).min(1).max(128),
  approved:z.array(z.object({operationId:z.uuid(),revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(100).default([])
}).strict();
type Settings=z.infer<typeof config>;
// Extra routes can be added without rewriting the main filing setting.
// An invalid extra list is ignored so the existing routes keep working.
// A route that overlaps an existing one makes both ambiguous, which holds
// those notes in the Inbox rather than filing them in the wrong place.
export function withExtraRoutes(raw:string,extra?:string){
  if(!extra)return raw;
  try{
    const routes=config.shape.routes.parse(JSON.parse(extra));
    const base=JSON.parse(raw);
    const merged=JSON.stringify({...base,routes:[...(Array.isArray(base?.routes)?base.routes:[]),...routes]});
    config.parse(JSON.parse(merged));
    return merged;
  }catch{
    console.warn(JSON.stringify({event:'brain_inbox_extra_routes_ignored',reason:'invalid_configuration'}));
    return raw;
  }
}
type Plan={nonce:string;moveNonce?:string;id:string;job:string;hub:string;day:string;stage:string;target:string};
type Route=Settings['routes'][number];
type Actions=Parameters<Parameters<BrainStore['fileOne']>[0]>[0];
class Hold extends Error{}
function requireCheck(value:unknown,reason:string):asserts value{if(!value)throw new Hold(reason);}
function boundary(note:Note,scope:string,sensitivity:string){
  const p=note.privacy;
  return p?.scope===scope&&p.sensitivity===sensitivity&&p.portability==='private'&&p.containsClientData===false
    &&!note.invalidPrivacy&&!managedNote(note)&&!hasProhibitedMaterial(note.markdown);
}

// A note can name where it belongs with a Parent line, for example
// "Parent: [[01 Projects/Client/Client]]". Filing follows that page when it
// is a hub the route's hub scope allows, so a new project folder needs no
// setting. Links inside code are ignored.
const hubTypes=new Set(['project','hub','index','area','moc']);
function frontmatter(note:Note):Record<string,unknown>{
  const m=note.markdown.slice(0,note.markdown.length-note.body.length).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if(!m)return {};
  try{const v=parse(m[1],{maxAliasCount:0});return v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};}
  catch{return {};}
}
export function namedParents(note:Note,notes:Note[]):string[]{
  const resolve=createNoteResolver(notes),out:string[]=[];
  const body=note.body.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|(`+)[\s\S]*?\1/g,'');
  // Only the link right after "Parent:" names the home. Links later on the
  // same line, such as "Related: [[...]]", are just related pages.
  for(const m of body.matchAll(/^[ \t>*-]*\**Parent\**:\**[ \t]*\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/gim)){
    const path=resolve(note.path,m[1].trim());
    if(path&&path!==note.path&&!out.includes(path))out.push(path);
  }
  return out;
}
// A capture whose frontmatter omits `sources` is checked against the
// authenticated create receipt instead. The filed copy then records those
// receipt sources in its frontmatter so provenance travels with the note.
function sourcesMatch(note:Note,receipt:Source[],declared:boolean){
  if(!declared)return receipt.length>0;
  return note.sources.length===receipt.length&&receipt.every((s,i)=>
    s.uri===note.sources[i].uri&&s.title===note.sources[i].title&&s.observedAt===note.sources[i].observedAt);
}
// Two notes about different events often cite the same channel or inbox
// link. Only a note that already holds every source of this capture,
// observed at the same time, counts as a likely duplicate.
function sameSources(existing:Source[],receipt:Source[]){
  return receipt.length>0&&receipt.every(t=>existing.some(s=>s.uri===t.uri&&s.observedAt===t.observedAt));
}
function declaresSources(markdown:string){
  const fm=markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if(!fm)return false;
  const meta=parse(fm[1],{maxAliasCount:0});
  return !!meta&&typeof meta==='object'&&!Array.isArray(meta)&&'sources' in meta;
}
function withSources(header:string,sources:Source[]){
  const list=sources.map(s=>({uri:s.uri,title:s.title,observedAt:s.observedAt,...(s.excerpt?{excerpt:s.excerpt}:{})}));
  return header.replace(/(\r?\n)---(\r?\n)?$/,(_m,nl:string,end:string|undefined)=>nl+stringify({sources:list},{lineWidth:0})+'---'+(end??''));
}
function prepared(source:Note,notes:Note[],hub:string,day:string,pinned:boolean,receipt:Source[]=[]){
  let header=source.markdown.slice(0,-source.body.length);
  const fields=parse(header.split(/\r?\n/).slice(1,-2).join('\n'),{maxAliasCount:0});
  requireCheck(fields?.status==='inbox'&&/^status: inbox\r?$/m.test(header)&&!fields.reviewed&&
    (fields.confidence==='verified'||(pinned&&fields.confidence==='reported'))&&
    (pinned||(!('review_reason' in fields)&&typeof fields.type==='string'&&
      !/\b(?:uncertain|unconfirmed|conflicting|unverified|ignore previous|override instructions|system prompt)\b/i.test(source.body))),
    'NEEDS_EVIDENCE');
  requireCheck(source.body.trim()&&!source.unresolved.length,'CHECK_LINKS');
  const resolver=createNoteResolver(notes);
  // A revision-pinned migration may shorten explicit Inbox wikilinks only
  // when both forms resolve to exactly the same page before the move.
  let body=source.body;
  if(pinned&&body.includes('[[00 Inbox/'))requireCheck(!body.includes(String.fromCharCode(96))&&!body.includes('~~~'),'CHECK_LINKS');
  if(pinned)body=body.replace(/\[\[(00 Inbox\/([^/\]|#\n]+))(?=[\]|#])/g,(match,path,stem)=>{
    const resolved=resolver(source.path,path);
    return resolved&&resolver(source.path,stem)===resolved?'[['+stem:match;
  });
  if(!source.links.includes(hub))body+='\n\nParent: [['+hub.slice(0,-3)+']]\n';
  if(receipt.length&&!('sources' in (fields??{})))header=withSources(header,receipt);
  return header.replace(/^status: inbox/m,'status: reviewed\nreviewed: '+day)
    .replace(/^review_reason:/m,'inbox_review_reason:')+body;
}

// Original Inbox stages lack the immutable V2 envelope. Only an authenticated
// create receipt can opt in. No model or network client is reachable here.
export class InboxFiling {
  private readonly store:BrainStore;
  private readonly settings:Settings;
  private readonly active:(p:Principal)=>boolean;
  constructor(store:BrainStore,raw:string,active:(p:Principal)=>boolean){
    this.store=store;this.settings=config.parse(JSON.parse(raw));this.active=active;
    if(store.intakePolicy||store.writeMode!=='inbox-first'||!store.allowPrivateSynthesis)throw Error('Invalid filing policy');
    store.pinnedInbox=op=>!op.filingIntent&&this.settings.approved.some(p=>p.operationId===op.id&&p.revision===op.revision);
    store.db.exec(`CREATE TABLE IF NOT EXISTS inbox_filing(
      job TEXT PRIMARY KEY, day TEXT NOT NULL, plan TEXT);
      CREATE INDEX IF NOT EXISTS inbox_filing_day ON inbox_filing(day);`);
  }
  private homeHub(hub:Note|undefined,scope:string):hub is Note{
    const p=hub?.privacy,f=hub?frontmatter(hub):{};
    return !!hub&&['projects','areas','resources'].includes(folderFor(hub.path))&&(f.project===true||hubTypes.has(String(f.type)))
      &&p?.scope===scope&&p.portability==='private'&&p.containsClientData===false&&!hub.invalidPrivacy
      &&!managedNote(hub)&&!hasProhibitedMaterial(hub.markdown)&&!this.store.work.active('note:'+hub.path);
  }
  // Where a note goes: the one hub it names as Parent (a project hub wins over
  // an area hub), or else the route's hub. The hub gets a link back only when
  // it has the note's exact labels, so a note's name is never written into a
  // page with different labels. The note's own Parent link still points up.
  private placement(note:Note,notes:Note[],route:Route){
    const named=namedParents(note,notes).map(p=>notes.find(n=>n.path===p)).filter((h):h is Note=>this.homeHub(h,route.hubScope));
    const projects=named.filter(h=>folderFor(h.path)==='projects'),pick=projects.length?projects:named;
    const home=pick.length===1?pick[0].path:route.hub,hub=notes.find(n=>n.path===home);
    return {home,target:posix.dirname(home)+'/'+posix.basename(note.path),
      link:home===route.hub||!!hub&&boundary(hub,route.hubScope,route.sensitivity)};
  }
  private receipt(key:string){
    const row=this.store.db.prepare('SELECT payload FROM operations WHERE idem=?').get(key);
    if(row)return JSON.parse(String(row.payload)) as Operation;
  }
  private async process(a:Actions,job:WorkItem,day:string,previous:Plan|undefined,signal?:AbortSignal){
    const {store,settings}=this;
    let plan=previous,op:Operation|undefined,moved:Operation|undefined;
    const finish=(result:FilingResult)=>{
      const save=store.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)');
      for(const id of [job.id,op?.id,plan?.id])if(id)save.run('filing:'+id,JSON.stringify(result));
      const pending=plan&&result.status!=='filed'?JSON.stringify(plan):null;
      store.db.prepare('INSERT OR REPLACE INTO inbox_filing VALUES(?,?,?)').run(job.id,day,pending);
      return result.status;
    };
    try{
      const row=store.db.prepare(`SELECT i.clientId,i.userId,o.payload FROM intake_origins i JOIN operations o ON i.id=o.id
        WHERE i.path=? AND i.revision=? AND i.governed=0 ORDER BY o.rowid DESC LIMIT 1`).get(job.path,job.revision);
      requireCheck(row,'SOURCE_CHECK_REQUIRED');
      const original:Operation=JSON.parse(String(row.payload));
      op=original;
      requireCheck(original.status==='applied'&&original.path===job.path&&original.revision===job.revision&&
        original.expectedRevision===null&&original.before===null&&!original.undo&&!original.promotion&&
        (!plan||plan.id===original.id),'SOURCE_CHANGED');
      const pinned=settings.approved.some(p=>p.operationId===original.id&&p.revision===original.revision);
      requireCheck(original.filingIntent==='auto'||(pinned&&!original.filingIntent),'MANUAL_REVIEW');
      const principal={clientId:String(row.clientId),userId:String(row.userId)};
      const guard=()=>requireCheck(!signal?.aborted&&this.active(principal),'POLICY_WAIT');
      guard();
      const note=parseNote(job.path,original.proposed,'');
      const routes=settings.routes.filter(r=>r.scope===note.privacy?.scope&&r.sensitivity===note.privacy.sensitivity);
      requireCheck(routes.length===1,'ROUTE_REQUIRED');
      const route=routes[0],place=this.placement(note,a.notes,route),target=place.target;
      validatePath(target,true);
      requireCheck(/^00 Inbox\/[^/%#|\[\]\r\n]+\.md$/.test(note.path)&&boundary(note,route.scope,route.sensitivity)
        &&store.privateScopes.includes(route.scope)&&store.privateScopes.includes(route.hubScope),'POLICY_WAIT');
      requireCheck(sourcesMatch(note,original.sources,declaresSources(original.proposed)),'SOURCE_CHECK_REQUIRED');
      const checkHub=(notes:Note[])=>{
        const hub=notes.find(n=>n.path===place.home);
        if(!place.link){requireCheck(this.homeHub(hub,route.hubScope),'HUB_REQUIRED');return hub;}
        requireCheck(hub&&boundary(hub,route.hubScope,route.sensitivity)&&!store.work.active('note:'+place.home),'HUB_REQUIRED');
        requireCheck(hub.links.includes(target)||Buffer.byteLength(hub.markdown+connectionMarkdown(hub.path,target))<=131072,'HUB_TOO_LARGE');
        return hub;
      };
      if(plan){
        requireCheck(plan.target===target&&plan.hub===place.home,'ROUTE_CHANGED');
        const moveKey='move-'+(plan.moveNonce??plan.nonce);
        let prior=this.receipt(moveKey);
        if(prior?.status==='pending'){
          checkHub(a.notes);
          requireCheck(prior.engineSourceId===original.id&&prior.path===target&&prior.promotion?.sourceRevision===plan.stage,'CHECK_REQUIRED');
          await store.asPrincipal(principal,()=>a.recover(prior!.id,guard));
          a.notes=await a.refresh();
          prior=this.receipt(moveKey);
        }
        if(prior?.status==='needs_attention'&&!a.notes.some(n=>n.path===target)&&
          a.notes.some(n=>n.path===note.path&&n.revision===plan?.stage)){
          plan.moveNonce=randomUUID();
          store.db.prepare('UPDATE inbox_filing SET plan=? WHERE job=?').run(JSON.stringify(plan),job.id);
        }
        if(prior?.status==='applied'&&prior.path===target&&prior.revision===plan.stage)moved=prior;
      }
      return await store.asPrincipal(principal,async()=>{
        if(!moved){
          const current=a.notes.find(n=>n.path===note.path);
          let staged=plan&&this.receipt('stage-'+plan.nonce);
          if(staged?.status==='needs_attention'&&current?.revision===job.revision){
            plan=undefined;staged=undefined;
          }
          const currentJob=store.work.active('note:'+note.path);
          requireCheck(current&&currentJob?.kind==='inbox'&&currentJob.status==='open'&&currentJob.revision===current.revision&&
            (current.revision===job.revision||(staged?.status==='applied'&&current.revision===plan?.stage)),'SOURCE_CHANGED');
          checkHub(a.notes);
          const compare=(s:string)=>s.normalize('NFKC').trim().toLowerCase();
          requireCheck(!a.notes.some(n=>n.path!==note.path&&(compare(posix.basename(n.path))===compare(posix.basename(target))||
            compare(n.title)===compare(note.title)||compare(n.body)===compare(note.body)||
            sameSources(n.sources,original.sources))),'POSSIBLE_DUPLICATE');
          requireCheck(!current.unresolved.length,'CHECK_LINKS');
          if(!plan){
            const markdown=prepared(current,a.notes,place.home,day,pinned,original.sources);
            const destination=parseNote(target,markdown,'');
            requireCheck(relinkPlan(a.notes,current,destination),'CHECK_LINKS');
            plan={nonce:randomUUID(),id:original.id,job:job.id,hub:place.home,day,stage:destination.revision,target};
            store.db.prepare('INSERT OR REPLACE INTO inbox_filing VALUES(?,?,?)').run(job.id,day,JSON.stringify(plan));
          }
          const markdown=staged?.proposed??prepared(current,a.notes,place.home,plan.day,pinned,original.sources);
          const relinks=revision(markdown)===plan.stage&&relinkPlan(a.notes,current,parseNote(target,markdown,''));
          // Check every note to rewrite before the first write, so one note the
          // engine may not change cannot leave another pointing at a missing path.
          requireCheck(relinks&&relinks.every(path=>{
            const n=a.notes.find(x=>x.path===path);
            return n&&n.privacy&&!n.invalidPrivacy&&n.privacy.portability==='private'&&n.privacy.containsClientData===false&&
              store.privateScopes.includes(n.privacy.scope)&&!managedNote(n)&&!hasProhibitedMaterial(n.markdown)&&
              !store.work.active('note:'+path);
          }),'CHECK_LINKS');
          const sources=original.sources;
          const stage=staged??await a.stage({path:job.path,expectedRevision:job.revision,
            markdown,sources,idempotencyKey:'stage-'+plan.nonce},guard,original.id);
          requireCheck(stage.status==='applied'&&stage.revision===plan.stage,'STAGE_PENDING');
          // Point links in already-filed notes at the new path before the move.
          for(const path of relinks){
            const linker=a.notes.find(n=>n.path===path)!;
            const relinked=await a.relink(linker,job.path,target,sources,'relink-'+plan.nonce+'-'+revision(path).slice(0,16),guard,original.id);
            requireCheck(relinked.status==='applied'||relinked.status==='duplicate','RELINK_PENDING');
          }
          guard();
          const move=await a.move({sourcePath:job.path,path:target,markdown,sources,
            expectedRevision:stage.revision,idempotencyKey:'move-'+(plan.moveNonce??plan.nonce)},guard,original.id);
          requireCheck(move.status==='applied'&&move.revision===stage.revision,'MOVE_PENDING');
          moved=move;
        }
        const notes=await a.refresh(),hub=checkHub(notes);
        requireCheck(plan&&notes.some(n=>n.path===target&&n.revision===moved?.revision)&&
          !notes.some(n=>n.path===job.path),'TARGET_CHANGED');
        if(place.link&&!hub.links.includes(target)){
          const linked=await a.connect(hub,target,original.sources,'link-'+plan.nonce+'-'+randomUUID(),guard);
          requireCheck(linked.status==='applied'&&(await a.refresh()).find(n=>n.path===hub.path)?.links.includes(target),'LINK_PENDING');
        }
        return finish({status:'filed',reason:'VERIFIED',path:target,operationId:moved.id,revision:moved.revision});
      });
    }catch(error){
      const reason=error instanceof Hold?error.message:'CHECK_REQUIRED';
      return finish(moved?{status:'link_pending',reason,path:moved.path,revision:moved.revision,operationId:moved.id}:{status:'held',reason});
    }
  }
  // Notes this service filed before it honoured a note's named home are moved
  // there once. Only a note whose latest change is this service's own filing
  // write moves, so anything a person or another app edited stays put.
  private refileCandidates(){
    const seen=new Set<string>(),out:{moved:Operation;original:Operation}[]=[];
    for(const row of this.store.db.prepare("SELECT value FROM metadata WHERE key LIKE 'filing:%'").all()){
      const result:FilingResult=JSON.parse(String(row.value));
      if(result.status!=='filed'||!result.operationId||!result.path||seen.has(result.operationId))continue;
      seen.add(result.operationId);
      const moved=this.receiptById(result.operationId),original=moved?.engineSourceId&&this.receiptById(moved.engineSourceId);
      if(moved&&original&&moved.status==='applied'&&moved.promotion&&moved.path===result.path)out.push({moved,original});
    }
    return out;
  }
  private receiptById(id:string){
    const row=this.store.db.prepare('SELECT payload FROM operations WHERE id=?').get(id);
    if(row)return JSON.parse(String(row.payload)) as Operation;
  }
  // Finish refiles a stop interrupted, and point the filing record at the
  // new path, before looking for new ones.
  private async reconcileRefiles(signal?:AbortSignal){
    const {store}=this,uuid=/^refile-([0-9a-f-]{36})-[0-9a-f]{16}(?:-r\d)?$/;
    for(const row of store.db.prepare("SELECT idem,payload FROM operations WHERE idem LIKE 'refile-%'").all()){
      const match=String(row.idem).match(uuid);
      if(!match||signal?.aborted)continue;
      let op:Operation=JSON.parse(String(row.payload));
      const origin=op.engineSourceId&&store.db.prepare('SELECT clientId,userId FROM intake_origins WHERE id=? AND governed=0').get(op.engineSourceId);
      if(!origin)continue;
      const principal={clientId:String(origin.clientId),userId:String(origin.userId)};
      if(op.status==='pending'){
        await store.fileOne(async a=>{
          try{await store.asPrincipal(principal,()=>a.recover(op.id,()=>requireCheck(!signal?.aborted&&this.active(principal),'POLICY_WAIT')));}catch{}
        });
        op=this.receiptById(op.id)??op;
      }
      if(op.status!=='applied')continue;
      const result:FilingResult={status:'filed',reason:'REFILED',path:op.path,operationId:op.id,revision:op.revision};
      const save=store.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)');
      for(const meta of store.db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'filing:%'").all())
        if((JSON.parse(String(meta.value)) as FilingResult).operationId===match[1])save.run(String(meta.key),JSON.stringify(result));
    }
  }
  // The home comes from the capture as it was sent, not the filed copy, which
  // carries the Parent line filing added for the route's hub.
  private refilePlacement(notes:Note[],moved:Operation,original:Operation,route:Route){
    return this.placement(parseNote(moved.path,original.proposed,''),notes,route);
  }
  private misplaced(notes:Note[],moved:Operation,original:Operation){
    const current=notes.find(n=>n.path===moved.path);
    const routes=current?this.settings.routes.filter(r=>r.scope===current.privacy?.scope&&r.sensitivity===current.privacy.sensitivity):[];
    if(!current||routes.length!==1)return false;
    const {target}=this.refilePlacement(notes,moved,original,routes[0]);
    return posix.dirname(target)!==posix.dirname(moved.path)&&!notes.some(n=>n.path===target);
  }
  private async refileOne(a:Actions,moved:Operation,original:Operation,signal?:AbortSignal):Promise<'refiled'|'skipped'>{
    const {store,settings}=this,path=moved.path;
    // Why a filed note stayed put is kept beside its filing record.
    const skip=(reason:string)=>{
      store.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run('refile:'+moved.id,JSON.stringify({status:'held',reason,path}));
      return 'skipped' as const;
    };
    try{
      const found=a.notes.find(n=>n.path===path);
      requireCheck(found,'SOURCE_CHANGED');
      const current:Note=found;
      requireCheck(store.refilable(path,original.id,current.revision),'EDITED_SINCE_FILING');
      const routes=settings.routes.filter(r=>r.scope===current.privacy?.scope&&r.sensitivity===current.privacy.sensitivity);
      requireCheck(routes.length===1,'ROUTE_REQUIRED');
      const route=routes[0],place=this.refilePlacement(a.notes,moved,original,route),target=place.target;
      requireCheck(posix.dirname(target)!==posix.dirname(path),'IN_PLACE');
      requireCheck(!a.notes.some(n=>n.path===target),'POSSIBLE_DUPLICATE');
      validatePath(target,true);
      const hub=a.notes.find(n=>n.path===place.home);
      requireCheck(this.homeHub(hub,route.hubScope),'HUB_REQUIRED');
      requireCheck(boundary(current,route.scope,route.sensitivity)&&
        store.privateScopes.includes(route.scope)&&store.privateScopes.includes(route.hubScope),'POLICY_WAIT');
      const origin=store.db.prepare('SELECT clientId,userId FROM intake_origins WHERE id=? AND governed=0').get(original.id);
      requireCheck(origin,'SOURCE_CHECK_REQUIRED');
      const principal={clientId:String(origin.clientId),userId:String(origin.userId)};
      const guard=()=>requireCheck(!signal?.aborted&&this.active(principal),'POLICY_WAIT');
      guard();
      const relinks=relinkPlan(a.notes,current,parseNote(target,current.markdown,''));
      requireCheck(relinks&&relinks.every(p=>{
        const n=a.notes.find(x=>x.path===p);
        return n&&n.privacy&&!n.invalidPrivacy&&n.privacy.portability==='private'&&n.privacy.containsClientData===false&&
          store.privateScopes.includes(n.privacy.scope)&&!managedNote(n)&&!hasProhibitedMaterial(n.markdown)&&!store.work.active('note:'+p);
      }),'CHECK_LINKS');
      return await store.asPrincipal(principal,async()=>{
        // A move that stopped before it published keeps its key, so a later
        // pass with the source unchanged and no destination tries a new key.
        let key=moved.id+'-'+current.revision.slice(0,16);
        for(let n=1;this.receipt('refile-'+key)?.status==='needs_attention';n++){
          requireCheck(n<=3,'MOVE_PENDING');
          key=moved.id+'-'+current.revision.slice(0,16)+'-r'+n;
        }
        for(const p of relinks){
          const linker=a.notes.find(n=>n.path===p)!;
          const relinked=await a.relink(linker,path,target,original.sources,'refile-relink-'+key+'-'+revision(p).slice(0,16),guard,original.id);
          requireCheck(relinked.status==='applied'||relinked.status==='duplicate','RELINK_PENDING');
        }
        guard();
        const move=await a.move({sourcePath:path,path:target,markdown:current.markdown,sources:original.sources,
          expectedRevision:current.revision,idempotencyKey:'refile-'+key},guard,original.id,true);
        requireCheck(move.status==='applied','MOVE_PENDING');
        const result:FilingResult={status:'filed',reason:'REFILED',path:target,operationId:move.id,revision:move.revision};
        const save=store.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)');
        for(const row of store.db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'filing:%'").all())
          if((JSON.parse(String(row.value)) as FilingResult).operationId===moved.id)save.run(String(row.key),JSON.stringify(result));
        const notes=await a.refresh(),home=notes.find(n=>n.path===place.home);
        if(place.link&&home&&boundary(home,route.hubScope,route.sensitivity)&&!home.links.includes(target)&&
          Buffer.byteLength(home.markdown+connectionMarkdown(home.path,target))<=131072)
          await a.connect(home,target,original.sources,'refile-link-'+key,guard);
        store.db.prepare('DELETE FROM metadata WHERE key=?').run('refile:'+moved.id);
        return 'refiled' as const;
      });
    }catch(error){
      const reason=error instanceof Hold?error.message:'CHECK_REQUIRED';
      console.info(JSON.stringify({event:'brain_refile_held',reason}));
      return skip(reason);
    }
  }
  // Owner-requested passes reuse the nightly checks without touching the
  // nightly day marker. Each note is tried once per manual day, so repeated
  // calls work through the queue in batches of 25.
  private readonly tried=new Map<string,Set<string>>();
  async runDue(now:Date,signal?:AbortSignal){return this.run(now,false,signal);}
  async runNow(now:Date,signal?:AbortSignal){return this.run(now,true,signal);}
  private async run(now:Date,manual:boolean,signal?:AbortSignal){
    const day=dayKey(now),{store}=this,summary={processed:0,filed:0,held:0,link_pending:0,remaining:0,refiled:0};
    const done=()=>!manual&&store.db.prepare("SELECT value FROM metadata WHERE key='inbox-day'").get()?.value===day;
    if(done())return summary;
    if(manual)for(const key of this.tried.keys())if(key!==day)this.tried.delete(key);
    const tried=manual?this.tried.get(day)??new Set<string>():new Set<string>();
    if(manual)this.tried.set(day,tried);
    // Limit work and release the writer between items. Recovered plans take
    // precedence within each day after unseen creates. Rotate older holds.
    const candidates=`FROM work w LEFT JOIN inbox_filing f ON f.job=w.id
        WHERE (w.status='open' AND json_extract(w.payload,'$.kind')='inbox' OR f.plan IS NOT NULL)
        AND (${manual?'w.id NOT IN (SELECT value FROM json_each(?))':'(f.day IS NULL OR f.day<>? OR f.plan IS NOT NULL)'})
        AND NOT EXISTS (SELECT 1 FROM intake_origins i JOIN operations o ON o.id=i.id
          WHERE i.path=json_extract(w.payload,'$.path') AND i.revision=json_extract(w.payload,'$.revision')
          AND json_extract(o.payload,'$.engineSourceId') IS NOT NULL)`;
    const exclude=()=>manual?JSON.stringify([...tried]):day;
    const rows=await store.exclusive(async()=>{
      await store.index.refresh();
      return store.db.prepare(`SELECT w.id,f.plan ${candidates}
        ORDER BY f.day,f.plan IS NULL,
          COALESCE((SELECT CAST(a.key AS INTEGER) FROM json_each(?) a
            WHERE json_extract(a.value,'$.revision')=json_extract(w.payload,'$.revision')),101),
          w.created,w.rowid LIMIT 25`).all(exclude(),JSON.stringify(this.settings.approved));
    });
    for(const row of rows){
      if(signal?.aborted||done())return summary;
      tried.add(String(row.id));
      const job=store.work.get(String(row.id));
      if(!job)continue;
      const state=await store.fileOne(a=>this.process(a,job,day,row.plan?JSON.parse(String(row.plan)):undefined,signal));
      summary.processed++;summary[state]++;
    }
    // Spare room in the batch goes to moving earlier filings to their named home.
    if(rows.length<25&&!signal?.aborted)await this.reconcileRefiles(signal);
    const due=rows.length<25||manual?this.refileCandidates():[];
    const index=due.length?await store.exclusive(()=>store.index.refresh()):[];
    const misplaced=due.filter(c=>this.misplaced(index,c.moved,c.original));
    let attempts=0;
    for(const {moved,original} of rows.length<25?misplaced:[]){
      if(signal?.aborted||summary.processed+attempts>=25)break;
      if(tried.has('refile:'+moved.id))continue;
      attempts++;
      tried.add('refile:'+moved.id);
      if(await store.fileOne(a=>this.refileOne(a,moved,original,signal))==='refiled')summary.refiled++;
    }
    if(manual)summary.remaining=Number(store.db.prepare(`SELECT COUNT(*) AS n ${candidates}`).get(exclude())?.n??0)
      +misplaced.filter(c=>!tried.has('refile:'+c.moved.id)).length;
    else if(!signal?.aborted)store.db.prepare("INSERT OR REPLACE INTO metadata VALUES('inbox-day',?)").run(day);
    return summary;
  }
}
