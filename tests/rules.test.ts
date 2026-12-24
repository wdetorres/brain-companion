import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {BrainStore} from '../server/store.ts';import {createMemoryMcp} from '../server/mcp.ts';import {currentRules,isRuleNote,rulesHeading} from '../server/rules.ts';

const base={writeMode:'inbox-first' as const,allowPrivateSynthesis:true,allowPrivatePersonalStorage:false,privateScopes:['personal'],accept:new Set(['new','update','promote']),filing:{legacyInbox:true,schedule:'02:00 Example/Zone'}};
const oldRule='# Policy\n\nEach agent files its own notes directly into Projects.';
async function open(t:any,options:object={}){
  const dir=await mkdtemp(join(tmpdir(),'brain-rules-')),vault=join(dir,'vault');
  for(const folder of ['00 Inbox','01 Projects/Demo','_System/Agents'])await mkdir(join(vault,folder),{recursive:true});
  await writeFile(join(vault,'BRAIN.md'),oldRule);await writeFile(join(vault,'_System/Agents/Setup.md'),'# Setup\n\nFile notes directly.');
  await writeFile(join(vault,'01 Projects/Demo/Plan.md'),'# Plan\n\nThe launch is in May.');
  const store=new BrainStore({vault,data:join(dir,'state'),writeMode:'inbox-first',allowPrivateSynthesis:true,privateScopes:['personal'],judge:async()=>{throw Error('unused')},...options});
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  const principal={userId:'owner-1',clientId:'client-1'};
  const handler=createMemoryMcp(store,'Test client',principal);
  const call=async(method:string,params:object={})=>{
    const r=await handler.fetch(new Request('https://brain.example.com/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})),body=await r.text();
    return JSON.parse(body.startsWith('{')?body:body.split('\n').find(l=>l.startsWith('data:'))!.slice(5)).result;
  };
  const tool=async(name:string,args:object={})=>JSON.parse((await call('tools/call',{name,arguments:args})).content[0].text);
  return {store,call,tool};
}

test('the rules follow the live settings',()=>{
  const auto=currentRules(base);
  assert.match(auto,/portability private: .*filingIntent "auto"/);assert.match(auto,/Any other new note: .*filingIntent "manual"/);assert.match(auto,/02:00 Example\/Zone/);assert.match(auto,/update_memory/);assert.match(auto,/accepted for: personal\./);
  const manual=currentRules({...base,filing:{legacyInbox:false,schedule:'02:00 Example/Zone'}});
  assert.match(manual,/omit filingIntent/);assert.doesNotMatch(manual,/02:00/);
  assert.doesNotMatch(currentRules({...base,accept:new Set(['new'])}),/update_memory/);
  assert.doesNotMatch(currentRules({...base,allowPrivateSynthesis:false}),/Private notes/);
  const direct=currentRules({...base,writeMode:'direct',allowPrivateSynthesis:false});
  assert.match(direct,/correct existing folder/);assert.doesNotMatch(direct,/update_memory|filingIntent/);
});

test('agents meet the live rules before an older note that disagrees',async t=>{
  const {store,call,tool}=await open(t);store.filing={mode:'apply',legacyInbox:true,schedule:'02:00 Example/Zone',providerConfigured:true};
  const policy=await store.policy();
  assert.ok(policy.startsWith(rulesHeading));assert.ok(policy.indexOf('outrank the notes below')<policy.indexOf(oldRule));
  assert.ok(policy.includes(oldRule),'The owner text itself stays unchanged');
  const {instructions}=await call('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'t',version:'1'}});
  assert.ok(instructions.startsWith(rulesHeading));
  assert.equal((await tool('brain_status')).rules,store.rules());
  assert.match((await tool('inspect',{path:'BRAIN.md'})).rulesNotice,/brain_status\.rules/);
  assert.match((await tool('inspect',{path:'_System/Agents/Setup.md'})).rulesNotice,/outranks this note/);
  assert.equal((await tool('inspect',{path:'01 Projects/Demo/Plan.md'})).rulesNotice,undefined);
});

test('the server does what its rules say',async t=>{
  const {store,tool}=await open(t),sources=[{title:'Example',uri:'urn:example:1',observedAt:'2026-01-01T00:00:00Z'}];
  const markdown='---\nscope: personal\nsensitivity: normal\nportability: private\ncontains_client_data: false\nstatus: inbox\nconfidence: verified\n---\n# Venue\n\nThe venue is booked.';
  assert.match(store.rules()!,/No tool writes a new note straight into Projects/);
  const refused=await tool('remember',{path:'01 Projects/Demo/Venue.md',markdown:markdown.replace('portability: private','portability: portable'),sources,expectedRevision:null,idempotencyKey:'direct-save-1'});
  assert.match(refused.error,/Stage permanent changes in 00 Inbox/);
  assert.equal((await tool('remember',{path:'00 Inbox/Venue.md',markdown,sources,expectedRevision:null,idempotencyKey:'inbox-save-1'})).status,'applied');
  const plan=await tool('inspect',{path:'01 Projects/Demo/Plan.md'});
  assert.equal((await tool('update_memory',{path:plan.path,expectedRevision:plan.revision,edits:[{find:'in May',replace:'in June'}],reason:'The date moved',sources,idempotencyKey:'correct-plan-1'})).status,'applied');
});

test('restricted clients keep their own contract',async t=>{
  const {store}=await open(t,{intakePolicy:{version:'v1',grants:[]}});
  assert.equal(store.rules(),undefined);assert.doesNotMatch(await store.policy(),/live settings/);
});

test('only instruction notes carry the notice',()=>{
  for(const path of ['BRAIN.md','CLAUDE.md','Home.md','_System/Agents/Setup.md'])assert.ok(isRuleNote(path),path);
  for(const path of ['01 Projects/Demo/README.md','02 Areas/Home.md','00 Inbox/Note.md'])assert.equal(isRuleNote(path),false,path);
});
