import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {BrainStore} from '../server/store.ts';
import {createMemoryMcp} from '../server/mcp.ts';

// All notes are invented.
const sources=[{title:'Owner said [so]',uri:'https://example.com/thread(1)',observedAt:'2026-06-02T09:00:00Z'}];
const labels='scope: personal\nportability: private\nsensitivity: private\ncontains_client_data: false\n';
const plan='02 Areas/Personal/Plan.md',next='02 Areas/Personal/Next plan.md';
const text=`---\n${labels}status: reviewed\nupdated: 2026-05-01\ntags:\n  - home\n---\n# Plan\n\nThe walk starts at 8 AM on Sunday.\n\nBring water.\n\nParent: [[Personal]]\n`;
async function fixture(t:any){
  const root=await mkdtemp(join(tmpdir(),'brain-update-')),vault=join(root,'vault');
  const notes:Record<string,string>={[plan]:text,[next]:`---\n${labels}---\n# Next plan\nThe walk moved to a lake.`,'02 Areas/Personal/Personal.md':`---\n${labels}---\n# Personal\n[[Plan]]`,
    '00 Inbox/Waiting.md':`---\n${labels}status: inbox\n---\n# Waiting\nStill here.`,'04 Archives/Old.md':'# Old\nHistory.','BRAIN.md':'# Policy\nRules.'};
  for(const [path,body] of Object.entries(notes)){await mkdir(dirname(join(vault,path)),{recursive:true});await writeFile(join(vault,path),body);}
  const store=new BrainStore({vault,data:join(root,'data'),writeMode:'inbox-first',allowPrivateSynthesis:true,judge:async()=>{throw Error('unused');}});
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  const as=<T>(fn:()=>Promise<T>)=>store.asPrincipal({userId:'owner',clientId:'agent'},fn);
  const input=async(change:object={})=>({path:plan,expectedRevision:(await store.inspect(plan)).revision,edits:[{find:'starts at 8 AM',replace:'starts at 9 AM'}],reason:'The start time moved',sources,idempotencyKey:'update-plan-1',...change});
  return {store,vault,as,input,read:(path=plan)=>readFile(join(vault,path),'utf8')};
}
test('one call corrects a filed note, keeps the rest and records why',async t=>{
  const f=await fixture(t),input=await f.input(),op=await f.as(()=>f.store.updateMemory(input,'Agent'));
  assert.equal(op.status,'applied');
  const saved=await f.read(),day=saved.match(/^updated: (\d{4}-\d{2}-\d{2})$/m)![1];
  assert.notEqual(day,'2026-05-01');
  assert.equal(saved,text.replace('8 AM','9 AM').replace('2026-05-01',day)+`\n## Changes\n- ${day}: The start time moved ([Owner said so](https://example.com/thread%281%29))\n`);
  // An exact retry returns the same change, even though the text is gone.
  assert.equal((await f.as(()=>f.store.updateMemory(input,'Agent'))).id,op.id);assert.equal(await f.read(),saved);
  await assert.rejects(f.as(()=>f.store.updateMemory({...input,reason:'Other'},'Agent')),/key reused/);
  assert.deepEqual((await f.store.inspect(plan)).unresolved,[]);
});
test('a second update adds to the same list and undo restores the text before it',async t=>{
  const f=await fixture(t);await f.as(async()=>f.store.updateMemory(await f.input(),'Agent'));const first=await f.read();
  const op=await f.as(async()=>f.store.updateMemory(await f.input({edits:[{find:'Bring water.',replace:'Bring water and a hat.'}],idempotencyKey:'update-plan-2'}),'Agent'));
  assert.equal((await f.read()).match(/^## Changes$/gm)?.length,1);assert.equal((await f.read()).match(/^- \d{4}/gm)?.length,2);
  const undo=await f.as(()=>f.store.undoMemory({operationId:op.id,expectedRevision:op.revision!,reason:'Owner asked',idempotencyKey:'undo-plan-2'},'Agent'));
  assert.equal(undo.status,'applied');assert.equal(await f.read(),first);
});
test('a note can be marked as replaced by another note',async t=>{
  const f=await fixture(t),op=await f.as(async()=>f.store.updateMemory(await f.input({edits:undefined,supersededBy:next,reason:'The walk moved'}),'Agent'));
  assert.equal(op.status,'applied');assert.match(await f.read(),/^superseded_by: "\[\[02 Areas\/Personal\/Next plan\]\]"$/m);
  assert.match(await f.read(),/The walk starts at 8 AM/);
  await assert.rejects(f.as(async()=>f.store.updateMemory(await f.input({supersededBy:'02 Areas/Personal/Missing.md',idempotencyKey:'update-plan-3'}),'Agent')),/existing note/);
});
test('unsafe or unclear updates change nothing',async t=>{
  const f=await fixture(t),before=await f.read();let n=0;
  const attempt=async(change:object,error:RegExp|object)=>{const input=await f.input({idempotencyKey:'refused-'+(++n)+'-key',...change});await assert.rejects(f.as(()=>f.store.updateMemory(input,'Agent')),error);};
  await attempt({expectedRevision:'stale'},/changed since/);
  await attempt({edits:[{find:'not there',replace:'x'}]},/not in the note body/);
  await attempt({edits:[{find:'a',replace:'x'}]},/more than once/);
  await attempt({edits:[{find:'sensitivity: private',replace:'sensitivity: normal'}]},/not in the note body/);
  await attempt({edits:[{find:'Bring water.',replace:'password: hunter2'}]},{code:'RETENTION_DENIED'});
  await attempt({edits:[],supersededBy:undefined},/Supply edits/);
  await attempt({path:'00 Inbox/Waiting.md'},/waiting to be filed/);
  await attempt({path:'04 Archives/Old.md'},/Only notes in/);
  await attempt({path:'BRAIN.md'},/read-only/);
  await attempt({path:'02 Areas/../BRAIN.md'},/Invalid note path/);
  assert.equal(await f.read(),before);
});
test('an update cannot wipe most of a longer note or break links that use its title',async t=>{
  const f=await fixture(t),long=`---\n${labels}---\n# Garden map\n\n${Array.from({length:40},(_,i)=>`Bed ${i} holds plant${i} beside stone${i}.`).join('\n')}\n`;
  await writeFile(join(f.vault,plan),long);await writeFile(join(f.vault,next),'# Next\n[[Garden map]]');
  const body=long.slice(long.indexOf('Bed 0'));
  await assert.rejects(f.as(async()=>f.store.updateMemory(await f.input({edits:[{find:body,replace:'gone '.repeat(400)}]}),'Agent')),/more than half/);
  await assert.rejects(f.as(async()=>f.store.updateMemory(await f.input({edits:[{find:'# Garden map',replace:'# Garden'}]}),'Agent')),/break links/);
  assert.equal(await f.read(),long);
});
test('a note still being filed waits, and client data stays blocked',async t=>{
  const f=await fixture(t);f.store.db.exec('CREATE TABLE inbox_filing(job TEXT PRIMARY KEY,day TEXT NOT NULL,plan TEXT)');
  f.store.db.prepare('INSERT INTO inbox_filing VALUES(?,?,?)').run('job','2026-06-01',JSON.stringify({target:plan}));
  await assert.rejects(f.as(async()=>f.store.updateMemory(await f.input(),'Agent')),/still finishing/);
  f.store.db.exec('DELETE FROM inbox_filing');
  await writeFile(join(f.vault,plan),text.replace('data: false','data: true'));
  await assert.rejects(f.as(async()=>f.store.updateMemory(await f.input({idempotencyKey:'client-note-key'}),'Agent')),{code:'RETENTION_DENIED'});
});
test('Windows line endings and notes without front matter survive an update',async t=>{
  const f=await fixture(t);await writeFile(join(f.vault,plan),text.replaceAll('\n','\r\n'));
  await f.as(async()=>f.store.updateMemory(await f.input(),'Agent'));
  const saved=await f.store.inspect(plan);assert.equal(saved.invalidPrivacy,false);assert.equal(saved.privacy?.sensitivity,'private');assert.match(saved.body,/9 AM/);
});
test('the tool is offered on an inbox-first server only',async t=>{
  const f=await fixture(t),list=async(store:BrainStore)=>{
    const response=await createMemoryMcp(store,'Agent').fetch(new Request('https://brain.test/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})}));
    return response.text();
  };
  assert.match(await list(f.store),/"update_memory"/);
  const root=await mkdtemp(join(tmpdir(),'brain-direct-')),direct=new BrainStore({vault:join(root,'vault'),data:join(root,'data'),judge:async()=>{throw Error('unused');}});
  t.after(async()=>{direct.close();await rm(root,{recursive:true,force:true});});
  assert.doesNotMatch(await list(direct),/"update_memory"/);
});

test('a Changes heading inside a code example is left alone',async t=>{
  const f=await fixture(t),example='```md\n## Changes\n- old example\n```\n';
  await writeFile(join(f.vault,plan),text+'\n'+example);
  await f.as(async()=>f.store.updateMemory(await f.input(),'Agent'));
  const saved=await f.read();assert.ok(saved.includes(example));assert.match(saved.slice(saved.indexOf(example)+example.length),/^\n## Changes\n- \d{4}/);
});

test('a new change line goes after the whole last entry, details included',async t=>{
  const f=await fixture(t),list='## Changes\n- first\n- second\n  detail\n\n  more detail\n  - nested\n\nRelated: [[Personal]]\n';
  await writeFile(join(f.vault,plan),text+'\n'+list);
  await f.as(async()=>f.store.updateMemory(await f.input(),'Agent'));
  assert.match(await f.read(),/- second\n  detail\n\n  more detail\n  - nested\n- \d{4}-\d{2}-\d{2}: The start time moved [^\n]*\n\nRelated: \[\[Personal\]\]\n$/);
});

test('quoted front matter names are updated, not repeated',async t=>{
  const f=await fixture(t);await writeFile(join(f.vault,plan),text.replace('updated: 2026-05-01','"updated": 2026-05-01\n\'superseded_by\' : "[[Personal]]"'));
  const op=await f.as(async()=>f.store.updateMemory(await f.input({supersededBy:next}),'Agent'));
  assert.equal(op.status,'applied');
  const saved=await f.read();assert.equal(saved.match(/updated/g)?.length,1);assert.equal(saved.match(/superseded_by/g)?.length,1);assert.match(saved,/Next plan/);
});
