import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrainStore,assessMemorySchema,rememberSchema} from '../server/store.ts';
import {safeSource,canFile,canRead,canSendToClaude,canStoreInbox,intakePolicySchema, type IntakePolicy} from '../server/policy.ts';
import {createHandler} from '../server/http.ts';
import {fixture as authFixture,origin} from './auth-fixture.ts';

const writer={userId:'owner',clientId:'writer'}, reader={...writer,clientId:'reader'};
const scopes=['personal','career','finance','work-demo'];
const grant={clientId:writer.clientId,sources:['urn:demo:'],scopes,content:'approved_synthesis',actions:['read','inbox','file']};
const policy=intakePolicySchema.parse({version:'1',ownerId:'owner',grants:[grant,{...grant,clientId:'reader',actions:['read']}]});
const denied={code:'RETENTION_DENIED'};
const source={uri:'urn:demo:example',title:'Example',observedAt:'2026-12-22T00:00:00Z'};
function candidate(scope='career',sensitivity='normal'){
  const key='evidence-'+scope+'-'+sensitivity;
  return {idempotencyKey:key,path:'00 Inbox/'+key+'.md',sources:[source],expectedRevision:null,
    markdown:['---','scope: '+scope,'sensitivity: '+sensitivity,'portability: private','contains_client_data: false',
      'confidence: low','---','# Unfiled','fixtureevidence'].join('\n')};
}
async function fixture(t:TestContext,options:{legacy?:boolean;evaluator?:boolean}={}){
  const root=await mkdtemp(join(tmpdir(),'brain-policy-')),vault=join(root,'vault');
  let calls=0;
  const provider=async()=>{calls++;throw Error('No external calls expected');};
  const open=(intakePolicy?:IntakePolicy)=>new BrainStore({vault,data:join(root,'state'),writeMode:'inbox-first',
    allowPrivateSynthesis:options.legacy,privateScopes:['career','personal','finance','financial','demo','work-demo'],intakePolicy,judge:provider,
    ...(options.evaluator?{writeAssessor:provider,connectionJudge:provider,recallJudge:provider}:{})});
  let store=open(options.legacy?undefined:policy);
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});assert.equal(calls,0);});
  return {vault,store,reopen(next?:IntakePolicy){store.close();store=open(next);return store;}};
}

test('retentionIndependentOfAssessment',async t=>{
  for(const evaluator of [true,false]){
    const {store}=await fixture(t,{evaluator});
    for(const scope of scopes)for(const sensitivity of ['normal','high','private','internal']){
      const input=candidate(scope,sensitivity);
      await assert.rejects(store.asPrincipal(reader,()=>store.remember(input,'writer')),denied);
      const op=await store.asPrincipal(writer,()=>store.remember(input,'display name'));
      assert.equal(op.status,'applied');
      assert.equal((await store.asPrincipal(reader,()=>store.inspect(input.path))).markdown,input.markdown);
    }
    assert.equal((await store.asPrincipal(reader,()=>store.search('fixtureevidence',20))).length,16);
    await store.asPrincipal(writer,()=>store.recall('fixtureevidence'));
  }
});

test('noPayloadOnDeniedTransition',async t=>{
  const {store,vault}=await fixture(t,{evaluator:true});
  const valid=candidate();
  const applied=await store.asPrincipal(writer,()=>store.remember(valid,'A'));
  const logs:unknown[][]=[];
  for(const method of ['info','error','log','warn'] as const)t.mock.method(console,method,(...args:unknown[])=>logs.push(args));
  const marker='syntheticforbidden', rejected={...valid,expectedRevision:'stale',idempotencyKey:'changed-scope',
    markdown:candidate('personal').markdown+'\n'+marker,sources:[{...source,title:marker,uri:'urn:demo:'+marker,excerpt:marker}]};
  await store.asPrincipal(writer,async()=>{
    await assert.rejects(store.remember(rejected,'A'),denied);
    await assert.rejects(store.assessMemory({...rejected,intent:'capture'},'A'),denied);
    await mkdir(join(vault,'01 Projects'));
    await assert.rejects(store.promote({...rejected,path:'01 Projects/Test.md',sourcePath:valid.path},'A'),denied);
    for(const change of ['contains_client_data: true','containsClientData: false','contains_pii: true','sensitivity: high','raw_transcript: true']){
      await assert.rejects(store.remember({...rejected,markdown:valid.markdown.replace('confidence: low',change)+'\n'+marker},'A'),denied);
    }
    await assert.rejects(store.remember({...rejected,markdown:valid.markdown+'\npassword: '+marker},'A'),denied);
    await assert.rejects(store.remember({...rejected,markdown:valid.markdown,sources:[source,{...source,uri:'urn:other:'+marker}]},'A'),denied);
  });
  assert.equal((await store.operation(applied.id))?.status,'applied');
  assert.equal(await readFile(join(vault,valid.path),'utf8'),valid.markdown);
  for(const table of ['operations','assessments','connections','work','observed','note_index','note_fts','intake_origins']){
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM '+table).all()).includes(marker),table);
  }
  assert.ok(!JSON.stringify(logs).includes(marker));
  assert.equal((await store.listWork({kind:'proposal'})).length,0);
});

test('grantRevokedDuringRetry',async t=>{
  const f=await fixture(t),input=candidate();
  const op=await f.store.asPrincipal(writer,()=>f.store.remember(input,'A'));
  const job=(await f.store.listWork())[0];
  await assert.rejects(f.store.asPrincipal(reader,()=>f.store.claimWork(job.id,'writer')),denied);
  const store=f.reopen({...policy,grants:[]});
  await store.asPrincipal(writer,async()=>{
    await assert.rejects(store.remember(input,'A'),denied);
    await assert.rejects(store.undoMemory({operationId:op.id,expectedRevision:op.revision!,idempotencyKey:'undo-revoked',reason:'Owner asked'},'A'),denied);
    await assert.rejects(store.inspect(input.path),/not found/i);
    assert.equal(await store.operation(op.id),undefined);
    assert.deepEqual(await store.search('fixtureevidence'),[]);
    assert.deepEqual(await store.listWork(),[]);
  });
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM operations').get()?.n,1);
});

test('unknown sensitivity requires an explicit restricted boundary and cannot be filed or disclosed',()=>{
  const labels={scope:'career',sensitivity:'new_label',portability:'private',containsClientData:false};
  assert.equal(canStoreInbox(writer,source.uri,labels,policy).allowed,false);
  const restricted=intakePolicySchema.parse({...policy,grants:[{...grant,actions:['read','inbox','file','claude','restricted']}]});
  assert.deepEqual(canStoreInbox(writer,source.uri,labels,restricted),{allowed:true,zone:'restricted'});
  assert.equal(canRead(reader,source.uri,labels,restricted),false);
  assert.equal(canFile(writer,source.uri,labels,restricted),false);
  assert.equal(canSendToClaude(writer,source.uri,labels,restricted),false);
  assert.equal(canStoreInbox({...writer,userId:'foreign'},source.uri,labels,restricted).allowed,false);
  for(const prefix of ['','*','urn:','https://example.org','https://admin@example.org/']){
    assert.throws(()=>intakePolicySchema.parse({...policy,grants:[{...grant,sources:[prefix]}]}));
  }
});

test('MCP honors the authenticated client ID and never a display name',async t=>{
  const {store}=await fixture(t);
  const {service}=await authFixture(t);
  const handler=createHandler(store,{auth:{...service,bearer:async header=>({...writer,clientId:header==='Bearer allowed'?'writer':'reader',name:'writer',scope:'brain'})}});
  const call=async(key:string,input:object)=>{
    const result=await handler(new Request(origin+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+key,
      Accept:'application/json, text/event-stream','Content-Type':'application/json','MCP-Protocol-Version':'2025-11-25'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'remember',arguments:input}})}));
    return result.text();
  };
  const body=await call('denied',{...candidate(),markdown:candidate().markdown+'\nsyntheticforbidden'});
  assert.match(body,/RETENTION_DENIED/);assert.doesNotMatch(body,/syntheticforbidden/);
  assert.match(await call('allowed',candidate()),/applied/);
});

test('legacy owner opt-in is bounded and v2 Markdown is never legacy work',async t=>{
  const {store,vault}=await fixture(t,{legacy:true,evaluator:true});
  await assert.rejects(store.remember(candidate(),'writer'),denied);
  await store.asPrincipal(writer,async()=>{
    for(const scope of ['career','personal','finance','financial','demo','work-demo'])assert.equal((await store.remember(candidate(scope),'writer')).status,'applied');
    await assert.rejects(store.remember(candidate('work-other'),'writer'),denied);
    const path='00 Inbox/m_01234567-1234-1234-abcd-0123456789ab.md';
    await writeFile(join(vault,path),'# Managed');
    await assert.rejects(store.remember({...candidate(),path},'writer'),denied);
    await assert.rejects(store.inspect(path),/not found/i);
  });
  assert.equal((await store.listWork()).length,6);
});

test('denied legacy proposals cannot be approved into successor proposals',async t=>{
  const {store}=await fixture(t,{legacy:true});
  const c=candidate('work-other');
  const op={id:'legacy',actor:'writer',path:c.path,status:'needs_attention',before:null,proposed:c.markdown,sources:c.sources};
  store.db.prepare('INSERT INTO operations(id,payload) VALUES(?,?)').run(op.id,JSON.stringify(op));
  assert.equal((await store.operation(op.id))?.approvalBlocked,true);
  await assert.rejects(store.reviewMemory({id:op.id,action:'accept',reason:'test',idempotencyKey:'attempt-approval'},'owner',true),denied);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM operations').get()?.n,1);
});

test('a permitted historical hold becomes inspectable for source verification without automatic acceptance',async t=>{
  const {store}=await fixture(t,{legacy:true});
  const c=candidate('career');
  const op={id:'legacy',actor:'old',path:c.path,status:'needs_attention',before:null,proposed:c.markdown,sources:c.sources};
  store.db.prepare('INSERT INTO operations(id,payload) VALUES(?,?)').run(op.id,JSON.stringify(op));
  await store.asPrincipal(writer,async()=>{
    const old=await store.operation(op.id);
    assert.equal(old?.status,'needs_attention');
    assert.equal(old?.proposed,c.markdown);
    assert.ok(!old?.approvalBlocked);
    await assert.rejects(store.inspect(c.path),/not found/i);
  });
});

test('no synced restricted file, malformed embedded provenance or retry without read access',async t=>{
  const f=await fixture(t);
  let store=f.reopen(intakePolicySchema.parse({...policy,grants:[{...grant,actions:['read','inbox','restricted']}]}));
  await store.asPrincipal(writer,async()=>{
    await assert.rejects(store.remember(candidate('career','unclassified'),'test'),denied);
    const input=candidate();
    for(const yaml of ['sources: [invalid]','sources: [{title: Other, uri: "urn:other:value", observedAt: date}]']){
      await assert.rejects(store.remember({...input,markdown:input.markdown.replace('confidence: low',yaml)},'test'),denied);
    }
    await store.remember(input,'test');
  });
  store=f.reopen(intakePolicySchema.parse({...policy,grants:[{...grant,actions:['inbox']}]}));
  await assert.rejects(store.asPrincipal(writer,()=>store.remember(candidate(),'test')),denied);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM operations').get()?.n,1);
});

test('encoded Obsidian paths in query values are distinct from path traversal and credential parameters',()=>{
  assert.equal(safeSource('obsidian://open?vault=Demo&file=Folder%2FNote.md'),true);
  assert.equal(safeSource('https://demo.test/folder%2Fnote'),false);
  assert.equal(safeSource('https://demo.test/page?%74oken=test'),false);
});

test('removing strict grants cannot disclose edited or moved records after restart',async t=>{
  const f=await fixture(t),input=candidate();
  await f.store.asPrincipal(writer,()=>f.store.remember(input,'A'));
  await writeFile(join(f.vault,'Edited.md'),input.markdown+' edited');
  const store=f.reopen(undefined);
  await store.asPrincipal(reader,async()=>{
    await assert.rejects(store.inspect('Edited.md'),/not found/i);
    assert.deepEqual(await store.search('fixtureevidence'),[]);
  });
});

test('nested privacy does not silently disappear and private domains stay local on missing portability',async t=>{
  const {store,vault}=await fixture(t,{legacy:true,evaluator:true});
  const input=candidate();
  for(const schema of [rememberSchema,assessMemorySchema]){
    const extra=schema===assessMemorySchema?{intent:'capture'}:{};
    assert.equal(schema.safeParse({...input,...extra,sources:[{...source,excerpt:'Synthetic',contains_client_data:true}]}).success,false);
  }
  assert.equal(rememberSchema.safeParse({...input,expectedRevision:'password: synthetic'}).success,false);
  await store.asPrincipal(writer,async()=>{
    for(const yaml of ['source: https://example.test/?token=synthetic','sources: [{title: Source, uri: "urn:demo:safe", observedAt: date, contains_client_data: true}]']){
      await assert.rejects(store.remember({...input,markdown:input.markdown.replace('confidence: low',yaml)},'test'),denied);
    }
    await writeFile(join(vault,'History.md'),'---\nscope: finance\nsensitivity: normal\n---\nhistoryfixture');
    await store.recall('historyfixture');
  });
});
