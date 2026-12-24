import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {BrainStore} from '../server/store.ts';
import {createMemoryMcp} from '../server/mcp.ts';
import {startSearchCheck} from '../server/memory-runtime.ts';
import {maxLessons,maxPerNote} from '../server/search-lessons.ts';

// Every note and question here is invented. Real ones never belong in this repository.
const label='---\nscope: personal\nportability: private\nsensitivity: private\ncontains_client_data: false\ncreated: 2026-03-01\n---\n';
const notes:Record<string,string>={
  '02 Areas/Personal/dentist-visit.md':label+'# Dentist visit\nThe crown costs 300 and the next appointment is in May.',
  '02 Areas/Personal/tooth-fairy-story.md':label+'# Tooth fairy story\nA story about a tooth for the school play. How much fun it was.',
  '02 Areas/Personal/garden-fence.md':label+'# Garden fence\nThe fence was painted green.',
  '02 Areas/Personal/Personal.md':label.replace('created','type: hub\ncreated')+'# Personal\nDentist, garden, story.'
};
const question='how much was the tooth repair',answer='02 Areas/Personal/dentist-visit.md';
async function fixture(t:any,files=notes){
  const root=await mkdtemp(join(tmpdir(),'brain-lessons-')),vault=join(root,'vault'),data=join(root,'data');
  for(const [path,text] of Object.entries(files)){await mkdir(dirname(join(vault,path)),{recursive:true});await writeFile(join(vault,path),text);}
  const open=()=>new BrainStore({vault,data,writeMode:'inbox-first',allowPrivateSynthesis:true,judge:async()=>{throw Error('unused');}});
  const f={vault,store:open(),reopen(){f.store.close();f.store=open();}};
  t.after(async()=>{f.store.close();await rm(root,{recursive:true,force:true});});
  return f;
}
const paths=(hits:{path:string}[])=>hits.map(h=>h.path.split('/').pop());
const position=async(store:BrainStore,q:string,path=answer)=>(await store.search(q)).findIndex(h=>h.path===path);

test('a taught question finds its note, similar wording follows, and other questions do not move',async t=>{
  const f=await fixture(t);
  assert.equal(await position(f.store,question),-1);
  const other=paths(await f.store.search('what color is the garden fence'));
  assert.deepEqual(await f.store.learnSearch({question,path:answer},'tester'),{status:'learned',before:null,now:1});
  assert.equal(await position(f.store,'price of my tooth repair'),0);
  assert.deepEqual(paths(await f.store.search('what color is the garden fence')),other);
  const [hit]=await f.store.search(question);
  // The lesson lifts the note but never claims that the note says those words.
  assert.deepEqual(hit.missing,['much','tooth','repair'].filter(w=>hit.missing.includes(w)));
  assert.ok(hit.missing.includes('repair'));assert.ok(!('learned' in hit));assert.ok(!JSON.stringify(hit).includes(question));
});
test('a lesson survives a restart, an edit and a move, and waits while its note is gone',async t=>{
  const f=await fixture(t);await f.store.learnSearch({question,path:answer},'tester');
  f.reopen();assert.equal(await position(f.store,question),0);
  await writeFile(join(f.vault,answer),notes[answer]+'\nPaid in cash.');assert.equal(await position(f.store,question),0);
  const moved='01 Projects/Teeth/dentist-visit.md';await mkdir(join(f.vault,'01 Projects/Teeth'),{recursive:true});
  await rename(join(f.vault,answer),join(f.vault,moved));assert.equal(await position(f.store,question,moved),0);
  await rename(join(f.vault,moved),join(f.vault,'../held.md'));assert.equal(await position(f.store,question,moved),-1);
  await rename(join(f.vault,'../held.md'),join(f.vault,answer));assert.equal(await position(f.store,question),0);
});
test('teaching again moves a question, and forget removes it',async t=>{
  const f=await fixture(t);await f.store.learnSearch({question,path:'02 Areas/Personal/garden-fence.md'},'tester');
  assert.equal(await position(f.store,question,'02 Areas/Personal/garden-fence.md'),0);
  await f.store.learnSearch({question:question.toUpperCase(),path:answer},'tester');
  assert.equal(await position(f.store,question),0);assert.equal(await position(f.store,question,'02 Areas/Personal/garden-fence.md'),-1);
  assert.deepEqual(await f.store.learnSearch({question,forget:true},'tester'),{status:'forgotten'});
  assert.equal(await position(f.store,question),-1);
  assert.deepEqual(await f.store.learnSearch({question,forget:true},'tester'),{status:'unknown'});
});
test('lessons refuse secrets, missing notes and navigation pages, and stay bounded',async t=>{
  const {store}=await fixture(t);
  await assert.rejects(store.learnSearch({question:'why is password: hunter2secret refused',path:answer},'tester'));
  await assert.rejects(store.learnSearch({question,path:'nope.md'},'tester'),/not found/);
  await assert.rejects(store.learnSearch({question,path:'02 Areas/Personal/Personal.md'},'tester'),/navigation/);
  await assert.rejects(store.learnSearch({question} as any,'tester'));await assert.rejects(store.learnSearch({question,path:answer,forget:true},'tester'));
  for(let i=0;i<maxPerNote+2;i++)await store.learnSearch({question:`question number ${i} about teeth`,path:answer},'tester');
  assert.equal(store.index.lessons.all().length,maxPerNote);assert.ok(!store.index.lessons.all().some(l=>l.question.includes('number 0 ')));
  for(let i=0;i<maxLessons+5;i++)store.index.lessons.teach('bulk '+i,`note-${i}.md`,'tester');
  assert.equal(store.index.lessons.all().length,maxLessons);
});
test('a note that says it was superseded points at the newer one, and teaching it warns',async t=>{
  const f=await fixture(t,{...notes,'02 Areas/Personal/dentist-price.md':label.replace('03-01','04-01')+'# New price\nThe crown now costs 350.',
    [answer]:notes[answer]+'\n\n## Update\nSuperseded by [[dentist-price]] (checked in April):'});
  const hit=(await f.store.search('dentist crown')).find(h=>h.path===answer)!;
  assert.deepEqual(hit.newer,[{path:'02 Areas/Personal/dentist-price.md',title:'New price',asOf:'2026-04-01',replaces:false}]);
  assert.match(String((await f.store.learnSearch({question,path:answer},'tester') as any).warning),/dentist-price/);
});
test('the nightly check scores with and without lessons, once a day, and lists what still misses',async t=>{
  const {store}=await fixture(t);await store.learnSearch({question,path:answer},'tester');
  await store.learnSearch({question:'what color is the garden fence',path:'02 Areas/Personal/garden-fence.md'},'tester');
  const check=(await store.checkSearch('2026-05-01'))!;
  assert.deepEqual({...check,at:''},{at:'',questions:2,first:2,topFive:2,withoutLessons:{first:1,topFive:1}});
  assert.equal(await store.checkSearch('2026-05-01'),undefined);
  store.index.lessons.record(store.index.lessons.all()[0].id,null,null,check.at);
  const status=await store.asPrincipal({userId:'u',clientId:'c'} as any,()=>store.status()) as any;
  assert.deepEqual(status.searchCheck.missed,[{question,path:answer,rank:null}]);assert.equal(status.searchCheck.day,undefined);
  assert.ok(await store.checkSearch('2026-05-02'));
});
test('other wordings can lead but never bury the best match for the question as asked',async t=>{
  const files:Record<string,string>={'asked.md':label+'# Violin tuning\nViolin tuning.'};
  for(let i=0;i<6;i++)files[`other-${i}.md`]=label+`# Cello ${i}\nCello strings, cello bow, cello case, cello stand.`;
  const {store}=await fixture(t,files);
  assert.ok(paths(await store.search('violin tuning',7,undefined,['cello strings','cello bow','cello case','cello stand'])).indexOf('asked.md')<=2);
});
test('the server asks for other wordings when words are missing, and recall takes them',async t=>{
  const {store}=await fixture(t),handler=createMemoryMcp(store,'tester');
  const call=async(name:string,args:object)=>{const response=await handler.fetch(new Request('http://brain.test/mcp',{method:'POST',
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}));
    return JSON.parse((await response.text()).match(/\{"jsonrpc.*\}|\{.*"jsonrpc".*\}/s)![0]).result.content.map((c:any)=>c.text) as string[];};
  const weak=await call('search',{query:'dentist invoice'});assert.equal(weak.length,2);assert.match(weak[1],/invoice.*alternatives/);assert.ok(Array.isArray(JSON.parse(weak[0])));
  assert.equal((await call('search',{query:'dentist invoice',alternatives:['crown cost']})).length,1);
  assert.equal((await call('search',{query:'dentist crown'})).length,1);
  const plain=JSON.parse((await call('recall',{query:'molar bill'}))[0]);assert.match(plain.warning,/nothing matched/);assert.equal(plain.local.length,0);
  const helped=JSON.parse((await call('recall',{query:'molar bill',alternatives:['dentist crown']}))[0]);
  assert.equal(helped.status,'local');assert.equal(helped.local[0].path,answer);assert.doesNotMatch(helped.warning,/alternatives/);
  assert.equal(JSON.parse((await call('learn_search',{question:'molar bill',path:answer}))[0]).now,1);
});
test('other wordings never cause a question about a private note to be sent out',async t=>{
  const f=await fixture(t,{...notes,'03 Resources/Glossary.md':'# Molar\nMolar, molar, molar glossary.'});f.store.close();
  let sent=0;f.store=new BrainStore({vault:f.vault,data:join(f.vault,'../data'),writeMode:'inbox-first',allowPrivateSynthesis:true,judge:async()=>{throw Error('unused');},recallJudge:async()=>{sent++;throw Error('stop');}});
  assert.equal((await f.store.recall('dentist crown',undefined,['molar','molar glossary','molar'])).status,'local');
  assert.equal((await f.store.recall('molar',undefined,['dentist crown','crown costs','dentist visit'])).status,'local');assert.equal(sent,0);
  assert.equal((await f.store.recall('molar glossary')).status,'unavailable');assert.equal(sent,1);
});
test('a server without automatic filing still checks its lessons by itself',async t=>{
  const {store}=await fixture(t);await store.learnSearch({question,path:answer},'tester');
  const stop=startSearchCheck(store);let status:any;
  for(let i=0;i<100&&!status?.searchCheck;i++){await new Promise(r=>setTimeout(r,20));status=await store.asPrincipal({userId:'u',clientId:'c'} as any,()=>store.status());}
  await stop();
  assert.deepEqual({...status.searchCheck,at:''},{at:'',questions:1,first:1,topFive:1,withoutLessons:{first:0,topFive:0},missed:[]});
});
test('lessons leave the note index, and so search without them, exactly as it was',async t=>{
  const files:Record<string,string>={};for(let i=0;i<12;i++)files[`n${i}.md`]=label+`# Note ${i}\n${'harbor '.repeat(1+i%4)}${'plan '.repeat(1+i%3)}${'filler '.repeat(i*3)}`;
  const {store}=await fixture(t,files);
  const plain=()=>store.index.rank(['harbor plan filler'],{plain:true}).map(r=>r.note.path);
  await store.search('harbor');const before=plain(),rows=JSON.stringify(store.db.prepare('SELECT * FROM note_fts').all());
  for(let i=0;i<8;i++)await store.learnSearch({question:`unrelated long question ${i} about many other harbor things`,path:`n${i}.md`},'tester');
  assert.deepEqual(plain(),before);assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM note_fts').all()),rows);
});
test('letter case and accents written differently are the same question',async t=>{
  const {store}=await fixture(t),other='02 Areas/Personal/garden-fence.md';
  await store.learnSearch({question:'Äpfel Preis',path:other},'tester');await store.learnSearch({question:'a\u0308pfel  preis',path:answer},'tester');
  assert.equal(store.index.lessons.all().length,1);assert.equal(await position(store,'äpfel preis'),0);
  assert.deepEqual(await store.learnSearch({question:'ÄPFEL PREIS',forget:true},'tester'),{status:'forgotten'});
  assert.equal(store.index.lessons.all().length,0);
});
test('a lesson that shares only a common word does not lift its note for other subjects',async t=>{
  const files:Record<string,string>={'fence.md':label+'# Garden fence\nPainted green.'};
  for(let i=0;i<9;i++)files[`harbor-${i}.md`]=label+`# Harbor plan ${i}\nHarbor plan.`;
  const {store}=await fixture(t,files);await store.learnSearch({question:'what is the garden plan',path:'fence.md'},'tester');
  assert.match((await store.search('harbor plan'))[0].path,/^harbor/);assert.equal((await store.search('garden plan'))[0].path,'fence.md');
});
test('recall does not ask for other wordings when a reviewed note matched every word',async t=>{
  const f=await fixture(t,{'03 Resources/Glossary.md':'# Molar glossary\nMolar words.'});f.store.close();
  const probabilities={relevant:1,evidence:1} as any;
  f.store=new BrainStore({vault:f.vault,data:join(f.vault,'../data'),writeMode:'inbox-first',judge:async()=>{throw Error('unused');},recallJudge:async()=>({route:'evidence',probabilities}) as any});
  const good=await f.store.recall('molar glossary');assert.equal(good.evidence.length,1);assert.equal(good.warning,undefined);
  assert.match((await f.store.recall('molar invoice')).warning!,/invoice/);
});
