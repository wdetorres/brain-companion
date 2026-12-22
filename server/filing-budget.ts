import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {defer,inputLimit,outputLimit,requestTimeoutMs,retrievalVersion,type Deferred} from './filing-context.ts';

export type Prices = {monthlyUsd?:number; inputUsdPerMillion?:number; outputUsdPerMillion?:number};
export type Retry = {kind:'retry'; reason:string; retryAt:number};
export type Reservation = {kind:'reserved'; id:number; attempt:number};
type Request = {
  revisionKey:string; cacheKey:string; model:string; policyVersion:string; promptVersion:string; schemaVersion:string;
};
type Outcome = Reservation|Retry|Deferred|{kind:'cached'; decision:string};
const tokens=z.number().int().nonnegative();
const usage=z.object({
  input_tokens:tokens, output_tokens:tokens, cache_creation_input_tokens:tokens.nullish(), cache_read_input_tokens:tokens.nullish()
});
const daily=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit',day:'2-digit'});
export const maxAttempts=3;

// A reservation is itself the durable charge. A crash, ambiguous timeout or
// missing usage leaves the entire worst-case amount consumed. One ledger covers
// all clients using this service's provider account, including retry dispatches.
export class FilingBudget {
  private readonly db:DatabaseSync;
  private readonly limit:number;
  private readonly input:number;
  private readonly output:number;
  constructor(db:DatabaseSync,prices:Prices){
    this.db=db;
    this.limit=Math.floor((prices.monthlyUsd??0)*1e6);
    this.input=prices.inputUsdPerMillion??0;
    this.output=prices.outputUsdPerMillion??0;
    db.exec(`
      CREATE TABLE IF NOT EXISTS claude_usage(
        id INTEGER PRIMARY KEY, day TEXT NOT NULL, revision_key TEXT NOT NULL, cache_key TEXT NOT NULL,
        model TEXT NOT NULL, policy TEXT NOT NULL, prompt TEXT NOT NULL, schema_version TEXT NOT NULL, retrieval TEXT NOT NULL,
        cost_micros INTEGER NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cache_read INTEGER, cache_created INTEGER,
        decision TEXT, pause_reason TEXT, pause_until INTEGER);
      CREATE INDEX IF NOT EXISTS claude_day ON claude_usage(day);
      CREATE INDEX IF NOT EXISTS claude_attempt ON claude_usage(revision_key);
      CREATE INDEX IF NOT EXISTS claude_cache ON claude_usage(cache_key);
      CREATE INDEX IF NOT EXISTS claude_pause ON claude_usage(pause_until);`);
  }

  // USD per million tokens is numerically equal to micro-USD per token. Use
  // all-inclusive upper bounds for this exact model, including any cache fees.
  private cost(input:number,output:number){return Math.ceil(input*this.input+output*this.output);}

  reserve(req:Request,now:number):Outcome {
    const cost=this.cost(inputLimit,outputLimit);
    if(!(this.input>0 && this.output>0 && cost>0 && Number.isSafeInteger(cost)
      && this.limit>0 && Number.isSafeInteger(this.limit)))return defer('CLAUDE_DISABLED');
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const result=this.checkAndReserve(req,now,cost);
      this.db.exec('COMMIT');
      return result;
    }catch(err){this.db.exec('ROLLBACK');throw err;}
  }

  private checkAndReserve(req:Request,now:number,cost:number):Outcome {
    const db=this.db;
    const cached=db.prepare('SELECT decision FROM claude_usage WHERE cache_key=? AND decision IS NOT NULL LIMIT 1').get(req.cacheKey);
    if(cached)return {kind:'cached',decision:String(cached.decision)};
    const attempt=1+Number(db.prepare('SELECT count(*) AS n FROM claude_usage WHERE revision_key=?').get(req.revisionKey)?.n);
    if(attempt>maxAttempts)return defer('ATTEMPT_LIMIT');
    const pause=db.prepare('SELECT pause_reason,pause_until FROM claude_usage WHERE pause_until>? ORDER BY pause_until DESC LIMIT 1').get(now);
    if(pause)return pause.pause_reason==='PROVIDER_SPEND_LIMIT' ? defer('PROVIDER_SPEND_LIMIT')
      : {kind:'retry',reason:String(pause.pause_reason),retryAt:Number(pause.pause_until)};
    const day=daily.format(now),month=day.slice(0,7);
    const totals=db.prepare(`SELECT sum(cost_micros) AS spent,sum(day=?) AS calls FROM claude_usage
      WHERE day BETWEEN ? AND ?`).get(day,month+'-01',month+'-31');
    if(Number(totals?.spent)+cost>this.limit)return defer('MONTHLY_BUDGET');
    if(Number(totals?.calls)>=25)return {kind:'retry',reason:'DAILY_LIMIT',retryAt:Date.parse(day+'T00:00:00+08:00')+86400000};
    const row=db.prepare(`INSERT INTO claude_usage(day,revision_key,cache_key,model,policy,prompt,schema_version,retrieval,
      cost_micros,pause_reason,pause_until) VALUES(?,?,?,?,?,?,?,?,?,'PROVIDER_BUSY',?)`)
      .run(day,req.revisionKey,req.cacheKey,req.model,req.policyVersion,req.promptVersion,req.schemaVersion,retrievalVersion,cost,now+requestTimeoutMs+5000);
    return {kind:'reserved',id:Number(row.lastInsertRowid),attempt};
  }

  settle(id:number,rawUsage:unknown,decision?:string){
    const u=usage.safeParse(rawUsage).data;
    const cost=u && this.cost(u.input_tokens+(u.cache_read_input_tokens??0)+(u.cache_creation_input_tokens??0),u.output_tokens);
    this.db.prepare(`UPDATE claude_usage SET cost_micros=coalesce(?,cost_micros), input_tokens=?,output_tokens=?,
      cache_read=?,cache_created=?,decision=?,pause_reason=NULL,pause_until=NULL WHERE id=?`)
      .run(cost && Number.isSafeInteger(cost)?cost:null,u?.input_tokens??null,u?.output_tokens??null,
        u?.cache_read_input_tokens??null,u?.cache_creation_input_tokens??null,decision??null,id);
  }

  fail(id:number,result:Deferred|Retry,now:number,stage:'count'|'generation') {
    let until:number|null=null;
    if(result.reason==='PROVIDER_SPEND_LIMIT'){
      const [year,month]=daily.format(now).split('-').map(Number);
      until=Date.UTC(year,month,1)-8*3600000;
    }else if(result.kind==='retry' && result.reason==='RATE_LIMIT')until=result.retryAt;
    // Token counting is free. Retain the attempt and any rate-limit backoff,
    // but only an attempted generation can have ambiguous billable usage.
    this.db.prepare(`UPDATE claude_usage SET pause_reason=?,pause_until=?,
        cost_micros=CASE WHEN ?='count' THEN 0 ELSE cost_micros END WHERE id=?`)
      .run(result.reason,until,stage,id);
  }
}
