import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrainStore} from '../server/store.ts';

const sources=[{title:'Synthetic decision',uri:'urn:test:staged',observedAt:'2026-12-17T00:00:00Z',excerpt:'The new plan is confirmed.'}];
const stage={path:'00 Inbox/Synthetic change.md',markdown:'# Synthetic change\nThe new plan is confirmed.',sources,expectedRevision:null,idempotencyKey:'stage-change'};
async function fixture(t:any,allowPrivatePersonalStorage=false) {
 const root=await mkdtemp(join(tmpdir(),'staged-writes-')),vault=join(root,'vault');
 await mkdir(join(vault,'01 Projects'),{recursive:true});
 const store=new BrainStore({vault,data:join(root,'state'),writeMode:'inbox-first',allowPrivatePersonalStorage,writeAssessor:async()=>{throw Error('Unexpected assessor call');},judge:async()=>{throw Error('Jev unavailable');}});
 t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
 return {store,vault};
}
async function capture(store:BrainStore) {
 const staged=await store.remember(stage,'Grok');assert.equal(staged.status,'applied');
 assert.equal((await store.remember(stage,'Grok')).id,staged.id);
 const item=(await store.listWork({kind:'inbox'}))[0];assert.equal(item.path,stage.path);
 return {...stage,path:'01 Projects/Plan.md',sourcePath:stage.path,expectedRevision:staged.revision!,idempotencyKey:'file-change'};
}
test('inbox-first permits two cloud writes without Jev, but not direct or substituted content',async t=>{
 const {store,vault}=await fixture(t);
 assert.equal((await store.status()).writeMode,'inbox-first');
 await assert.rejects(store.remember({...stage,path:'01 Projects/Plan.md'},'Grok'),/Inbox/);
 const input=await capture(store);
 await assert.rejects(store.promote({...input,markdown:'# Unstaged',idempotencyKey:'unstaged-content'},'Another agent'),/staged/i);
 const done=await store.promote(input,'Another agent');assert.equal(done.status,'applied');
 assert.equal(await readFile(join(vault,input.path),'utf8'),stage.markdown);
 await assert.rejects(readFile(join(vault,stage.path)),{code:'ENOENT'});
 assert.equal((await store.promote(input,'Another agent')).id,done.id);
});
test('inbox-first promotion can update a permanent note only at its verified revision and can undo',async t=>{
 const {store,vault}=await fixture(t);
 const target=join(vault,'01 Projects/Plan.md'),old='# Original plan';
 await writeFile(target,old);
 const prior=await store.inspect('01 Projects/Plan.md'),input=await capture(store);
 await assert.rejects(store.promote(input,'Another agent'),/destination/i);
 const stale=await store.promote({...input,expectedDestinationRevision:'stale',idempotencyKey:'stale-dest-key'},'Another agent');
 assert.equal(stale.status,'needs_attention');assert.equal(await readFile(target,'utf8'),old);
 const done=await store.promote({...input,expectedDestinationRevision:prior.revision},'Another agent');
 assert.equal(done.status,'applied');assert.equal(await readFile(target,'utf8'),stage.markdown);
 const undo=await store.undoMemory({operationId:done.id,expectedRevision:done.revision!,reason:'Owner requested reversal',idempotencyKey:'undo-staged-change'},'Owner');
 assert.equal(undo.status,'applied');assert.equal(await readFile(target,'utf8'),old);
 assert.equal(await readFile(join(vault,stage.path),'utf8'),stage.markdown);
});
test('inbox-first does not widen hosted privacy or accept a restricted destination',async t=>{
 const {store,vault}=await fixture(t);
 const blocked=await store.remember({...stage,markdown:'---\ncontains_client_data: true\n---\n# Synthetic',idempotencyKey:'stage-sensitive'},'Grok');
 assert.equal(blocked.status,'needs_attention');
 const input=await capture(store);
 await writeFile(join(vault,input.path),'---\nsensitivity: private\n---\n# Synthetic private');
 const current=await store.inspect(input.path);
 const held=await store.promote({...input,expectedDestinationRevision:current.revision},'Another agent');
 assert.equal(held.status,'needs_attention');assert.match(held.reason,/privacy|excluded/i);
 assert.equal(await readFile(join(vault,stage.path),'utf8'),stage.markdown);
});
test('two MCP identities can stage then promote with no mandatory assessment or intermediary write',async t=>{
 const {store}=await fixture(t,true);
 const {createMemoryMcp}=await import('../server/mcp.ts');
 const clients=[createMemoryMcp(store,'Grok'),createMemoryMcp(store,'Another agent')];
 async function call(i:number,name:string,args:object){
   const response=await clients[i].fetch(new Request('https://brain.test/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}));
   const text=await response.text(),r=JSON.parse(text.startsWith('event:')||text.startsWith('data:')?text.split('\n').find(l=>l.startsWith('data:'))!.slice(5):text);
   assert.ok(!r.error&&!r.result?.isError,JSON.stringify(r));
   return JSON.parse(r.result.content[0].text);
 }
 const staged=await call(0,'remember',stage);assert.equal(staged.status,'applied');
 const filed=await call(1,'promote',{...stage,path:'01 Projects/Plan.md',sourcePath:stage.path,expectedRevision:staged.revision,idempotencyKey:'cross-client-promote'});
 assert.equal(filed.status,'applied');assert.equal(filed.actor,'Another agent');
 const privateStage={...stage,path:'00 Inbox/Private.md',markdown:privatePersonal('# Synthetic private'),idempotencyKey:'mcp-private-stage'};
 assert.equal((await call(1,'brain_status',{})).allowPrivatePersonalStorage,true);
 const privateStaged=await call(0,'remember',privateStage);
 assert.equal(privateStaged.status,'applied');
 const privateFiled=await call(1,'promote',{...privateStage,path:'01 Projects/Private.md',sourcePath:privateStage.path,expectedRevision:privateStaged.revision,idempotencyKey:'mcp-private-promote'});
 assert.equal(privateFiled.status,'applied');
 const read=await call(1,'inspect',{path:privateFiled.path});
 assert.equal(read.markdown,privateStage.markdown);
 assert.equal(read.assessmentAllowed,false);
});

test('inbox-first cannot apply a suggested connection directly to a permanent note',async t=>{
 const {store,vault}=await fixture(t);
 await writeFile(join(vault,'01 Projects/Plan.md'),'# Plan');
 await writeFile(join(vault,'01 Projects/Guide.md'),'# Guide');
 const a=await store.inspect('01 Projects/Plan.md'),b=await store.inspect('01 Projects/Guide.md');
 const c={id:'test-connection',source:a.path,target:b.path,sourceRevision:a.revision,targetRevision:b.revision,status:'proposed'};
 store.db.prepare('INSERT INTO connections VALUES(?,?)').run(c.id,JSON.stringify(c));
 await assert.rejects(store.reviewConnection(c.id,'accept','Another agent'),/Inbox/);
 assert.equal(await readFile(join(vault,a.path),'utf8'),'# Plan');
 assert.equal((await store.reviewConnection(c.id,'dismiss','Another agent')).status,'dismissed');
});

test('undoing an update cannot restore an Inbox source with a newly shadowed reference',async t=>{
 const {store,vault}=await fixture(t);
 await writeFile(join(vault,'Reference.md'),'# Reference');
 await writeFile(join(vault,'01 Projects/Plan.md'),'# Plan');
 const existing=await store.inspect('01 Projects/Plan.md');
 const updated={...stage,markdown:stage.markdown+'\n\n[[Reference]]'};
 const staged=await store.remember(updated,'Grok');
 const filed=await store.promote({...updated,path:existing.path,sourcePath:updated.path,expectedRevision:staged.revision!,expectedDestinationRevision:existing.revision,idempotencyKey:'promote-link-check'},'Another agent');
 assert.equal(filed.status,'applied');
 await writeFile(join(vault,'00 Inbox/Reference.md'),'# Different reference');
 const undone=await store.undoMemory({operationId:filed.id,expectedRevision:filed.revision!,reason:'Owner requested undo',idempotencyKey:'undo-shadowed-ref'},'Owner');
 assert.equal(undone.status,'needs_attention');assert.match(undone.reason,/links/);
 assert.equal(await readFile(join(vault,existing.path),'utf8'),updated.markdown);
});

test('undoing a promoted update restores a heading link that follows the Inbox note',async t=>{
 const {store,vault}=await fixture(t);
 const path='01 Projects/Plan.md',original='# Original plan';
 await writeFile(join(vault,path),original);
 const current=await store.inspect(path);
 const updated={...stage,path:'00 Inbox/Plan.md',markdown:'# Plan\n\n[[Plan#Details]]\n\n[[01 Projects/Plan#Details]]\n\n## Details\nConfirmed.'};
 const staged=await store.remember(updated,'Grok');
 assert.equal(staged.status,'applied');
 const filed=await store.promote({...updated,path,sourcePath:updated.path,expectedRevision:staged.revision!,expectedDestinationRevision:current.revision,idempotencyKey:'promote-self-link'},'Another agent');
 assert.equal(filed.status,'applied',filed.reason);
 const undo=await store.undoMemory({operationId:filed.id,expectedRevision:filed.revision!,reason:'Owner requested undo',idempotencyKey:'undo-self-link'},'Owner');
 assert.equal(undo.status,'applied',undo.reason);
 assert.equal(await readFile(join(vault,path),'utf8'),original);
 assert.equal(await readFile(join(vault,updated.path),'utf8'),updated.markdown);
});

const privatePersonal=(body:string,fields='scope: personal\nsensitivity: high\nportability: private\ncontains_client_data: false')=>'---\n'+fields+'\n---\n'+body;
test('opted-in private personal notes stage and promote without assessment or relabeling',async t=>{
 const {store,vault}=await fixture(t,true);
 const target='01 Projects/Private test.md',original=privatePersonal('# Original');
 await writeFile(join(vault,target),original);
 const current=await store.inspect(target);
 const markdown=privatePersonal('# Update');
 const input={...stage,markdown};
 await assert.rejects(store.assessMemory({...input,intent:'capture'},'First agent'),/assessment privacy scope/);
 assert.equal((await store.status()).allowPrivatePersonalStorage,true);
 const staged=await store.remember(input,'First agent');
 assert.equal(staged.status,'applied',staged.reason);
 assert.equal((await store.inspect(stage.path)).assessmentAllowed,false);
 const stagedRelabel=await store.remember({...input,markdown:'# Downgraded labels',expectedRevision:staged.revision!,idempotencyKey:'stage-relabel'},'Other agent');
 assert.equal(stagedRelabel.status,'needs_attention');
 const done=await store.promote({...input,path:target,sourcePath:stage.path,expectedRevision:staged.revision!,expectedDestinationRevision:current.revision,idempotencyKey:'private-update'},'Other agent');
 assert.equal(done.status,'applied',done.reason);
 assert.equal(await readFile(join(vault,target),'utf8'),markdown);
 assert.equal((await store.inspect(target)).assessmentAllowed,false);
 const undo=await store.undoMemory({operationId:done.id,expectedRevision:done.revision!,reason:'Owner requested reversal',idempotencyKey:'undo-private-update'},'Owner');
 assert.equal(undo.status,'applied',undo.reason);
 assert.equal(await readFile(join(vault,target),'utf8'),original);
 assert.equal(await readFile(join(vault,stage.path),'utf8'),markdown);
});

test('private storage stays opt-in and does not permit work, client data, or ambiguous labels',async t=>{
 const optedOut=await fixture(t);
 assert.equal((await optedOut.store.remember({...stage,markdown:privatePersonal('# Test')},'Agent')).status,'needs_attention');
 const {store,vault}=await fixture(t,true);
 const good='scope: personal\nsensitivity: high\nportability: private\ncontains_client_data: false';
 const blocked=[good.replace('personal','work'),good.replace('false','true'),good.replace('false','"false"'),good.replace('high','unknown'),good.replace('contains_client_data: false','unknown: false'),good+'\nSensitivity: high',good+'\nportability: portable'];
 for(const [i,fields] of blocked.entries()){
  const held=await store.remember({...stage,markdown:privatePersonal('# Test',fields),idempotencyKey:'blocked-private-'+i},'Agent');
  assert.equal(held.status,'needs_attention',fields);
 }
 const target='01 Projects/Private test.md',original=privatePersonal('# Original');
 await writeFile(join(vault,target),original);
 const past=await store.inspect(target);
 const staged=await store.remember(stage,'Agent');
 const held=await store.promote({...stage,path:target,sourcePath:stage.path,expectedRevision:staged.revision!,expectedDestinationRevision:past.revision,idempotencyKey:'promote-relabel'},'Agent');
 assert.equal(held.status,'needs_attention');
 assert.equal(await readFile(join(vault,target),'utf8'),original);
});
