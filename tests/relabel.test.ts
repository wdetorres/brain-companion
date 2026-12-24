import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore} from '../server/store.ts';

const owner={userId:'owner',clientId:'writer'},other={userId:'someone',clientId:'writer'};
const sources=[{uri:'urn:demo:owner-request',observedAt:'2026-04-01T12:00:00Z',title:'Owner asked for the label change'}];
const head=(sensitivity:string)=>'---\ntype: project\nscope: career\nportability: private\nsensitivity: '+sensitivity+'\ncontains_client_data: false\n---\n';
const hub='01 Projects/Demo/Demo.md',linked='01 Projects/Demo/Linked.md';
async function setup(t:TestContext,hubSensitivity='normal',body='# Demo\nProject hub\n'){
  const root=await mkdtemp(join(tmpdir(),'relabel-'));
  const store=new BrainStore({vault:join(root,'vault'),data:join(root,'data'),writeMode:'inbox-first',
    allowPrivateSynthesis:true,privateScopes:['career'],judge:async()=>{throw Error('unexpected external call');}});
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  store.relabelOwner=owner.userId;
  await mkdir(join(store.vault,'01 Projects/Demo'),{recursive:true});
  await writeFile(join(store.vault,hub),head(hubSensitivity)+body);
  const relabel=async(sensitivity:'normal'|'internal',key='relabel-'+sensitivity,who=owner)=>{
    const note=await store.inspect(hub);
    return store.asPrincipal(who,()=>store.relabelMemory({path:hub,expectedRevision:note.revision,sensitivity,reason:'Owner asked',sources,idempotencyKey:key},'client'));
  };
  return {store,relabel};
}
test('the owner can make a normal note internal, only the label line changes, and undo puts it back',async t=>{
  const {store,relabel}=await setup(t);
  const before=await readFile(join(store.vault,hub),'utf8');
  const op=await relabel('internal');
  assert.equal(op.status,'applied');
  assert.deepEqual(op.relabel,{from:'normal',to:'internal',reason:'Owner asked'});
  const after=await readFile(join(store.vault,hub),'utf8');
  assert.equal(after,before.replace('sensitivity: normal','sensitivity: internal'));
  assert.equal((await store.inspect(hub)).privacy?.sensitivity,'internal');
  const undone=await store.asPrincipal(owner,()=>store.undoMemory({operationId:op.id,expectedRevision:op.revision!,reason:'Owner asked',idempotencyKey:'undo-relabel'},'client'));
  assert.equal(undone.status,'applied');
  assert.equal(await readFile(join(store.vault,hub),'utf8'),before);
  // An exact retry of the finished undo returns it.
  const retried=await store.asPrincipal(owner,()=>store.undoMemory({operationId:op.id,expectedRevision:op.revision!,reason:'Owner asked',idempotencyKey:'undo-relabel'},'client'));
  assert.equal(retried.id,undone.id);
});
test('an internal note becomes normal only when every note it links is normal',async t=>{
  const {store,relabel}=await setup(t,'internal','# Demo\nSee [[01 Projects/Demo/Linked]].\n');
  await writeFile(join(store.vault,linked),head('internal')+'# Linked\n');
  await assert.rejects(relabel('normal'),/links 1 note\(s\) that are not normal/);
  assert.equal((await store.inspect(hub)).privacy?.sensitivity,'internal');
  await writeFile(join(store.vault,linked),head('normal')+'# Linked\n');
  const retry=await relabel('normal','relabel-normal-2');
  assert.equal(retry.status,'applied');
  // An exact retry returns the same change.
  const again=await store.asPrincipal(owner,()=>store.relabelMemory({path:hub,expectedRevision:(retry as any).expectedRevision,sensitivity:'normal',reason:'Owner asked',sources,idempotencyKey:'relabel-normal-2'},'client'));
  assert.equal(again.id,retry.id);
  assert.equal((await store.inspect(hub)).privacy?.sensitivity,'normal');
});
test('private labels, unknown targets, other people and the same label are refused',async t=>{
  const {store,relabel}=await setup(t,'private');
  await assert.rejects(relabel('internal'),/private and high labels stay/);
  assert.equal((await store.inspect(hub)).privacy?.sensitivity,'private');
  const {relabel:again}=await setup(t);
  await assert.rejects(again('normal'),/already has that label/);
  await assert.rejects(again('internal','by-someone',other),/Only the Brain owner/);
  const note=await store.inspect(hub);
  await assert.rejects(store.asPrincipal(owner,()=>store.relabelMemory({path:hub,expectedRevision:note.revision,
    sensitivity:'private' as 'internal',reason:'Owner asked',sources,idempotencyKey:'relabel-private'},'client')));
});
test('a link in the front matter also keeps a note from becoming normal',async t=>{
  const {store,relabel}=await setup(t,'internal','# Demo\nNo body links.\n');
  const text=await readFile(join(store.vault,hub),'utf8');
  await writeFile(join(store.vault,hub),text.replace('type: project\n','type: project\nsuperseded_by: "[[Linked]]"\n'));
  await writeFile(join(store.vault,linked),head('internal')+'# Linked\n');
  await assert.rejects(relabel('normal'),/not normal/);
});
test('undoing a change to internal is held while the note links a note that is not normal',async t=>{
  const {store,relabel}=await setup(t,'normal','# Demo\nSee [[Linked]].\n');
  await writeFile(join(store.vault,linked),head('normal')+'# Linked\n');
  const op=await relabel('internal');
  await writeFile(join(store.vault,linked),head('internal')+'# Linked\n');
  const undo=await store.asPrincipal(owner,()=>store.undoMemory({operationId:op.id,expectedRevision:op.revision!,reason:'Owner asked',idempotencyKey:'undo-held'},'client'));
  assert.equal(undo.status,'needs_attention');
  assert.match(undo.reason,/links notes that are not normal/);
  assert.equal((await store.inspect(hub)).privacy?.sensitivity,'internal');
});
