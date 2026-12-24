import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {BrainStore} from '../server/store.ts';
import {createMemoryMcp} from '../server/mcp.ts';
import {passageFrom,queryWords} from '../server/retrieval.ts';
import type {RecallJudge} from '../src/shared.ts';

// Every note here is invented. Real questions and notes never belong in this repository.
const label=(extra='',sensitivity='private')=>`---\nscope: personal\nportability: private\nsensitivity: ${sensitivity}\ncontains_client_data: false\n${extra}---\n`;
const filler=(topic:string,n=30)=>Array.from({length:n},(_,i)=>`- ${topic} item ${i}: we did what we need to do and it is now with the team.`).join('\n');
const vaultNotes:Record<string,string>={
  '02 Areas/Personal/2026-03-01-bicycle-repair-quote.md':label('created: 2026-03-01\n')+'# Bicycle repair quote\nThe workshop asked 40 for new brakes.',
  '02 Areas/Personal/2026-03-05-bicycle-repair-price-change.md':label('created: 2026-03-05\n')+'# New price for the brakes\nUpdates [[2026-03-01-bicycle-repair-quote]].\n\nThe workshop now asks 55.',
  '02 Areas/Personal/Personal.md':label('type: hub\n','normal')+'# Personal\nBicycle repair quote, bicycle brakes, bicycle workshop, piano lessons, passport.\n- [[2026-03-01-bicycle-repair-quote]]',
  '02 Areas/Personal/piano-lessons.md':label('created: 2026-04-01\n')+'# Piano lessons\nLessons with the teacher are on Tuesday evenings.',
  '02 Areas/Work/weekly-notes.md':label('created: 2026-04-02\n')+'# Weekly notes\n'+filler('what do I need when the plan is due')+'\n\n## Parking\nThe parking permit is renewed at the town office on the ninth.\n\n## More\n'+filler('budget'),
  '04 Archives/Brain/triage.md':label('created: 2026-02-01\n')+'# Triage\nPiano lessons, piano teacher, piano Tuesday. Bicycle.',
  'log.md':'# Log\n- piano lessons note saved\n- piano lessons note checked\n- bicycle quote saved',
  '02 Areas/Personal/old-gym.md':label('created: 2026-01-01\nstatus: superseded\nsuperseded_by: "[[new-gym]]"\n')+'# Climbing gym\nClimbing gym membership climbing gym: Northside.',
  '02 Areas/Personal/new-gym.md':label('created: 2026-02-01\naliases: [bouldering hall]\n')+'# Where I climb\nThe climbing gym is now Riverside.'
};
async function fixture(t:any,notes=vaultNotes,recallJudge?:RecallJudge){
  const root=await mkdtemp(join(tmpdir(),'brain-quality-')),vault=join(root,'vault');
  for(const [path,text] of Object.entries(notes)){await mkdir(dirname(join(vault,path)),{recursive:true});await writeFile(join(vault,path),text);}
  const store=new BrainStore({vault,data:join(root,'data'),writeMode:'inbox-first',allowPrivateSynthesis:true,judge:async()=>{throw Error('unused');},recallJudge});
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  return {store,vault};
}
const paths=(hits:{path:string}[])=>hits.map(h=>h.path.split('/').pop());

test('common words and possessives do not count as subject words',()=>{
  assert.deepEqual(queryWords("What's the plan for my mom's birthday?"),['plan','mom','birthday']);
  assert.deepEqual(queryWords('what is it'),['what','is','it']);
});
test('a question finds the note that answers it above long, navigation and log pages',async t=>{
  const {store}=await fixture(t);
  assert.equal(paths(await store.search('When do I need to be at my piano lesson?'))[0],'piano-lessons.md');
  assert.equal(paths(await store.search('what do I do about the parking permit'))[0],'weekly-notes.md');
});
test('a newer note that updates a match comes first, and the older one points at it',async t=>{
  const {store}=await fixture(t);
  const hits=await store.search('How much is the bicycle repair quote for brakes?');
  assert.deepEqual(paths(hits).slice(0,2),['2026-03-05-bicycle-repair-price-change.md','2026-03-01-bicycle-repair-quote.md']);
  assert.deepEqual(hits[1].newer,[{path:'02 Areas/Personal/2026-03-05-bicycle-repair-price-change.md',title:'New price for the brakes',asOf:'2026-03-05',replaces:false}]);
  assert.equal(hits[1].asOf,'2026-03-01');
});
test('a chain of updates puts the latest first, and a loop still ends',async t=>{
  const note=(day:number,link:string)=>`---\ncreated: 2026-05-0${day}\n---\n# Harbor plan ${'harbor '.repeat(4-day)}\n${link}\n`;
  const {store}=await fixture(t,{'A.md':note(1,''),'B.md':note(2,'Updates [[A]].'),'C.md':note(3,'Updates [[B]].')});
  assert.deepEqual(paths(await store.search('harbor plan')),['C.md','B.md','A.md']);
  const loop=await fixture(t,{'A.md':note(1,'Updates [[B]].'),'B.md':note(1,'Updates [[A]].')});
  assert.equal((await loop.store.search('harbor plan')).length,2);
});
test('a pointer to a newer note shows even when that note does not match',async t=>{
  const {store}=await fixture(t,{'A.md':'---\ncreated: 2026-05-01\n---\n# Harbor plan\nHarbor.','B.md':'---\ncreated: 2026-06-01\nsupersedes: "[[A]]"\n---\n# New idea\nSomething else.'});
  const hits=await store.search('harbor');
  assert.deepEqual(paths(hits),['A.md']);assert.equal(hits[0].newer[0].path,'B.md');assert.equal(hits[0].newer[0].replaces,true);
});
test('a replaced note ranks below its replacement and aliases are searchable',async t=>{
  const {store}=await fixture(t);
  const hits=await store.search('climbing gym membership');
  assert.deepEqual(paths(hits).slice(0,2),['new-gym.md','old-gym.md']);
  assert.equal(hits[1].newer[0].replaces,true);
  assert.equal(paths(await store.search('bouldering hall'))[0],'new-gym.md');
});
test('an older note cannot claim to update a newer one',async t=>{
  const {store}=await fixture(t,{
    'A.md':'---\ncreated: 2026-05-01\n---\n# Harbor plan\nUpdates [[B]]. Harbor harbor plan.',
    'B.md':'---\ncreated: 2026-06-01\n---\n# Harbor plan revised\nHarbor plan.'
  });
  assert.ok((await store.search('harbor plan')).every(h=>!h.newer.length));
});
test('excerpts show the matching part of a long note and say what is missing',async t=>{
  const {store}=await fixture(t);
  const [hit]=await store.search('parking permit fee');
  assert.match(hit.body,/## Parking\nThe parking permit is renewed at the town office/);
  assert.ok(hit.body.length<=1500);assert.equal(hit.truncated,true);
  assert.deepEqual(hit.missing,['fee']);assert.equal(hit.matched,.67);
  assert.ok(!/[\u0001\u0002]/.test(JSON.stringify(hit)));
});
test('alternative phrasings find a note that shares no words with the question',async t=>{
  const {store}=await fixture(t);
  assert.ok(!paths(await store.search('instrument tuition')).includes('piano-lessons.md'));
  assert.equal(paths(await store.search('instrument tuition',5,undefined,['music teacher','piano lessons']))[0],'piano-lessons.md');
});
test('passages stay within their size for awkward text',()=>{
  const word='\u0001match\u0002';
  for(const text of ['x'.repeat(9000)+word+'y'.repeat(9000),(word+' ').repeat(3000),'\n'.repeat(4000)+word,Array(900).fill('# '+word).join('\n')]){
    const out=passageFrom(text,1500);assert.ok(out.length<=1500);assert.ok(!/[\u0001\u0002]/.test(out));assert.match(out,/match/);
  }
  assert.equal(passageFrom('short '+word,1500),'short match');
});

const judged=(calls:string[]):RecallJudge=>async(_q,n)=>{calls.push(n.path);return {route:'evidence',probabilities:{relevant:.9,evidence:.9,conflict:.1,injection:.1},model:'test',usage:{},questionVersion:'test'};};
test('recall returns private matches and keeps a private question on the server',async t=>{
  const calls:string[]=[],{store}=await fixture(t,{...vaultNotes,'03 Resources/open.md':'# Open notes\nA lesson about gardening.'},judged(calls));
  const result=await store.recall('piano lessons');
  assert.equal(result.status,'local');assert.deepEqual(calls,[]);
  assert.equal(result.local?.[0].path,'02 Areas/Personal/piano-lessons.md');assert.deepEqual(result.notes,[]);
  assert.match(result.warning!,/not reviewed/);
});
test('recall reviews open notes and still lists private matches beside them',async t=>{
  const calls:string[]=[],{store}=await fixture(t,{'02 Areas/Personal/piano-lessons.md':vaultNotes['02 Areas/Personal/piano-lessons.md'],'03 Resources/open.md':'# Gardening lessons\nGardening lessons start in spring.'},judged(calls));
  const result=await store.recall('gardening lessons');
  assert.equal(result.status,'assessed');assert.deepEqual(calls,['03 Resources/open.md']);
  assert.ok(result.local?.some(n=>n.path.endsWith('piano-lessons.md')));
  assert.ok(!result.local?.some(n=>n.path==='03 Resources/open.md'));
});
test('the search tool accepts phrasings and returns excerpts without the raw file',async t=>{
  const {store}=await fixture(t),handler=createMemoryMcp(store,'Agent');
  const response=await handler.fetch(new Request('https://brain.test/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search',arguments:{query:'instrument tuition',alternatives:['piano lessons'],limit:3}}})}));
  const text=await response.text(),r=JSON.parse(text.startsWith('event:')||text.startsWith('data:')?text.split('\n').find(l=>l.startsWith('data:'))!.slice(5):text);
  const hits=JSON.parse(r.result.content[0].text);
  assert.equal(hits[0].path,'02 Areas/Personal/piano-lessons.md');assert.ok(!('markdown' in hits[0]));assert.equal(hits[0].confidence,undefined);
});

test('a match by file name alone still shows how the note opens',async t=>{
  const {store}=await fixture(t,{'02 Areas/Personal/lighthouse-visit.md':'# Summer day\n\n'+'We walked along the shore. '.repeat(40)+'\n\n'+'Then we ate lunch. '.repeat(50)});
  const [hit]=await store.search('lighthouse');
  assert.match(hit.body,/^# Summer day\n\nWe walked/);assert.equal(hit.body.length,1500);
});
test('an example inside a code block does not count as an update',async t=>{
  const {store}=await fixture(t,{'A.md':'# Harbor plan\nHarbor.','B.md':'# Harbor guide\n```md\nUpdates [[A]]\n```\nHarbor.'});
  assert.ok((await store.search('harbor')).every(h=>!h.newer.length));
});
