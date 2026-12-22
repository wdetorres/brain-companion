import {requestTimeoutMs} from './filing-context.ts';
import {recordPressure} from './memory-metrics.ts';
import {readOptional} from './promotion.ts';
import {revision,safePath} from './vault.ts';
import {randomUUID} from 'node:crypto';
import {commitPlan,type Lease,type Plan} from './filing-commit.ts';
import {contextFor,item,recommendation,routeFor,routesSchema,validatePlan,type Routes} from './filing-rules.ts';
import type {Intake} from './intake.ts';
import type {ClaudeFiling} from './claude-filing.ts';

type Mode='off'|'shadow'|'apply';
const minute=60000;
export const dayKey=(date:Date)=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Manila',dateStyle:'short'}).format(date.getTime()-2*60*minute);
export type RunSummary={processed:number;filed:number;deferred:number;shadow:number};
export class FilingWorker{
  private readonly api:Intake;
  private readonly routes:Routes;
  private readonly claude:Pick<ClaudeFiling,'recommend'>;
  constructor(api:Intake,routes:Routes,claude:Pick<ClaudeFiling,'recommend'>){
    this.api=api;this.routes=routesSchema.parse(routes);this.claude=claude;
    api.db.exec(`
      CREATE TABLE IF NOT EXISTS filing_runs(owner TEXT,day TEXT,token TEXT,expires INTEGER,processed INTEGER DEFAULT 0,
        complete INTEGER DEFAULT 0,PRIMARY KEY(owner,day));
      CREATE TABLE IF NOT EXISTS filing_questions(subject TEXT PRIMARY KEY,reason TEXT,id TEXT);
      CREATE INDEX IF NOT EXISTS memory_subject ON memory_entries(owner,json_extract(input,'$.source.ref'));
      CREATE TABLE IF NOT EXISTS filing_observations(day TEXT,id TEXT,rev TEXT,action TEXT,version TEXT,PRIMARY KEY(day,id));`);
  }

  private nextIds(owner:string,now:number,mode:Mode){
    const order=mode==='shadow'?`(SELECT max(day) FROM filing_observations o WHERE o.id=memory_entries.id AND o.rev=memory_entries.rev AND o.version=?),`:'';
    return this.api.db.prepare(`SELECT id FROM memory_entries WHERE owner=? AND status='inbox' AND retry<=?
      AND (lease IS NULL OR expires<=?) AND filing NOT IN ('needs_owner','changed')
      ORDER BY ${order}plan IS NULL,row_number() OVER (PARTITION BY json_extract(input,'$.privacy.scope') ORDER BY retry,created,id),
      retry,created,id LIMIT 25`).all(owner,now,Date.now(),...(mode==='shadow'?[this.api.policy.version]:[])).map(row=>String(row.id));
  }
  private claim(id:string,owner:string,now:number):Lease|undefined{
    // Interleave scopes, prefer interrupted commits and rotate deferred work.
    return this.api.db.prepare(`UPDATE memory_entries SET lease=?,expires=?,attempts=attempts+1,filing='leased'
      WHERE id=? AND owner=? AND status='inbox' AND retry<=?
        AND (lease IS NULL OR expires<=?) AND filing NOT IN ('needs_owner','changed')
        RETURNING *`).get(randomUUID(),Date.now()+requestTimeoutMs+5*minute,id,owner,now,Date.now()) as Lease|undefined;
  }
  private pause(e:Lease,reason:string,retry:number,filing='retry'){
    this.api.db.prepare(`UPDATE memory_entries SET lease=NULL,expires=NULL,retry=?,reason=?,
        filing=CASE WHEN plan IS NOT NULL THEN 'partial' ELSE ? END WHERE id=? AND lease=?`)
      .run(retry,reason,filing,e.id,e.lease);
  }
  private async process(e:Lease,day:string,now:number,mode:Mode,signal?:AbortSignal){
    const api=this.api;
    const pause=(reason:string,retry=now+minute)=>{
      if(mode==='shadow'){
        api.db.prepare('INSERT OR REPLACE INTO filing_observations VALUES(?,?,?,?,?)').run(day,e.id,e.rev,reason,api.policy.version);
        return 'deferred' as const;
      }
      if(reason==='CONFLICT'){
        const c=item(e),subject=revision(JSON.stringify([e.owner,c.privacy.scope,c.source.ref,reason]));
        api.db.prepare('INSERT OR IGNORE INTO filing_questions VALUES(?,?,?)').run(subject,reason,e.id);
      }
      const filing=reason==='CONFLICT'?'needs_owner':reason==='SOURCE_CHANGED'?'changed':
        reason==='POLICY_WAIT'||reason==='DISCLOSURE_DENIED'?'policy_wait':
        ['NEEDS_EVIDENCE','ROUTE_REQUIRED','HISTORICAL_MATCH','HUB_REQUIRED','INCOMPLETE_EVIDENCE'].includes(reason)?'needs_evidence':'retry';
      this.pause(e,reason,Math.max(now+minute,retry),filing);
      return 'deferred' as const;
    };
    try{
      if(e.plan){
        const plan:Plan=JSON.parse(e.plan);
        const route=routeFor(this.routes,item(e));
        if(mode!=='apply'||route?.hub!==plan.hub.path||(plan.allowNarrowerHub&&!route.acceptPortableIntoPrivateHub))return pause('PLAN_PAUSED');
        const published=await api.store.exclusive(async()=>{
          const current=await readOptional(await safePath(api.store.vault,plan.target.path,true));
          if(current===plan.target.before){
            // No target bytes published. Discard this intent and obtain fresh evidence.
            api.db.prepare("UPDATE memory_entries SET plan=NULL WHERE id=? AND lease=?").run(e.id,e.lease);
            e.plan=null;
            return false;
          }
          if(current!==plan.target.after)throw Error('TARGET_CHANGED');
          await commitPlan(api,e,plan);
          return true;
        });
        if(published)return 'filed' as const;
      }
      const ctx=await api.store.exclusive(()=>contextFor(api,e,this.routes));
      if(ctx.kind==='defer')return pause(ctx.reason);
      const stillAuthorized=()=>api.active(ctx.p)&&ctx.evidence.every(ev=>api.active(ev.principal));
      if(!stillAuthorized())return pause('POLICY_WAIT');
      const rec=recommendation(api,e,ctx);
      // A slow or unavailable model must never block intake, queries or Sync.
      const recheck=()=>api.store.exclusive(async()=>{
        const fresh=await contextFor(api,e,this.routes);
        return fresh.kind==='context' && fresh.fingerprint===ctx.fingerprint && stillAuthorized();
      });
      const result=rec.kind==='packet'?await this.claude.recommend(rec,signal,recheck):rec;
      if(result.kind==='retry')return pause(result.reason,result.retryAt);
      if(result.kind==='defer')return pause(result.reason);
      if(signal?.aborted)return pause('CANCELLED');
      return await api.store.exclusive(async()=>{
        const fresh=await contextFor(api,e,this.routes);
        if(fresh.kind!=='context'||fresh.fingerprint!==ctx.fingerprint)return pause('STALE_CONTEXT');
        const d=result.decision,plan=validatePlan(api,e,fresh,d);
        if(mode==='shadow'){
          api.db.prepare('INSERT OR REPLACE INTO filing_observations VALUES(?,?,?,?,?)')
            .run(day,e.id,e.rev,plan?.effect??(d.action==='conflict'?'conflict':'defer'),api.policy.version);

          return 'shadow' as const;
        }
        if(!plan)return pause(d.action==='conflict'?'CONFLICT':'NEEDS_EVIDENCE');
        await commitPlan(api,e,plan);
        return 'filed' as const;
      });
    }catch{return pause('RECHECK_REQUIRED');}
  }
  async runDue(owner:string,date:Date,mode:Mode,signal?:AbortSignal):Promise<RunSummary>{
    const summary={processed:0,filed:0,deferred:0,shadow:0};
    if(mode==='off'||signal?.aborted||this.api.policy.ownerId!==owner)return summary;
    const {db,store}=this.api,day=mode+'-'+dayKey(date),token=randomUUID();
    const run=db.prepare(`INSERT INTO filing_runs(owner,day,token,expires) VALUES(?,?,?,?)
      ON CONFLICT(owner,day) DO UPDATE SET token=excluded.token,expires=excluded.expires
      WHERE complete=0 AND expires<=? RETURNING processed`).get(owner,day,token,Date.now()+requestTimeoutMs+6*minute,Date.now());
    if(!run)return summary;
    await store.exclusive(()=>store.index.refresh());
    const ids=this.nextIds(owner,date.getTime(),mode);
    for(let i=Number(run.processed);i<25&&ids.length;i++){
      if(signal?.aborted)return summary;
      if(!db.prepare('UPDATE filing_runs SET expires=? WHERE token=? AND expires>?').run(Date.now()+requestTimeoutMs+6*minute,token,Date.now()).changes)return summary;
      const id=ids.shift()!;
      const e=mode==='shadow'?this.api.get(id) as Lease:this.claim(id,owner,date.getTime());if(!e)continue;
      const outcome=await this.process(e,day,date.getTime(),mode,signal);
      summary[outcome]++;summary.processed++;
      db.prepare('UPDATE filing_runs SET processed=processed+1 WHERE token=?').run(token);
    }
    db.prepare('UPDATE filing_runs SET complete=1 WHERE token=?').run(token);
    if(mode==='apply'&&recordPressure(db,owner,day).backlogAlert)console.warn('Filing backlog exceeds 36 hours on two runs');
    return summary;
  }
}
