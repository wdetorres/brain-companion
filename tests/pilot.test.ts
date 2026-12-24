import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {clientFlow,fixture,owner,origin} from './auth-fixture.ts';
import {BrainStore} from '../server/store.ts';
import {startMemoryRuntime} from '../server/memory-runtime.ts';
import {createHandler} from '../server/http.ts';
import {memoryFor} from '../server/mcp-memory.ts';

test('only previously approved clients get parallel access and a policy change cannot revive revoked access',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pilot-'));
  const store=new BrainStore({vault:join(root,'vault'),data:join(root,'state'),judge:async()=>{throw Error('offline')},
    writeMode:'inbox-first',allowPrivateSynthesis:true});
  const {db,service}=await fixture(t),{cookie,user}=await owner(service,db);
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  await writeFile(join(store.vault,'Existing.md'),'# Historical record\nOrchid');
  const first=await clientFlow(service,cookie),second=await clientFlow(service,cookie);
  const before=await first.tokens(),newer=await second.tokens();
  const handle=createHandler(store,{auth:service});
  async function call(token:string,pilot:boolean,name?:string,args:object={}){
    const res=await handle(new Request(origin+'/mcp'+(pilot?'?profile=memory':''),{method:'POST',headers:{
      authorization:'Bearer '+token,'Content-Type':'application/json','MCP-Protocol-Version':'2025-11-25',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:args}:{}})}));
    if(!res.ok)return {status:res.status};
    const text=await res.text();
    return JSON.parse(text.split('\n').find(s=>s.startsWith('data:'))?.slice(5)??text).result;
  }
  const token=before.access_token;
  assert.ok((await call(token,false)).tools.length>3);
  const env={BRAIN_MEMORY_PILOT:JSON.stringify({version:'pilot',sources:['urn:test:']})};
  await store.learnSearch({question:'where is the flower record',path:'Existing.md'},'tester');
  let stop=await startMemoryRuntime(store,env,db);
  try{
    // The service asks taught questions again by itself, and reports the score.
    let status:any;
    for(let i=0;i<100&&!status?.searchCheck;i++){await new Promise(r=>setTimeout(r,20));status=JSON.parse((await call(token,false,'brain_status')).content[0].text);}
    assert.deepEqual({...status.searchCheck,at:''},{at:'',questions:1,first:1,topFive:1,withoutLessons:{first:1,topFive:1},missed:[]});
    assert.deepEqual((await call(token,true)).tools.map((x:{name:string})=>x.name),['remember','search','inspect']);
    assert.equal((await call(token,false,'brain_status')).content[0].text.includes('profile=memory'),true);
    assert.equal((await call(token,true,'search',{query:'orchid'})).structuredContent.items.length,1);
    assert.equal((await call(newer.access_token,true)).status,403);
    const input={text:'Verified fact.',idempotencyKey:'test-00003',source:{system:'user',ref:'urn:test:fact',observedAt:'2026-12-02T12:00:00Z'},privacy:{scope:'personal',sensitivity:'normal',portability:'private',containsClientData:false}};
    const saved=(await call(token,true,'remember',input)).structuredContent;
    assert.equal(saved.status,'inbox');
    await call(newer.access_token,false);await stop();
    stop=await startMemoryRuntime(store,env,db);
    assert.equal((await call(newer.access_token,true)).status,403);
    db.prepare('DELETE FROM oauthConsent WHERE clientId=?').run(first.client.client_id);
    assert.throws(()=>memoryFor(store)!.inspect({userId:user.id,clientId:first.client.client_id},{memoryId:saved.memoryId}),/DENIED/);
  }finally{await stop();}
});

test('a named cohort enrolls later clients and removing it restores the frozen cohort',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pilot-cohort-'));
  const store=new BrainStore({vault:join(root,'vault'),data:join(root,'state'),judge:async()=>{throw Error('offline')},
    writeMode:'inbox-first',allowPrivateSynthesis:true});
  const {db,service}=await fixture(t),{cookie}=await owner(service,db);
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  const first=await clientFlow(service,cookie),second=await clientFlow(service,cookie);
  const before=await first.tokens(),newer=await second.tokens();
  const handle=createHandler(store,{auth:service});
  async function call(token:string,pilot:boolean){
    const res=await handle(new Request(origin+'/mcp'+(pilot?'?profile=memory':''),{method:'POST',headers:{
      authorization:'Bearer '+token,'Content-Type':'application/json','MCP-Protocol-Version':'2025-11-25',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})}));
    return res.status;
  }
  await call(before.access_token,false);
  const pilot=JSON.stringify({version:'pilot',sources:['urn:test:']});
  let stop=await startMemoryRuntime(store,{BRAIN_MEMORY_PILOT:pilot},db);
  try{
    assert.equal(await call(before.access_token,true),200);
    await call(newer.access_token,false);
    assert.equal(await call(newer.access_token,true),403);
    await stop();
    stop=await startMemoryRuntime(store,{BRAIN_MEMORY_PILOT:pilot,BRAIN_MEMORY_PILOT_COHORT:'refresh-1'},db);
    assert.equal(await call(newer.access_token,true),200);
    assert.equal(await call(before.access_token,true),200);
    assert.equal(memoryFor(store)!.policy.version,'pilot');
    await stop();
    stop=await startMemoryRuntime(store,{BRAIN_MEMORY_PILOT:pilot},db);
    assert.equal(await call(newer.access_token,true),403);
    assert.equal(await call(before.access_token,true),200);
    await stop();
    await assert.rejects(startMemoryRuntime(store,{BRAIN_MEMORY_PILOT:pilot,BRAIN_MEMORY_PILOT_COHORT:'bad name'},db),/Invalid memory policy/);
    stop=async()=>{};
  }finally{await stop();}
});
