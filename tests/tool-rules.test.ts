import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {BrainStore} from '../server/store.ts';import {createMemoryMcp} from '../server/mcp.ts';import {savingRules} from '../server/tool-rules.ts';

const filing={mode:'apply',legacyInbox:true,schedule:'02:00 Example/Zone',providerConfigured:true};
async function open(t:any,options:object={},live:typeof filing|undefined=filing){
  const dir=await mkdtemp(join(tmpdir(),'brain-tool-rules-')),vault=join(dir,'vault');
  for(const folder of ['00 Inbox','01 Projects/Demo'])await mkdir(join(vault,folder),{recursive:true});
  await writeFile(join(vault,'01 Projects/Demo/Plan.md'),'# Plan\n\nThe launch is in May.');
  const store=new BrainStore({vault,data:join(dir,'state'),writeMode:'inbox-first',allowPrivateSynthesis:true,privateScopes:['personal'],judge:async()=>{throw Error('unused')},...options});
  store.filing=live;
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const handler=createMemoryMcp(store,'Test client',{userId:'owner-1',clientId:'client-1'});
  const call=async(method:string,params:object={})=>{
    const r=await handler.fetch(new Request('https://brain.example.com/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})),body=await r.text();
    return JSON.parse(body.startsWith('{')?body:body.split('\n').find(l=>l.startsWith('data:'))!.slice(5)).result;
  };
  const tool=async(name:string,args:object={})=>JSON.parse((await call('tools/call',{name,arguments:args})).content[0].text);
  const described=async()=>Object.fromEntries((await call('tools/list')).tools.map((x:any)=>[x.name,x.description])) as Record<string,string>;
  return {store,tool,described};
}

test('tool descriptions state the live saving rules',async t=>{
  const {described}=await open(t),d=await described();
  assert.match(d.remember,/only under 00 Inbox\//);assert.match(d.remember,/private note: filingIntent auto/);assert.match(d.remember,/02:00 Example\/Zone/);
  assert.match(d.remember,/Any other new note: filingIntent manual/);assert.match(d.remember,/says to file directly is out of date/);
  assert.doesNotMatch(d.remember,/direct writes remain supported/);
  assert.match(d.promote,/^Only for Inbox notes saved with filingIntent manual/);
  for(const name of ['search','recall','inspect'])assert.match(d[name],/a note that says to file directly is out of date/,name);
  assert.match(d.update_memory,/remember cannot edit one/);
  for(const name of ['remember','promote','search','recall','inspect','update_memory'])assert.ok(d[name].length<=1024,`${name} is ${d[name].length}`);
});

test('the wording follows the settings',async t=>{
  const manual=await (await open(t,{},{...filing,legacyInbox:false})).described();
  assert.match(manual.remember,/Omit filingIntent/);assert.doesNotMatch(manual.remember,/02:00/);assert.match(manual.promote,/^File a source-verified/);
  const direct=await (await open(t,{writeMode:'direct'},undefined)).described();
  assert.match(direct.remember,/direct writes remain supported/);assert.match(direct.search,/^Local search/);assert.match(direct.promote,/^File a source-verified/);
  assert.equal(savingRules({writeMode:'inbox-first',intakePolicy:{version:'v1',grants:[]},filing}),undefined);
});

test('the server does what the descriptions say',async t=>{
  const {tool}=await open(t),sources=[{title:'Example',uri:'urn:example:1',observedAt:'2026-01-01T00:00:00Z'}];
  const markdown='---\ntype: note\nscope: personal\nsensitivity: normal\nportability: private\ncontains_client_data: false\nstatus: inbox\nconfidence: verified\n---\n# Venue\n\nThe venue is booked.';
  const refused=await tool('remember',{path:'01 Projects/Demo/Venue.md',markdown:markdown.replace('portability: private','portability: portable'),sources,expectedRevision:null,idempotencyKey:'direct-save-1'});
  assert.match(refused.error,/Stage permanent changes in 00 Inbox/);
  const saved=await tool('remember',{path:'00 Inbox/Venue.md',markdown,sources,expectedRevision:null,idempotencyKey:'inbox-save-1',filingIntent:'auto'});
  assert.equal(saved.status,'applied');
  const plan=await tool('inspect',{path:'01 Projects/Demo/Plan.md'}),edit={expectedRevision:plan.revision,reason:'The date moved',sources};
  assert.match((await tool('remember',{path:plan.path,markdown:'# Plan\n\nThe launch is in June.',sources,expectedRevision:plan.revision,idempotencyKey:'overwrite-plan-1'})).error,/Stage permanent changes/);
  assert.equal((await tool('update_memory',{...edit,path:plan.path,edits:[{find:'in May',replace:'in June'}],idempotencyKey:'correct-plan-1'})).status,'applied');
  const waiting=await tool('inspect',{path:'00 Inbox/Venue.md'});
  assert.ok((await tool('update_memory',{...edit,path:waiting.path,expectedRevision:waiting.revision,edits:[{find:'booked',replace:'open'}],idempotencyKey:'correct-inbox-1'})).error);
});
