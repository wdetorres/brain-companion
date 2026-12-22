import type {Note} from '../src/shared.ts';
import {findHistory,historyAllowed,registerHistory,searchHistory} from './history.ts';
import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {stringify} from 'yaml';
import {z} from 'zod';
import {canRead,canStoreInbox,hasProhibitedMaterial,RetentionDenied,safeSource,type Principal,type IntakePolicy} from './policy.ts';
import {revision,safePath} from './vault.ts';
import {createNoteFile,readOptional} from './promotion.ts';
import type {BrainStore} from './store.ts';

const token=z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const contribution=z.object({
  idempotencyKey:z.string().min(8).max(128),
  text:z.string().min(1).refine(t=>!!t.trim()&&Buffer.byteLength(t)<=131072&&!t.includes('\0')),
  source:z.object({system:token,ref:z.string().min(1).max(2000),observedAt:z.iso.datetime({offset:true})}).strict(),
  privacy:z.object({scope:token,portability:z.enum(['private','portable']),sensitivity:token,containsClientData:z.boolean()}).strict(),
  confidence:z.enum(['verified','reported','inferred','proposed']).default('reported')
}).strict();
export const querySchema=z.object({query:z.string().trim().min(1).max(1000),scope:token.optional(),limit:z.number().int().min(1).max(20).optional(),cursor:z.string().max(200).optional()}).strict();
export const reference=z.object({memoryId:z.string().max(64).optional(),operationId:z.string().max(64).optional(),path:z.string().max(512).optional()}).strict().refine(o=>Object.values(o).filter(Boolean).length===1);
export type Contribution=z.infer<typeof contribution>;
export type Entry={id:string;op:string;owner:string;client:string;path:string;body:string;rev:string;input:string;status:string;filing:string;created:number;target:string|null};
type Receipt={status:string;memoryId:string;operationId:string;path?:string;revision:string;searchable:boolean;filing:string;deviceSync:'unconfirmed'};
type Ref=z.infer<typeof reference>;
export function renderInbox(id:string,c:Contribution) {
  const meta={memory_id:id,type:'capture',scope:c.privacy.scope,portability:c.privacy.portability,
    sensitivity:c.privacy.sensitivity,contains_client_data:false,confidence:c.confidence,status:'inbox',
    source_system:c.source.system,source_ref:c.source.ref,
    sources:[{title:c.source.system,uri:c.source.ref,observedAt:c.source.observedAt}]};
  return '---\n'+stringify(meta)+'---\n'+c.text+'\n';
}
function receipt(e:Entry):Receipt{
  return {status:e.status,memoryId:e.id,operationId:e.op,revision:e.rev,
    ...(e.status==='recorded'?{}:{path:e.target||e.path}),searchable:true,filing:e.filing,deviceSync:'unconfirmed'};
}
function data(e:Entry):Contribution{return JSON.parse(e.input);}
function passage(t:string,words:string[]){
  const i=words.map(w=>t.toLowerCase().indexOf(w)).filter(n=>n>=0).sort((a,b)=>a-b)[0]??0;
  const start=Math.max(0,i-120);
  return t.slice(start,start+480);
}
export class Intake{
  readonly store:BrainStore;
  readonly policy:IntakePolicy;
  readonly db:BrainStore['db'];
  private verifiedPaths=new Map<string,number>();
  readonly active:(p:Principal)=>boolean;
  constructor(store:BrainStore,policy:IntakePolicy,active:(p:Principal)=>boolean=()=>true){
    this.active=active;
    this.store=store;this.policy=policy;this.db=store.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_entries(
        id TEXT PRIMARY KEY, op TEXT UNIQUE, owner TEXT, client TEXT, path TEXT UNIQUE, body TEXT, rev TEXT,
        input TEXT, status TEXT, filing TEXT, created INTEGER, target TEXT, evidence TEXT UNIQUE,
        retry INTEGER DEFAULT 0, lease TEXT, expires INTEGER, attempts INTEGER DEFAULT 0, reason TEXT, plan TEXT);
      CREATE TABLE IF NOT EXISTS memory_targets(path TEXT PRIMARY KEY,rev TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS memory_target_records ON memory_entries(target);
      CREATE INDEX IF NOT EXISTS memory_due ON memory_entries(filing,retry,created);
      CREATE TABLE IF NOT EXISTS memory_keys(owner TEXT, client TEXT, key TEXT, payload TEXT, id TEXT, PRIMARY KEY(owner,client,key));
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(id UNINDEXED,text,source);
      CREATE TABLE IF NOT EXISTS memory_epoch(epoch INTEGER);
      INSERT INTO memory_epoch SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM memory_epoch);
      CREATE TRIGGER IF NOT EXISTS memory_new AFTER INSERT ON memory_entries BEGIN UPDATE memory_epoch SET epoch=epoch+1; END;
      CREATE TRIGGER IF NOT EXISTS memory_changed AFTER UPDATE OF status,target,filing ON memory_entries BEGIN UPDATE memory_epoch SET epoch=epoch+1; END;`);
    registerHistory(this.db);
  }
  get(id:string){return this.db.prepare('SELECT * FROM memory_entries WHERE id=?').get(id) as Entry|undefined;}
  private readable(p:Principal,e:Entry){
    const c=data(e);
    return e.owner===p.userId&&this.active(p)&&canRead(p,c.source.ref,c.privacy,this.policy);
  }
  record(p:Principal,input:Contribution){
    const c=contribution.parse(input),uri=c.source.ref;
    const decision=canStoreInbox(p,uri,c.privacy,this.policy);
    if(!this.active(p)||!decision.allowed||decision.zone!=='private'||!canRead(p,uri,c.privacy,this.policy)||!safeSource(uri)
       ||[c.text,c.idempotencyKey,c.source.system,c.source.ref,c.privacy.scope,c.privacy.sensitivity].some(
          s=>hasProhibitedMaterial(s)||/[\uD800-\uDFFF]/u.test(s)||/\0/.test(s))
       ||/(?:[?&#])(?:token|key|auth|sig|signature|access_token|password)=/i.test(c.text))throw new RetentionDenied();
    const {idempotencyKey,...payload}=c, fingerprint=revision(JSON.stringify(payload));
    const evidence=revision(JSON.stringify([p.userId,c.source.ref,c.source.system,c.source.observedAt,c.privacy,c.confidence,c.text]));
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const prior=this.db.prepare('SELECT id,payload FROM memory_keys WHERE owner=? AND client=? AND key=?').get(p.userId,p.clientId,idempotencyKey);
      if(prior&&prior.payload!==fingerprint)throw Error('KEY_REUSED');
      const match=prior||this.db.prepare('SELECT id FROM memory_entries WHERE evidence=?').get(evidence);
      const id=match?String(match.id):'m_'+randomUUID();
      if(!match){
        const body=renderInbox(id,c);
        this.db.prepare(`INSERT INTO memory_entries(id,op,owner,client,path,body,rev,input,status,filing,created,evidence)
          VALUES(?,?,?,?,?,?,?,?,'recorded','materialize',?,?)`).run(id,randomUUID(),p.userId,p.clientId,'00 Inbox/'+id+'.md',body,revision(body),JSON.stringify(c),Date.now(),evidence);
        this.db.prepare('INSERT INTO memory_search VALUES(?,?,?)').run(id,c.text,c.source.ref);
      }
      if(!prior)this.db.prepare('INSERT INTO memory_keys VALUES(?,?,?,?,?)').run(p.userId,p.clientId,idempotencyKey,fingerprint,id);
      const result=this.get(id)!;
      if(!this.readable(p,result))throw new RetentionDenied();
      this.db.exec('COMMIT');
      return this.confirmed(result);
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  private confirmed(e:Entry):Receipt{
    const r=receipt(e);
    const rev=e.target?this.db.prepare('SELECT rev FROM memory_targets WHERE path=?').get(e.target)?.rev:undefined;
    return rev?{...r,revision:String(rev)}:r;
  }
  resolve(p:Principal,id:string){
    const e=this.get(id);
    if(!e||!this.readable(p,e))throw Error('NOT_FOUND');
    return this.confirmed(e);
  }
  async remember(p:Principal,input:Contribution){
    const r=this.record(p,input);
    if(r.status!=='recorded')return r;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      return await Promise.race([this.materialize(r.memoryId),new Promise<Receipt>(resolve=>{timer=setTimeout(()=>resolve(r),350);})]);
    }finally{clearTimeout(timer);}
  }
  materialize(id:string){
    return this.store.exclusive(async()=>{
      const e=this.get(id);if(!e)throw Error('NOT_FOUND');
      if(e.status!=='recorded')return this.confirmed(e);
      const p={userId:e.owner,clientId:e.client},c=data(e);
      const gate=canStoreInbox(p,c.source.ref,c.privacy,this.policy);
      if(!gate.allowed||gate.zone!=='private'||!this.readable(p,e)){
        this.db.prepare("UPDATE memory_entries SET reason='POLICY_WAIT',retry=? WHERE id=?").run(Date.now()+3600000,id);
        return receipt(e);
      }
      try{
        const dest=await safePath(this.store.vault,e.path,true);
        await mkdir(dirname(dest),{recursive:true});
        await safePath(this.store.vault,e.path,true);
        if(await readOptional(dest)===null)await createNoteFile(dest,e.body);
        if(await readOptional(dest)!==e.body)throw Error('DIVERGED');
        this.db.prepare("UPDATE memory_entries SET status='inbox',filing='queued',reason=NULL,retry=0 WHERE id=? AND status='recorded'").run(id);
        this.verifiedPaths.set(e.path,this.store.index.generation);
        this.store.index.invalidate();
      }catch{
        this.db.prepare("UPDATE memory_entries SET reason='FILE_PENDING',retry=? WHERE id=? AND status='recorded'").run(Date.now()+60000,id);
      }
      return receipt(this.get(id)!);
    });
  }
  async recover(){
    const rows=this.db.prepare("SELECT id FROM memory_entries WHERE status='recorded' AND retry<=? ORDER BY created LIMIT 10").all(Date.now());
    for(const row of rows)await this.materialize(String(row.id));
  }
  // Contributions are immutable. Show the current publication separately.
  // A changed projection has no authority to expand a source-specific grant.
  private view(p:Principal,e:Entry){
    const original=data(e),base=receipt(e);
    if(e.status==='recorded')return {...base,text:original.text};
    const path=e.target??e.path;
    const row=this.db.prepare('SELECT payload FROM note_index WHERE path=?').get(path);
    const n:Note|undefined=row?JSON.parse(String(row.payload)):undefined;
    const rev=e.target?this.db.prepare('SELECT rev FROM memory_targets WHERE path=?').get(path)?.rev:e.rev;
    if(!n){
      if(!e.target&&this.verifiedPaths.get(path)===this.store.index.generation)return {...base,text:original.text,projection:'verified'};
      return {...base,status:'historical',filing:'changed',revision:String(rev??e.rev),text:original.text,projection:'unconfirmed'};
    }
    const changed=n.revision!==rev;
    if(changed&&!historyAllowed(p,this.policy))return {...base,status:'historical',filing:'changed',text:original.text,projection:'changed'};
    if(e.target){
      const siblings=this.db.prepare('SELECT * FROM memory_entries WHERE target=?').all(path) as Entry[];
      if(!siblings.every(row=>this.readable(p,row)))return {...base,status:'historical',text:original.text,projection:'restricted'};
    }
    if(!changed&&!e.target)return {...base,text:original.text,projection:'verified'};
    return {...base,revision:n.revision,sourceRevision:e.rev,originalText:original.text,text:n.markdown,
      projection:changed?'changed':'verified',...(changed?{status:'edited',filing:'changed'}:{})};
  }
  inspect(p:Principal,ref:Ref){
    if(!this.active(p))throw new RetentionDenied();
    reference.parse(ref);
    const e=this.db.prepare('SELECT * FROM memory_entries WHERE id=? OR op=? OR path=? OR target=? ORDER BY created DESC LIMIT 1').get(ref.memoryId??null,ref.operationId??null,ref.path??null,ref.path??null) as Entry|undefined;
    if(!e&&historyAllowed(p,this.policy)){
      const n=findHistory(this.db,ref);
      if(n)return n;
    }
    if(!e||!this.readable(p,e))throw Error('NOT_FOUND');
    const {source,confidence,privacy}=data(e);
    return {...this.view(p,e),source,confidence,privacy};
  }
  search(p:Principal,raw:z.input<typeof querySchema>){
    if(!this.active(p))throw new RetentionDenied();
    const {query,limit=5,scope,cursor}=querySchema.parse(raw);
    const words=[...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[])].slice(0,24);
    const epoch=this.db.prepare('SELECT epoch FROM memory_epoch').get()?.epoch;
    const key=revision(JSON.stringify([p,query,scope,this.policy,epoch]));
    const offset=cursor?Number(cursor.split('.')[0]):0;
    if(cursor&&(!Number.isSafeInteger(offset)||offset<0||cursor!==offset+'.'+revision(key+offset)))throw Error('CURSOR_STALE');
    const items=[],included=new Set<string>();
    const history=historyAllowed(p,this.policy);
    let seen=0;
    if(words.length){
      const entries=this.db.prepare(`SELECT e.* FROM memory_search s JOIN memory_entries e ON e.id=s.id
        WHERE memory_search MATCH ? AND e.owner=? ORDER BY rank,e.id`).iterate(words.map(w=>'"'+w+'"').join(' OR '),p.userId);
      for(const row of entries){
        const e=row as Entry,c=data(e);
        if(!this.readable(p,e)||(scope&&c.privacy.scope!==scope))continue;
        included.add(e.id);
        if(seen++<offset)continue;
        const view=this.view(p,e);
        const excerpt=passage(view.text,words);
        items.push({...receipt(e),status:view.status,revision:view.revision,filing:view.filing,excerpt,source:c.source,confidence:c.confidence});
        if(items.length>limit)break;
      }
      if(history&&items.length<=limit){
        const edited=this.db.prepare(`SELECT e.* FROM note_fts f JOIN memory_entries e ON (e.target=f.path OR (e.target IS NULL AND e.path=f.path))
          WHERE note_fts MATCH ? AND e.owner=? ORDER BY rank,e.id`).iterate(words.map(w=>'"'+w+'"').join(' OR '),p.userId);
        for(const row of edited){
          const e=row as Entry,c=data(e);
          if(included.has(e.id)||!this.readable(p,e)||(scope&&scope!==c.privacy.scope))continue;
          const view=this.view(p,e);
          if(view.status!=='edited')continue;
          if(seen++<offset)continue;
          items.push({...receipt(e),revision:view.revision,status:view.status,filing:view.filing,
            excerpt:passage(view.text,words),source:c.source,confidence:c.confidence});
          if(items.length>limit)break;
        }
      }
      if(history&&items.length<=limit){
        for(const {text,...note} of searchHistory(this.db,words.map(w=>'"'+w+'"').join(' OR '),scope)){
          if(seen++<offset)continue;
          items.push({...note,excerpt:passage(text,words)});
          if(items.length>limit)break;
        }
      }
    }
    return {items:items.slice(0,limit),nextCursor:items.length>limit?(offset+limit)+'.'+revision(key+(offset+limit)):null,
      coverage:history?'authorized_contributions_and_indexed_vault':'authorized_contributions',lastSync:this.store.lastSync};
  }
}
