import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore} from '../server/store.ts';
import {InboxFiling,withExtraRoutes} from '../server/inbox-filing.ts';
import {createMemoryMcp} from '../server/mcp.ts';
import {registerMemory} from '../server/mcp-memory.ts';
import {relinkMarkdown} from '../server/promotion.ts';
import {parseNote} from '../server/vault.ts';
import {Intake} from '../server/intake.ts';
import {intakePolicySchema} from '../server/policy.ts';

const p={userId:'owner',clientId:'writer'};
const now=new Date('2026-04-10T17:59:00Z'),next=new Date('2026-04-10T18:00:00Z');
const hub='02 Areas/Example/Example.md',target='02 Areas/Example/A.md';
const route={scope:'career',hubScope:'personal',sensitivity:'normal',hub};
const header='---\nscope: career\nsensitivity: normal\nportability: private\ncontains_client_data: false\n';
const initial=header.replace('career','personal')+'---\n# Example\nOriginal contents\n';
function request(id='A',body='Example evidence',extra=''){
  const sources=[{uri:'urn:demo:'+id,observedAt:'2026-04-01T12:00:00Z',title:'Original'}];
  const markdown=header+'type: fact\nstatus: inbox\nconfidence: verified\n'+extra+'sources: '+JSON.stringify(sources)+'\n---\n# Record '+id+'\n'+body+'\n';
  return {path:'00 Inbox/'+id+'.md',markdown,sources,expectedRevision:null,idempotencyKey:'delivery-'+id,filingIntent:'auto' as const};
}
async function setup(t:TestContext){
  const root=await mkdtemp(join(tmpdir(),'local-inbox-'));
  const store=new BrainStore({vault:join(root,'vault'),data:join(root,'data'),writeMode:'inbox-first',
    allowPrivateSynthesis:true,privateScopes:['career','personal'],judge:async()=>{throw Error('unexpected external call');}});
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  await mkdir(join(store.vault,'02 Areas/Example'),{recursive:true});
  await writeFile(join(store.vault,hub),initial);
  const worker=(approved:object[]=[],active=(a:typeof p)=>a.userId===p.userId&&a.clientId===p.clientId,routes=[route])=>
    new InboxFiling(store,JSON.stringify({routes,approved}),active);
  const save=(input=request())=>store.asPrincipal(p,()=>store.remember(input,'client'));
  return {store,worker,save};
}
test('real MCP discovers engine filing, accepts Inbox first, returns checked receipt and reverse link exactly once',async t=>{
  const {store,worker}=await setup(t);
  const policy=intakePolicySchema.parse({version:'v1',ownerId:p.userId,vaultReaders:[p.clientId],grants:[{
    clientId:p.clientId,profile:'v2',content:'approved_synthesis',sources:['urn:demo:'],scopes:['career'],actions:['inbox','read','file']
  }]});
  registerMemory(store,new Intake(store,policy),true);
  store.filing={mode:'apply',legacyInbox:true,providerConfigured:false,schedule:'02:00 Asia/Manila'};
  const call=async(name:string,args:object={})=>{
    const client=createMemoryMcp(store,'client',p);
    const r=await client.fetch(new Request('https://brain.test/mcp',{method:'POST',
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}));
    const text=await r.text(),reply=JSON.parse(text.split('\n').find(s=>s.startsWith('data:'))?.slice(5)??text);
    assert.ok(!reply.result.isError,text);return JSON.parse(reply.result.content[0].text);
  };
  assert.deepEqual((await call('brain_status')).filing,store.filing);
  const op=await call('remember',request());
  assert.equal(op.filingIntent,'auto');
  const job=(await call('list_work',{kind:'inbox'})).items[0];
  assert.equal(job.operationId,op.id);
  assert.equal(job.filingIntent,'auto');
  await assert.rejects(store.claimWork(job.id,'client'),/Service owns/);
  await assert.rejects(store.asPrincipal(p,()=>store.remember({...request(),filingIntent:'manual',
    markdown:op.proposed+'edit',expectedRevision:op.revision,idempotencyKey:'manual-update'},'client')),/Service owns/);
  await assert.rejects(store.asPrincipal(p,()=>store.promote({...request(),path:target,sourcePath:op.path,expectedRevision:op.revision,idempotencyKey:'another-move'},'client')),/Service owns/);
  assert.equal((await call('inspect',{path:op.path})).revision,op.revision);
  assert.equal((await worker().runDue(now)).filed,1);
  const result=(await call('inspect',{operationId:op.id})).filingResult;
  assert.equal(result.status,'filed');
  assert.equal(result.path,target);
  const note=await call('inspect',{path:target});
  assert.deepEqual(note.sources,op.sources);
  assert.match(note.markdown,/status: reviewed\nreviewed: 2026-04-10/);
  assert.equal(note.revision,result.revision);
  assert.deepEqual(note.links,[hub]);
  assert.deepEqual((await store.inspect(hub)).links,[target]);
  assert.ok((await store.inspect(hub)).markdown.startsWith(initial));
  assert.equal((await call('remember',request())).id,op.id);
  assert.equal((await worker().runDue(now)).processed,0);
  assert.equal((await worker().runDue(next)).processed,0);
  await assert.rejects(store.inspect(op.path));
  assert.equal((await store.listWork({kind:'inbox'})).length,0);
});
test('only pinned revisions can migrate older attributed records, preserving links across moves',async t=>{
  const {store,worker}=await setup(t);
  const approvals=[];
  // The referring note must be handled first even if it arrived last.
  for(const id of ['B','A']){
    const input=request(id,id==='A'?'See [[00 Inbox/B|the second record]]':'Attribution retained','review_reason: verify attribution\n');
    const op=await store.asPrincipal(p,()=>store.remember({...input,filingIntent:undefined,
      markdown:input.markdown.replace('verified','reported')},'client'));
    approvals.unshift({operationId:op.id,revision:op.revision});
  }
  assert.equal((await worker([{...approvals[0],revision:'0'.repeat(64)}]).runDue(now)).held,2);
  assert.equal((await worker(approvals).runDue(next)).filed,2);
  const filed=await store.inspect(target);
  assert.match(filed.markdown,/confidence: reported\ninbox_review_reason: verify attribution/);
  assert.deepEqual(filed.links,['02 Areas/Example/B.md',hub]);
  assert.deepEqual(filed.unresolved,[]);
});
test('manual, uncertain, missing evidence, stale, conflicting and claimed stages stay intact',async t=>{
  const {store,save,worker}=await setup(t);
  const a=await save(),b=await save(request('B','uncertain outcome')),c=await save(request('C','text','review_reason: investigate\n'));
  const d=await store.asPrincipal(p,()=>store.remember({...request('D'),filingIntent:'manual'},'client'));
  const e=await save(request('E')),f=await save(request('F'));
  const g=await save({...request('G'),sources:request('H').sources});
  await writeFile(join(store.vault,target),'# Other');
  await writeFile(join(store.vault,e.path),e.proposed+'Extra');
  const job=store.work.active('note:'+f.path)!;
  store.work.claim(job.id,'other');
  assert.equal((await worker().runDue(now)).filed,0);
  for(const op of [a,b,c,d,f,g])assert.equal((await store.inspect(op.path)).markdown,op.proposed);
  assert.equal((await store.inspect(e.path)).markdown,e.proposed+'Extra');
  assert.equal((await store.inspect(target)).markdown,'# Other');
  assert.equal((await store.operation(a.id))?.filingResult?.reason,'POSSIBLE_DUPLICATE');
  assert.equal((await store.operation(g.id))?.filingResult?.reason,'SOURCE_CHECK_REQUIRED');
  assert.equal(store.work.get(job.id)?.status,'claimed');
  assert.ok((await store.listWork({kind:'inbox'})).some(j=>'filingResult' in j));
});
test('ambiguous routes and revoked consent cannot confer authority',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  assert.equal((await worker([],undefined,[route,route]).runDue(now)).held,1);
  assert.equal((await worker([],()=>false).runDue(next)).held,1);
  assert.equal((await store.operation(op.id))?.filingResult?.reason,'POLICY_WAIT');
  assert.equal((await store.inspect(op.path)).revision,op.revision);
  assert.equal(await readFile(join(store.vault,hub),'utf8'),initial);
});
test('a stop between the exact stage and move resumes without duplicate writes',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  const stop=()=>!store.db.prepare("SELECT id FROM operations WHERE idem LIKE 'stage-%'").get();
  assert.equal((await worker([],stop).runDue(now)).held,1);
  assert.match((await store.inspect(op.path)).markdown,/status: reviewed/);
  assert.equal((await worker().runDue(next)).filed,1);
  assert.equal((await store.operation(op.id))?.filingResult?.status,'filed');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE idem LIKE 'stage-%'").get()?.n,1);
});
test('resume after move verifies current target and preserves intervening parent edits',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  const stop=()=>!store.db.prepare("SELECT id FROM operations WHERE idem LIKE 'move-%' AND json_extract(payload,'$.status')='applied'").get();
  assert.equal((await worker([],stop).runDue(now)).link_pending,1);
  assert.equal((await store.operation(op.id))?.filingResult?.status,'link_pending');
  await writeFile(join(store.vault,hub),initial+'New parent text');
  assert.equal((await worker().runDue(next)).filed,1);
  assert.match((await store.inspect(hub)).markdown,/New parent text/);
  assert.deepEqual((await store.inspect(hub)).links,[target]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE idem LIKE 'move-%'").get()?.n,1);
});
test('a scan cannot complete an interrupted engine move without consent',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  const stop=()=>!store.db.prepare("SELECT id FROM operations WHERE idem LIKE 'move-%'").get();
  assert.equal((await worker([],stop).runDue(now)).held,1);
  await store.snapshot();
  assert.equal((await store.inspect(op.path)).revision,(await store.inspect(target)).revision);
  await worker([],()=>false).runDue(next);
  assert.equal((await store.inspect(op.path)).revision,(await store.inspect(target)).revision);
  assert.equal((await worker().runDue(new Date(next.getTime()+86400000))).filed,1);
  await assert.rejects(store.inspect(op.path));
});
test('a failed publication retries after verifying the target is absent',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  const stop=()=>!store.db.prepare("SELECT id FROM operations WHERE idem LIKE 'move-%'").get();
  assert.equal((await worker([],stop).runDue(now)).held,1);
  await rm(join(store.vault,target));
  assert.equal((await worker().runDue(next)).filed,1);
  assert.equal((await store.operation(op.id))?.filingResult?.status,'filed');
});
test('oversize hub blocks filing before source preparation',async t=>{
  const {store,save,worker}=await setup(t);
  await writeFile(join(store.vault,hub),initial+'x'.repeat(131072));
  const op=await save();
  assert.equal((await worker().runDue(now)).held,1);
  assert.equal((await store.inspect(op.path)).revision,op.revision);
  assert.equal((await store.operation(op.id))?.filingResult?.reason,'HUB_TOO_LARGE');
});
test('pinned migrations preserve code literals and hold ambiguous Inbox links',async t=>{
  const {store,worker}=await setup(t);
  const input=request('A','The input was '+String.fromCharCode(96)+'[[00 Inbox/B]]'+String.fromCharCode(96));
  const op=await store.asPrincipal(p,()=>store.remember({...input,filingIntent:undefined},'client'));
  assert.equal((await worker([{operationId:op.id,revision:op.revision}]).runDue(now)).held,1);
  assert.equal((await store.inspect(op.path)).markdown,input.markdown);
});
function bare(id:string,sources:{uri:string,observedAt:string,title:string,excerpt?:string}[],body='Example evidence '+id){
  const markdown=header+'type: fact\nstatus: inbox\nconfidence: verified\n---\n# Record '+id+'\n'+body+'\n';
  return {path:'00 Inbox/'+id+'.md',markdown,sources,expectedRevision:null,idempotencyKey:'bare-capture-'+id,filingIntent:'auto' as const};
}
test('a capture without frontmatter sources files with its receipt sources recorded on the filed note',async t=>{
  const {store,save,worker}=await setup(t);
  const sources=[{uri:'urn:demo:bare',observedAt:'2026-04-01T12:00:00Z',title:'Receipt only',excerpt:'Supporting line'}];
  const op=await save(bare('A',sources));
  assert.equal((await worker().runDue(now)).filed,1);
  const result=(await store.operation(op.id))?.filingResult;
  assert.equal(result?.status,'filed');
  const note=await store.inspect(target);
  assert.deepEqual(note.sources,sources);
  assert.equal(note.invalidPrivacy,false);
  assert.match(note.markdown,/status: reviewed\nreviewed: 2026-04-10/);
});
test('a shared channel link alone is not a duplicate, but a repeated source set is',async t=>{
  const {store,save,worker}=await setup(t);
  const channel={uri:'urn:demo:channel',observedAt:'2026-04-01T12:00:00Z',title:'Channel'};
  await writeFile(join(store.vault,'02 Areas/Example/Earlier.md'),header+'sources: '+JSON.stringify([channel])+'\n---\n# Earlier\nOlder note\n');
  const other=await save(bare('A',[channel,{uri:'urn:demo:thread-1',observedAt:'2026-04-02T12:00:00Z',title:'Thread'}]));
  const repeat=await save(bare('B',[channel],'Different words'));
  await worker().runDue(now);
  assert.equal((await store.operation(other.id))?.filingResult?.status,'filed');
  assert.equal((await store.operation(repeat.id))?.filingResult?.reason,'POSSIBLE_DUPLICATE');
});
test('file now retries today\'s holds with the nightly checks and leaves the nightly marker alone',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  assert.equal((await worker([],undefined,[{...route,scope:'personal'}]).runDue(now)).held,1);
  assert.equal((await store.operation(op.id))?.filingResult?.reason,'ROUTE_REQUIRED');
  assert.equal((await worker().runDue(now)).processed,0);
  const filer=worker();
  assert.deepEqual(await filer.runNow(now),{processed:1,filed:1,held:0,link_pending:0,remaining:0,refiled:0});
  assert.deepEqual(await filer.runNow(now),{processed:0,filed:0,held:0,link_pending:0,remaining:0,refiled:0});
  assert.equal(store.db.prepare("SELECT value FROM metadata WHERE key='inbox-day'").get()?.value,'2026-04-10');
  assert.equal((await store.inspect(target)).sources.length,1);
});
test('file now tries each held note once per day and reports what is left',async t=>{
  const {store,save,worker}=await setup(t);
  for(const id of ['A','B'])await save(request(id));
  const filer=worker([],undefined,[{...route,scope:'personal'}]);
  assert.deepEqual(await filer.runNow(now),{processed:2,filed:0,held:2,link_pending:0,remaining:0,refiled:0});
  assert.equal((await filer.runNow(now)).processed,0);
  assert.equal(store.db.prepare("SELECT value FROM metadata WHERE key='inbox-day'").get(),undefined);
  assert.equal((await worker().runDue(next)).filed,2);
});

test('extra routes are appended to the main filing setting, and a bad extra list leaves it as it was',async t=>{
  const {store,save}=await setup(t);
  const main=JSON.stringify({routes:[{...route,scope:'personal'}],approved:[]});
  assert.equal(withExtraRoutes(main),main);
  assert.equal(withExtraRoutes(main,'not json'),main);
  assert.equal(withExtraRoutes(main,JSON.stringify([{...route,sensitivity:'secret'}])),main);
  const merged=withExtraRoutes(main,JSON.stringify([route]));
  assert.deepEqual(JSON.parse(merged).routes,[{...route,scope:'personal'},route]);
  const op=await save();
  const active=(a:typeof p)=>a.userId===p.userId&&a.clientId===p.clientId;
  assert.equal((await new InboxFiling(store,main,active).runNow(now)).held,1);
  assert.equal((await store.operation(op.id))?.filingResult?.reason,'ROUTE_REQUIRED');
  assert.equal((await new InboxFiling(store,merged,active).runNow(now)).filed,1);
  assert.equal((await store.inspect(target)).sources.length,1);
});
test('filing rewrites links in filed notes that point at the moving Inbox note, but not links from other Inbox notes',async t=>{
  const {store,save,worker}=await setup(t);
  const linker='02 Areas/Example/Linker.md';
  await writeFile(join(store.vault,linker),header+'---\n# Linker\nSee [[00 Inbox/A|the record]] and [[00 Inbox/A#Details]].\n');
  const op=await save();
  assert.equal((await worker().runDue(now)).filed,1);
  assert.equal((await store.operation(op.id))?.filingResult?.status,'filed');
  const after=await store.inspect(linker);
  assert.match(after.markdown,/See \[\[02 Areas\/Example\/A\|the record\]\] and \[\[02 Areas\/Example\/A#Details\]\]\./);
  assert.deepEqual(after.links,[target]);
  assert.deepEqual(after.unresolved,[]);
});
test('an Inbox note linking by its Inbox path still holds the move',async t=>{
  const {store,save,worker}=await setup(t);
  const op=await save();
  await writeFile(join(store.vault,'00 Inbox/Pointer.md'),header+'type: fact\nstatus: inbox\nconfidence: verified\n---\n# Pointer\nSee [[00 Inbox/A]].\n');
  await worker().runDue(now);
  assert.equal((await store.operation(op.id))?.filingResult?.reason,'CHECK_LINKS');
  assert.match((await store.inspect('00 Inbox/Pointer.md')).markdown,/\[\[00 Inbox\/A\]\]/);
});
test('relinkMarkdown keeps aliases and headings and leaves other links alone',()=>{
  const notes=[parseNote('00 Inbox/A.md','# A\n',''),parseNote('02 Areas/Example/Other.md','# Other\n','')];
  const note=parseNote('02 Areas/Example/L.md','# L\n[[00 Inbox/A|x]] [[A#h]] [[Other]] `[[00 Inbox/A]]` ``[[00 Inbox/A]]``\n','');
  assert.equal(relinkMarkdown([...notes,note],note,'00 Inbox/A.md','02 Areas/Example/A.md'),
    '# L\n[[02 Areas/Example/A|x]] [[02 Areas/Example/A#h]] [[Other]] `[[00 Inbox/A]]` ``[[00 Inbox/A]]``\n');
});
test('a referring note the engine may not change holds the move before any link is rewritten',async t=>{
  const {store,save,worker}=await setup(t);
  const filed='02 Areas/Example/Linker.md',outside='02 Areas/Example/Readme.md';
  await writeFile(join(store.vault,filed),header+'---\n# Linker\nSee [[00 Inbox/A]].\n');
  await writeFile(join(store.vault,outside),'# Readme\nSee [[00 Inbox/A]].\n');
  const op=await save();
  await worker().runDue(now);
  assert.equal((await store.operation(op.id))?.filingResult?.reason,'CHECK_LINKS');
  assert.match((await store.inspect(filed)).markdown,/\[\[00 Inbox\/A\]\]/);
});

const project='01 Projects/Demo/Demo.md',projectTarget='01 Projects/Demo/A.md';
async function projectHub(store:BrainStore,extra='type: project\nproject: true\n',sensitivity='normal'){
  await mkdir(join(store.vault,'01 Projects/Demo'),{recursive:true});
  await writeFile(join(store.vault,project),header.replace('career','personal').replace('normal',sensitivity)+extra+'---\n# Demo\nProject hub\n');
}
test('a note that names a project hub as its Parent files into that project and the hub links back',async t=>{
  const {store,save,worker}=await setup(t);
  await projectHub(store);
  const op=await save(request('A','Parent: [[01 Projects/Demo/Demo]]\nExample evidence'));
  assert.equal((await worker().runDue(now)).filed,1);
  assert.equal((await store.operation(op.id))?.filingResult?.path,projectTarget);
  const filed=await store.inspect(projectTarget);
  assert.deepEqual(filed.links,[project]);
  assert.doesNotMatch(filed.markdown,/02 Areas\/Example/);
  assert.ok((await store.inspect(project)).links.includes(projectTarget));
  assert.equal((await store.inspect(hub)).markdown,initial);
});
test('a project hub with other labels takes the note into its folder without a link written into the hub',async t=>{
  const {store,save,worker}=await setup(t);
  await projectHub(store,undefined,'private');
  const before=await readFile(join(store.vault,project),'utf8');
  await save(request('A','Parent: [[01 Projects/Demo/Demo]]\nExample evidence'));
  assert.equal((await worker().runDue(now)).filed,1);
  assert.deepEqual((await store.inspect(projectTarget)).links,[project]);
  assert.equal(await readFile(join(store.vault,project),'utf8'),before);
});
test('a Parent that is not a hub, is in another scope, or is one of two projects leaves the route as it was',async t=>{
  const cases:[string,(store:BrainStore)=>Promise<void>,string][]=[
    ['not a hub',store=>projectHub(store,''),'Parent: [[01 Projects/Demo/Demo]]'],
    ['another scope',async store=>{await projectHub(store);await writeFile(join(store.vault,project),header+'type: project\n---\n# Demo\n');},
      'Parent: [[01 Projects/Demo/Demo]]'],
    ['two projects',async store=>{
      await projectHub(store);
      await mkdir(join(store.vault,'01 Projects/Other'),{recursive:true});
      await writeFile(join(store.vault,'01 Projects/Other/Other.md'),header.replace('career','personal')+'type: project\n---\n# Other\n');
    },'Parent: [[01 Projects/Demo/Demo]]\nParent: [[01 Projects/Other/Other]]'],
  ];
  for(const [name,prepare,body] of cases){
    const {store,save,worker}=await setup(t);
    await prepare(store);
    await save(request('A',body+'\nExample evidence'));
    assert.equal((await worker().runDue(now)).filed,1,name);
    assert.equal((await store.inspect(target)).path,target,name);
  }
});
test('a note filed before its project hub existed moves there once, with links in filed notes kept working',async t=>{
  const {store,save,worker}=await setup(t);
  await projectHub(store,'');
  const op=await save(request('A','Parent: [[01 Projects/Demo/Demo]]\nExample evidence'));
  assert.equal((await worker().runDue(now)).filed,1);
  const linker='02 Areas/Example/Linker.md';
  await writeFile(join(store.vault,linker),header+'---\n# Linker\nSee [[02 Areas/Example/A|the record]].\n');
  await projectHub(store);
  const summary=await worker().runNow(next);
  assert.equal(summary.refiled,1);
  await assert.rejects(store.inspect(target));
  const moved=await store.inspect(projectTarget);
  assert.match(moved.markdown,/# Record A/);
  assert.equal((await store.operation(op.id))?.filingResult?.path,projectTarget);
  assert.match((await store.inspect(linker)).markdown,/\[\[01 Projects\/Demo\/A\|the record\]\]/);
  assert.ok((await store.inspect(project)).links.includes(projectTarget));
  assert.equal((await worker().runNow(new Date('2026-04-12T00:00:00Z'))).refiled,0);
});
test('a filed note that was edited after filing is not moved',async t=>{
  const {store,save,worker}=await setup(t);
  await projectHub(store,'');
  await save(request('A','Parent: [[01 Projects/Demo/Demo]]\nExample evidence'));
  assert.equal((await worker().runDue(now)).filed,1);
  const text=await readFile(join(store.vault,target),'utf8');
  await writeFile(join(store.vault,target),text+'\nA line Wilson added.\n');
  await projectHub(store);
  assert.equal((await worker().runNow(next)).refiled,0);
  assert.match((await store.inspect(target)).markdown,/A line Wilson added/);
});
test('only the first link after Parent names the home; a Related link on the same line does not',async t=>{
  const {store,save,worker}=await setup(t);
  await projectHub(store);
  await save(request('A','Parent: [[02 Areas/Example/Example]]. Related: [[01 Projects/Demo/Demo]]\nParent: [[01 Projects/Demo/Demo]\nExample evidence'));
  assert.equal((await worker().runDue(now)).filed,1);
  assert.equal((await store.inspect(target)).path,target);
  await assert.rejects(store.inspect(projectTarget));
});
test('a filed note that stays put records why',async t=>{
  const {store,save,worker}=await setup(t);
  await projectHub(store,'');
  const op=await save(request('A','Parent: [[01 Projects/Demo/Demo]]\nExample evidence'));
  assert.equal((await worker().runDue(now)).filed,1);
  await writeFile(join(store.vault,target),(await readFile(join(store.vault,target),'utf8'))+'\nAn edit.\n');
  await projectHub(store);
  assert.equal((await worker().runNow(next)).refiled,0);
  const moved=(await store.operation(op.id))?.filingResult?.operationId;
  const row=store.db.prepare('SELECT value FROM metadata WHERE key=?').get('refile:'+moved);
  assert.equal(JSON.parse(String(row?.value)).reason,'EDITED_SINCE_FILING');
});
test('after its project hub is relabelled internal, an internal note filed there is listed on the hub',async t=>{
  const {store,save,worker}=await setup(t);
  store.relabelOwner=p.userId;
  await projectHub(store);
  const hubNote=await store.inspect(project);
  const relabelled=await store.asPrincipal(p,()=>store.relabelMemory({path:project,expectedRevision:hubNote.revision,sensitivity:'internal',
    reason:'Owner asked',sources:[{uri:'urn:demo:ask',observedAt:'2026-04-01T12:00:00Z',title:'Owner request'}],idempotencyKey:'relabel-demo-hub'},'client'));
  assert.equal(relabelled.status,'applied');
  const internal={...route,sensitivity:'internal' as const};
  const input=request('A','Parent: [[01 Projects/Demo/Demo]]\nExample evidence');
  await save({...input,markdown:input.markdown.replace('sensitivity: normal','sensitivity: internal')});
  assert.equal((await worker([],undefined,[internal]).runDue(now)).filed,1);
  assert.ok((await store.inspect(project)).links.includes(projectTarget));
});
