import {mkdtemp,rm,readdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {BrainStore} from '../server/store.ts';
import {Intake,type Contribution} from '../server/intake.ts';
import {intakePolicySchema} from '../server/policy.ts';
import {memoryMetrics} from '../server/memory-metrics.ts';

function latency(times:number[]){
  times.sort((a,b)=>a-b);
  const percentile=(p:number)=>Number(times[Math.ceil(times.length*p)-1].toFixed(2));
  return {p50:percentile(.5),p95:percentile(.95)};
}
export async function benchmarkMemory(size:number,samples=100){
  const root=await mkdtemp(join(tmpdir(),'bench-memory-')),data=join(root,'state');
  const writer={userId:'demo',clientId:'writer'},reader={...writer,clientId:'reader'};
  const policy=intakePolicySchema.parse({version:'test',ownerId:'demo',grants:['writer','reader'].map(clientId=>({
    clientId,profile:'v2',sources:['urn:demo:'],scopes:['career'],content:'approved_synthesis',actions:clientId==='writer'?['read','inbox']:['read']
  }))});
  const store=new BrainStore({writeMode:'inbox-first',vault:join(root,'vault'),data,judge:async()=>{throw Error('offline')}});
  const api=new Intake(store,policy);
  const c:Contribution={idempotencyKey:'example-01',text:'Synthetic evidence',source:{system:'demo',ref:'urn:demo:example',observedAt:'2026-01-01T00:00:00Z'},
    privacy:{scope:'career',sensitivity:'normal',portability:'private',containsClientData:false},confidence:'verified'};
  const times:number[]=[],query:number[]=[],projection:number[]=[];
  const loop=monitorEventLoopDelay({resolution:10});
  try{
    // The corpus is bulk-seeded. Time only real individual WAL FULL commits.
    store.db.exec('BEGIN');
    const insert=store.db.prepare(`INSERT INTO memory_entries(id,op,owner,client,path,body,rev,input,status,filing,created,evidence)
      VALUES(?,?,'demo','writer',?,?,?,?, 'filed','filed',?,?)`);
    const index=store.db.prepare('INSERT INTO memory_search VALUES(?,?,?)');
    for(let i=0;i<size;i++){
      const id='seed'+i,text='Synthetic evidence for a project with topic'+i+' and ordinary notes';
      insert.run(id,id,id+'.md',text,id,JSON.stringify({...c,text}),i,id);
      index.run(id,text,c.source.ref);
    }
    store.db.exec('COMMIT');
    loop.enable();await delay(20);
    let covered=0,duplicates=0;
    const syncing=store.synchronize(()=>delay(50));
    for(let i=0;i<samples;i++){
      const token='recalled'+i;
      const record={...c,text:'Incoming '+token,idempotencyKey:'eventdelivery'+i};
      let start=performance.now();
      const saved=api.record(writer,record);
      times.push(performance.now()-start);
      start=performance.now();
      const results=api.search(reader,{query:token,limit:5});
      query.push(performance.now()-start);
      if(results.items.some(n=>n.memoryId===saved.memoryId)&&api.inspect(reader,{memoryId:saved.memoryId}).text===record.text)covered++;
      if(api.record(writer,record).memoryId!==saved.memoryId)duplicates++;
      if(i%10===0)await delay(1);
    }
    await syncing;
    const batch=store.db.prepare("SELECT id FROM memory_entries WHERE status='recorded' LIMIT 20").all();
    for(const {id} of batch){
      const start=performance.now();
      if((await api.materialize(String(id))).status!=='inbox')throw Error('Missing projection');
      projection.push(performance.now()-start);
    }
    const files=await readdir(data);
    const diskBytes=(await Promise.all(files.map(async f=>(await stat(join(data,f))).size))).reduce((s,n)=>s+n,0);
    return {size,samples,covered,duplicates,recordMs:latency(times),searchMs:latency(query),projectionMs:latency(projection),
      eventLoopP95Ms:Number((loop.percentile(95)/1e6).toFixed(2)),diskBytes,providerCalls:0,...memoryMetrics(store.db)};
  }finally{loop.disable();store.close();await rm(root,{recursive:true,force:true});}
}
if(import.meta.main){
  for(const n of [250,10000,100000]){
    const result=await benchmarkMemory(n);
    console.log(JSON.stringify(result));
    if(result.covered!==result.samples||result.duplicates||(n===10000&&(result.recordMs.p95>=1000||result.searchMs.p95>=300)))process.exitCode=1;
  }
}
