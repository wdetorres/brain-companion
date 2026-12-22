import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore} from '../server/store.ts';
import {Intake,type Contribution} from '../server/intake.ts';
import {intakePolicySchema} from '../server/policy.ts';
import {FilingWorker,dayKey} from '../server/filing-worker.ts';
import {renderPlan,type Lease} from '../server/filing-commit.ts';
import {providerSettings,startMemoryRuntime} from '../server/memory-runtime.ts';
import {createMemoryMcp} from '../server/mcp.ts';
import {ClaudeFiling,type DecisionResult} from '../server/claude-filing.ts';
const p={clientId:'demo',userId:'owner'};
const policy=intakePolicySchema.parse({version:'v2',ownerId:p.userId,grants:[{clientId:'demo',profile:'v2',
  sources:['urn:issuer:'],scopes:['career'],content:'approved_synthesis',actions:['read','inbox','file','claude']}]});
const hub='02 Areas/Career/Hub.md';
const route={sourcePrefix:'urn:issuer:',system:'issuer',scope:'career',hub,strategy:'verified_local'} as const;
const day=new Date('2026-04-01T18:01:00Z'),next=new Date('2026-04-02T18:01:00Z');
async function fixture(t:TestContext,portable=false){
  const root=await mkdtemp(join(tmpdir(),'filing-')),vault=join(root,'vault');
  const options={vault,data:join(root,'data'),writeMode:'inbox-first' as const,judge:async()=>{throw Error('offline')}};
  let store=new BrainStore(options);
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  const api=new Intake(store,policy);
  const c:Contribution={idempotencyKey:'example-01',text:'The issuer confirmed the award.',source:{system:'issuer',ref:'urn:issuer:42',observedAt:'2026-01-01T00:00:00Z'},
    privacy:{scope:'career',sensitivity:'normal',portability:portable?'portable':'private',containsClientData:false},confidence:'verified'};
  const body='---\nscope: career\ncontains_client_data: false\nsensitivity: normal\nportability: '+c.privacy.portability+'\n---\n# Career';
  await mkdir(join(vault,'02 Areas/Career'),{recursive:true});
  const write=(path:string,value:string)=>writeFile(join(vault,path),value);
  const read=(path:string)=>readFile(join(vault,path),'utf8');
  await write(hub,body);
  let calls=0;
  const worker=new FilingWorker(api,[route],{recommend:async()=>{calls++;throw Error('offline')}});
  return {root,api,store,c,worker,write,read,body,calls:()=>calls,restart:()=>{store.close();store=new BrainStore(options);return new Intake(store,policy);}};
}

test('private local routing, two-way links, restart and daily single writer',async t=>{
  const f=await fixture(t);
  const r=await f.api.remember(p,f.c);
  assert.equal(dayKey(new Date('2026-04-01T17:59:59Z')),'2026-04-01');
  assert.equal(dayKey(day),'2026-04-02');
  assert.equal((await f.worker.runDue('owner',day,'off')).processed,0);
  const runs=await Promise.all([1,2].map(()=>f.worker.runDue('owner',day,'apply')));
  const e=f.api.get(r.memoryId)!;
  assert.equal(runs[0].filed+runs[1].filed,1,JSON.stringify({runs,state:e.filing}));
  assert.equal(e.status,'filed');assert.ok(e.target?.startsWith('02 Areas/Career/'));
  assert.ok((await f.read(hub)).includes(e.target!.split('/').pop()!.slice(0,-3)));
  assert.match(await f.read(e.target!),/\[\[Hub\]\]/);assert.match(await f.read(e.path),/Filed/);
  const stored=f.api.inspect(p,{memoryId:e.id});
  assert.ok(stored.text.includes(f.c.text));assert.notEqual(stored.revision,e.rev);
  assert.equal(f.api.inspect(p,{path:e.target!}).text,await f.read(e.target!));
  assert.equal(f.calls(),0);
  const api=f.restart(),worker=new FilingWorker(api,[route],{recommend:async()=>{throw Error('offline')}});
  assert.equal((await worker.runDue('owner',day,'apply')).processed,0);
  assert.equal((await api.remember(p,f.c)).memoryId,e.id);
  assert.equal(api.search(p,{query:'award'}).items.length,1);
});

test('shadow has no publication and prior evidence cannot be overwritten by stale decisions',async t=>{
  const f=await fixture(t);
  const r=await f.api.remember(p,f.c);
  assert.equal((await f.worker.runDue('owner',day,'shadow')).shadow,1);
  assert.equal(await f.read(hub),f.body);
  const changed='Edited while waiting';
  await f.write(r.path!,changed);
  assert.equal((await f.worker.runDue('owner',next,'apply')).deferred,1);
  assert.equal(f.api.get(r.memoryId)?.filing,'changed');
  assert.equal(await f.read(r.path!),changed);assert.equal(await f.read(hub),f.body);
});

test('crash after target publication resumes just the missing steps, preserving intervening hub edits',async t=>{
  const f=await fixture(t);
  const r=await f.api.remember(p,f.c);
  const e=f.api.get(r.memoryId) as Lease,plan=renderPlan(e,policy.version,hub,f.body);
  await f.write(plan.target.path,plan.target.after);
  await f.write(hub,f.body+'\nAnother entry');
  f.api.db.prepare("UPDATE memory_entries SET plan=?,lease='dead',expires=1,filing='applying' WHERE id=?").run(JSON.stringify(plan),e.id);
  const api=f.restart(),worker=new FilingWorker(api,[route],{recommend:async()=>{throw Error('offline')}});
  assert.equal((await worker.runDue('owner',day,'apply')).filed,1);
  assert.match(await f.read(hub),/Another entry/);
  assert.equal(await f.read(plan.target.path),plan.target.after);
  assert.equal((await worker.runDue('owner',next,'apply')).processed,0);
});

test('model does not hold the writer lock and asynchronous changes invalidate its answer',async t=>{
  const f=await fixture(t,true),r=await f.api.remember(p,f.c);
  let called=false;
  const worker=new FilingWorker(f.api,[{...route,strategy:'claude'}],{recommend:async():Promise<DecisionResult>=>{
    called=true;
    const second=await f.api.remember(p,{...f.c,idempotencyKey:'other-key-02',text:'Different topic.'});
    assert.equal(second.status,'inbox');
    await f.write(hub,f.body+'\nEdited');
    return {kind:'proposal',cached:false,decision:{action:'create',reasonCode:'NEW_EVIDENCE',targetId:hub,evidenceIds:[r.memoryId],relatedIds:[]}};
  }});
  await worker.runDue('owner',day,'apply');
  assert.equal(called,true);assert.equal(f.api.get(r.memoryId)!.status,'inbox');
  assert.equal(await f.read(hub),f.body+'\nEdited');
});

test('a private item on a model route, conflicting dates and unsafe targets never auto-file',async t=>{
  const f=await fixture(t);
  const r=await f.api.remember(p,{...f.c,text:'Exam on 2026-03-01'});
  let calls=0;
  const worker=new FilingWorker(f.api,[{...route,strategy:'claude'}],{recommend:async()=>{calls++;throw Error();}});
  await worker.runDue('owner',day,'apply');
  assert.equal(calls,0);assert.equal(f.api.get(r.memoryId)?.filing,'policy_wait');
  await f.api.remember(p,{...f.c,text:'Exam on 2026-03-02',idempotencyKey:'example-02'});
  await f.worker.runDue('owner',next,'apply');
  assert.equal(f.api.get(r.memoryId)?.filing,'needs_owner');
  assert.throws(()=>new FilingWorker(f.api,[{...route,hub:'02 Areas/../BRAIN.md'}],{recommend:async()=>{throw Error()}}));
  assert.equal(await f.read(hub),f.body);
});

test('profile revocation cannot fall back to legacy authority, and pricing must match the chosen model',async t=>{
  const f=await fixture(t);
  assert.deepEqual(providerSettings({FILING_MODEL:'claude-test',FILING_PRICED_MODEL:'claude-other'}),{});
  const stop=await startMemoryRuntime(f.store,{BRAIN_MEMORY_POLICY:JSON.stringify(policy)});
  await stop();
  const api=f.restart();
  const res=await createMemoryMcp(api.store,'demo',p).fetch(new Request('https://example.test/mcp'));
  assert.equal(res.status,403);
});

test('shadow never changes live queue state or consumes the apply lease',async t=>{
  const f=await fixture(t);
  await f.api.remember(p,{...f.c,text:'Confirmed exam 2026-03-12'});
  await f.api.remember(p,{...f.c,text:'Confirmed exam 2026-04-12',idempotencyKey:'second-key'});
  const entries=()=>f.api.db.prepare('SELECT * FROM memory_entries').all();
  const before=entries();
  assert.equal((await f.worker.runDue(p.userId,day,'shadow')).deferred,2);
  assert.deepEqual(entries(),before);
  assert.equal(f.api.db.prepare('SELECT count(*) n FROM filing_observations').get()?.n,2);
  assert.equal((await f.worker.runDue(p.userId,day,'apply')).deferred,2);
  assert.equal(f.api.db.prepare('SELECT count(*) n FROM filing_questions').get()?.n,1);
});

test('unpublished intent must recheck new contrary evidence before a retry',async t=>{
  const f=await fixture(t);
  const r=await f.api.remember(p,{...f.c,text:'Confirmed exam 2026-03-12'});
  const e=f.api.get(r.memoryId) as Lease,plan=renderPlan(e,policy.version,hub,f.body);
  f.api.db.prepare("UPDATE memory_entries SET plan=?,lease='old',expires=1 WHERE id=?").run(JSON.stringify(plan),e.id);
  await f.api.remember(p,{...f.c,text:'Confirmed exam 2026-04-12',idempotencyKey:'second-key'});
  await f.write(hub,f.body+'\nNewer hub');
  await f.worker.runDue(p.userId,day,'apply');
  assert.equal(f.api.get(e.id)?.filing,'needs_owner');
  await assert.rejects(f.read(plan.target.path),{code:'ENOENT'});
  assert.equal(await f.read(hub),f.body+'\nNewer hub');
});

test('current edits stay distinct from immutable evidence, moved managed notes never enter legacy discovery',async t=>{
  const f=await fixture(t);
  const api=new Intake(f.store,{...policy,vaultReaders:[p.clientId]});
  const r=await api.remember(p,f.c);
  const markdown=await f.read(r.path!);
  await f.write(r.path!,markdown+'\nAfterediting');
  await f.write('Moved.md',markdown+'\nManagedonly');
  await f.store.index.refresh();
  const view=api.inspect(p,{memoryId:r.memoryId});
  assert.equal(view.status,'edited');
  assert.ok(view.text.includes('Afterediting'));
  assert.notEqual(view.revision,r.revision);
  assert.equal(api.search(p,{query:'Afterediting'}).items.length,1);
  assert.equal(api.search(p,{query:'Managedonly'}).items.length,0);
  assert.equal((await f.store.asPrincipal(p,()=>f.store.search('Managedonly'))).length,0);
  assert.equal(f.api.inspect(p,{memoryId:r.memoryId}).status,'historical');
});

test('no malformed record or credentials enter a receipt, index or queue',async t=>{
  const f=await fixture(t);
  for(const c of [{...f.c,text:'https://demo.test/?token=synthetic'},{...f.c,text:'bad\ud800'},
    {...f.c,source:{...f.c.source,system:'sk-'+'a'.repeat(32)}}])assert.throws(()=>f.api.record(p,c),/RETENTION_DENIED/);
  assert.equal(f.api.db.prepare('SELECT COUNT(*) n FROM memory_entries').get()?.n,0);
});

test('shadow rotates its sample without touching queue order',async t=>{
  const f=await fixture(t);
  for(let i=0;i<26;i++){
    await f.api.remember(p,{...f.c,idempotencyKey:'example-key-'+i,text:'Item'+i,confidence:'proposed'});
  }
  for(const date of [day,next])await f.worker.runDue(p.userId,date,'shadow');
  assert.equal(f.api.db.prepare('SELECT count(distinct id) n FROM filing_observations').get()?.n,26);
  assert.equal(f.api.db.prepare('SELECT sum(attempts) n FROM memory_entries').get()?.n,0);
});

test('revocation during context resolution prevents provider dispatch',async t=>{
  const f=await fixture(t,true);
  await f.api.remember(p,f.c);
  let checks=0,calls=0;
  const api=new Intake(f.store,policy,()=>++checks===1);
  const worker=new FilingWorker(api,[{...route,strategy:'claude'}],{recommend:async()=>{calls++;throw Error('never')}});
  await worker.runDue(p.userId,day,'shadow');
  assert.ok(checks>=2);assert.equal(calls,0);
});

test('only an explicit route can connect portable evidence to a private hub without disclosing it',async t=>{
  const f=await fixture(t,true);
  const r=await f.api.remember(p,f.c);
  await f.write(hub,f.body.replace('portability: portable','portability: private'));
  let calls=0;
  const claude={recommend:async():Promise<DecisionResult>=>{
    calls++;
    return {kind:'proposal',cached:false,decision:{action:'create',reasonCode:'NEW_EVIDENCE',targetId:hub,evidenceIds:[r.memoryId],relatedIds:[]}};
  }};
  const plain=new FilingWorker(f.api,[{...route,strategy:'claude'}],claude);
  await plain.runDue(p.userId,day,'shadow');
  assert.equal(calls,0);
  const allowed=new FilingWorker(f.api,[{...route,strategy:'claude',acceptPortableIntoPrivateHub:true}],claude);
  assert.equal((await allowed.runDue(p.userId,next,'shadow')).shadow,1);assert.equal(calls,1);
  assert.equal(f.api.get(r.memoryId)?.status,'inbox');
});

test('a file removed in Sync cannot confirm a new checkpoint and the journal remains searchable',async t=>{
  const f=await fixture(t);
  const r=await f.api.remember(p,f.c);
  assert.equal(f.api.inspect(p,{memoryId:r.memoryId}).status,'inbox');
  await f.store.index.refresh();
  await rm(join(f.store.vault,r.path!));
  await f.store.index.refresh();
  assert.equal(f.api.inspect(p,{memoryId:r.memoryId}).status,'historical');
  assert.equal(f.api.search(p,{query:'issuer'}).items[0].status,'historical');
});

test('an outstanding OIDC exchange cannot block Inbox saves or startup', {timeout:5000},async t=>{
  const f=await fixture(t);
  const token=join(f.root,'test-identity');
  await writeFile(token,'synthetic');
  let notify!:()=>void,release!:(res:Response)=>void;
  const started=new Promise<void>(resolve=>{notify=resolve;});
  const response=new Promise<Response>(resolve=>{release=resolve;});
  const calls=t.mock.method(globalThis,'fetch',async ()=>{notify();return response;});
  const stop=await startMemoryRuntime(f.store,{
    BRAIN_MEMORY_POLICY:JSON.stringify(policy),FILING_MODE:'shadow',
    FILING_ROUTES:JSON.stringify([{...route,strategy:'claude'}]),
    FILING_MODEL:'claude-test',FILING_PRICED_MODEL:'claude-test',FILING_MONTHLY_USD:'1',
    FILING_INPUT_USD_PER_MILLION:'1',FILING_OUTPUT_USD_PER_MILLION:'1',
    ANTHROPIC_SERVICE_ACCOUNT_ID:'test-account',ANTHROPIC_FEDERATION_RULE_ID:'test-rule',
    ANTHROPIC_ORGANIZATION_ID:'test-org',ANTHROPIC_WORKSPACE_ID:'test-workspace',ANTHROPIC_IDENTITY_TOKEN_FILE:token
  });
  try{
    await started;
    assert.equal((await f.api.remember(p,f.c)).status,'inbox');
    assert.equal(calls.mock.callCount(),1);
    assert.equal(f.api.db.prepare('SELECT count(*) AS n FROM claude_usage').get()?.n,0);
  }finally{
    release(new Response(null,{status:401}));
    await stop();
  }
});

test('large Inbox items wait for the daily worker and survive over-limit counts or intervening edits',async t=>{
  for(const edit of [true,false]){
    const f=await fixture(t,true);
    let counts=0,calls=0;
    const text='Verified progress. '.repeat(3100)+'Last line of evidence.';
    const claude=new ClaudeFiling(f.api.db,{model:'claude-sonnet-5-6',monthlyUsd:1,inputUsdPerMillion:2,outputUsdPerMillion:10,
      client:{messages:{
        countTokens:async()=>{
          counts++;
          if(edit)await f.write(hub,f.body+'\nUpdated during count');
          return {input_tokens:edit?50_000:50_001};
        },
        stream:()=>{calls++;throw Error('unexpected generation');}
      }}});
    const worker=new FilingWorker(f.api,[{...route,strategy:'claude'}],claude);
    const receipt=await f.api.remember(p,{...f.c,text});
    assert.equal(receipt.status,'inbox');
    assert.equal(counts,0);
    const before=await f.read(receipt.path!);
    assert.ok(before.includes(text));
    assert.equal((await worker.runDue(p.userId,day,'apply')).deferred,1);
    assert.equal(counts,1);
    assert.equal(calls,0);
    assert.equal(f.api.get(receipt.memoryId)?.status,'inbox');
    assert.equal(await f.read(receipt.path!),before);
    assert.equal(f.api.db.prepare('SELECT cost_micros FROM claude_usage').get()?.cost_micros,0);
  }
});
