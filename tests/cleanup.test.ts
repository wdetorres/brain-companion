import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {plannedDay} from '../server/cleanup.ts';
import {createMemoryMcp} from '../server/mcp.ts';
import {BrainStore} from '../server/store.ts';

const today=new Date('2031-06-30T04:00:00Z');
const note=(meta:string,title:string,body='Short text.')=>`---\n${meta}\n---\n# ${title}\n\n${body}\n`;
const words=(seed:string,n:number)=>Array.from({length:n},(_,i)=>seed+i).join(' ');
async function brain(t:test.TestContext,files:Record<string,string>,options:Record<string,unknown>={}) {
  const dir=await mkdtemp(join(tmpdir(),'brain-cleanup-')),vault=join(dir,'vault');
  for(const [path,text] of Object.entries(files)){await mkdir(dirname(join(vault,path)),{recursive:true});await writeFile(join(vault,path),text);}
  const store=new BrainStore({vault,data:join(dir,'state'),judge:async()=>{throw Error('no model may be called');},...options} as ConstructorParameters<typeof BrainStore>[0]);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  return {store,vault};
}
const list=async(store:BrainStore,at=today)=>(await store.cleanupList({limit:50},at)).items.map(i=>[i.kind,i.path]);

test('a title date counts only when it was still ahead',()=>{
  const ahead=(title:string,known='2031-05-01')=>plannedDay(title,known);
  assert.equal(ahead('Kite trial ends May 20, 2031'),'2031-05-20');
  assert.equal(ahead('Harbor stay, 3–8 May'),'2031-05-08');
  assert.equal(ahead('Harbor stay May 3–8'),'2031-05-08');
  assert.equal(ahead('Permit due 2031-05-09'),'2031-05-09');
  assert.equal(ahead('Lantern trip in June 2031'),'2031-06-30');
  assert.equal(ahead('Bus on January 3','2031-12-20'),'2032-01-03');
  for(const title of ['Trip December 28, 2031 to January 5, 2032','Trip December 28 to January 5, 2032','Trip December 28, 2031 to January 5','Trip 28 December 2031 to 5 January 2032'])
    assert.equal(ahead(title,'2031-12-01'),'2032-01-05',title);
  assert.equal(ahead('Hours May 14–18 due (May 24, 2031)'),'2031-05-24');
  for(const title of ['Kite meeting May 1, 2031','Kite notes, April 2031','Kite plan, May 2031','Weekly goals, week of May 5','Standup log May 9','Notes as of May 9','Broken February 31, 2031','No date here'])
    assert.equal(ahead(title),undefined,title);
});

test('a finished project is one entry and hides its own notes',async t=>{
  const {store}=await brain(t,{
    '01 Projects/Kite/Kite.md':note('type: project\nproject: true\nstatus: completed\ncompleted: 2031-06-20\nupdated: 2031-06-20','Kite'),
    '01 Projects/Kite/2031-05-01-trial.md':note('created: 2031-05-01','Trial ends May 9, 2031'),
    '01 Projects/Moss/Moss.md':note('type: hub\nproject: true\nstatus: completed\nupdated: 2031-06-20','Moss'),
    '01 Projects/Lamp/Lamp overview.md':note('type: project\nstatus: active\nupdated: 2031-06-20','Lamp'),
    '01 Projects/Lamp/2031-06-20-step.md':note('status: completed\ncreated: 2031-06-20','One step done'),
    '04 Archives/Old/Old.md':note('type: project\nstatus: completed\nupdated: 2030-01-01','Old')
  });
  const {items,counts}=await store.cleanupList({},today);
  assert.deepEqual(items.map(i=>[i.kind,i.path,i.notes]),[['finished','01 Projects/Kite',2],['finished','01 Projects/Moss',1]]);
  assert.match(items[0].why,/completed on 2031-06-20/);assert.equal(counts.finished,2);
});

test('only the outermost quiet project folder is listed, from day thirty',async t=>{
  const {store}=await brain(t,{
    '01 Projects/Pond/Pond.md':note('status: paused\nupdated: 2031-05-31','Pond plan'),
    '01 Projects/Pond/Deep/2031-05-02-a.md':note('created: 2031-05-02','Depth'),
    '01 Projects/Mill/Mill.md':note('updated: 2031-03-01','Mill'),
    '01 Projects/Mill/Wheel/2031-06-25-b.md':note('created: 2031-06-25','Wheel'),
    '01 Projects/Dune/Dune.md':note('type: hub\nupdated: 2031-06-28','Dune'),
    '01 Projects/Dune/2031-01-02-c.md':note('created: 2031-01-02','Sand'),
    '02 Areas/Slow/Slow.md':note('updated: 2030-01-01','Slow')
  });
  assert.deepEqual(await list(store),[['quiet','01 Projects/Pond']]);
  // A day earlier the project still counts as active, but its older part does not.
  assert.deepEqual(await list(store,new Date('2031-06-29T04:00:00Z')),[['quiet','01 Projects/Pond/Deep']]);
});

test('passed dates are asked about unless a later note says how it went',async t=>{
  const {store}=await brain(t,{
    '02 Areas/Home/2031-05-01-door.md':note('created: 2031-05-01','Door repair on May 12, 2031'),
    '02 Areas/Home/2031-05-01-roof.md':note('created: 2031-05-01','Roof repair on May 12, 2031'),
    '02 Areas/Home/2031-05-13-roof-done.md':note('created: 2031-05-13','Roof fixed','Updates [[2031-05-01-roof]]. All good.'),
    '02 Areas/Home/2031-05-01-shed.md':note('created: 2031-05-01','Shed repair on May 12, 2031'),
    '04 Archives/Home/2031-05-13-shed-done.md':note('created: 2031-05-13','Shed fixed','Updates [[2031-05-01-shed]].'),
    '02 Areas/Home/2031-05-01-ferry.md':note('created: 2031-05-01\nreturn_date: 2031-05-20','Ferry tickets'),
    '02 Areas/Home/2031-05-01-fence.md':note('created: 2031-05-01\nupdated: 2031-05-15','Fence visit May 12, 2031'),
    '02 Areas/Home/2031-05-12-early.md':note('created: 2031-05-11T23:00:00Z','Gate fixed May 12, 2031'),
    '02 Areas/Home/2031-05-12-far.md':note('created: 2031-05-12T01:00:00+14:00','Lamp repair on May 12, 2031'),
    '02 Areas/Home/2031-06-29-today.md':note('created: 2031-06-29','Tap repair on June 30, 2031')
  });
  assert.deepEqual(await list(store),[['passed','02 Areas/Home/2031-05-01-ferry.md'],['passed','02 Areas/Home/2031-05-01-door.md'],['passed','02 Areas/Home/2031-05-12-far.md']]);
});

test('repeats name the note to keep, and shared boilerplate is not a repeat',async t=>{
  const same=words('oak',60),boiler=words('form',12);
  const {store}=await brain(t,{
    '02 Areas/Yard/2031-06-01-oak.md':note('created: 2031-06-01','Oak facts',same),
    '02 Areas/Yard/2031-06-20-oak-again.md':note('created: 2031-06-20','More on the oak',same+' '+words('new',8)),
    '00 Inbox/2031-06-25-fern.md':note('created: 2031-06-25','Fern care',words('fern',60)),
    '02 Areas/Yard/2031-06-10-fern.md':note('created: 2031-06-10','Fern care filed',words('fern',60)),
    '02 Areas/Yard/2031-06-11-elm.md':note('created: 2031-06-11','Elm',boiler+' '+words('elm',40)),
    '02 Areas/Yard/2031-06-12-ash.md':note('created: 2031-06-12','Ash',boiler+' '+words('ash',40)),
    '02 Areas/Yard/2031-06-02-hedge.md':note('created: 2031-06-02\nsuperseded_by: "[[2031-06-13-hedge-new]]"','Hedge height'),
    '02 Areas/Yard/2031-06-13-hedge-new.md':note('created: 2031-06-13','Hedge height now','Trim lower.')
  });
  const items=(await store.cleanupList({kind:'duplicate'},today)).items;
  assert.deepEqual(new Map(items.map(i=>[i.path,i.related])),new Map([
    ['00 Inbox/2031-06-25-fern.md','02 Areas/Yard/2031-06-10-fern.md'],
    ['02 Areas/Yard/2031-06-01-oak.md','02 Areas/Yard/2031-06-20-oak-again.md'],
    ['02 Areas/Yard/2031-06-02-hedge.md','02 Areas/Yard/2031-06-13-hedge-new.md']]));
  assert.equal((await store.cleanupList({limit:1},today)).more,2);
});

test('old Inbox notes show their question or the note that follows them',async t=>{
  const {store}=await brain(t,{
    '00 Inbox/2031-05-01-sim.md':note('created: 2031-05-01\nreview_reason: "Which card is it?"','Card warning'),
    '00 Inbox/2031-05-02-inn.md':note('created: 2031-05-02','Inn question'),
    '02 Areas/Trips/2031-06-01-inn.md':note('created: 2031-06-01','Inn answered','Updates [[2031-05-02-inn]].'),
    '00 Inbox/bad-date.md':note('created: 2031-13-01','Bad date'),
    '00 Inbox/2031-06-20-new.md':note('created: 2031-06-20','New one')
  });
  const items=(await store.cleanupList({},today)).items;
  assert.deepEqual(items.map(i=>[i.kind,i.path,i.related]),[['waiting','00 Inbox/2031-05-01-sim.md',undefined],['waiting','00 Inbox/2031-05-02-inn.md','02 Areas/Trips/2031-06-01-inn.md']]);
  assert.match(items[0].why,/Which card is it\?/);
});

test('a kept entry stays away until its subject changes, and no note is touched',async t=>{
  const path='01 Projects/Pond/Pond.md';
  const {store,vault}=await brain(t,{[path]:note('updated: 2031-05-01','Pond')});
  const before=await readFile(join(vault,path),'utf8'),[item]=(await store.cleanupList({},today)).items;
  assert.deepEqual(await store.cleanupKeep({id:item.id},'Test',today),{status:'kept',path:'01 Projects/Pond'});
  const after=await store.cleanupList({},today);assert.equal(after.total,0);assert.equal(after.kept,1);
  await store.cleanupKeep({id:item.id,keep:false},'Test',today);assert.equal((await store.cleanupList({},today)).total,1);
  await store.cleanupKeep({id:item.id},'Test',today);
  assert.equal(await readFile(join(vault,path),'utf8'),before);
  assert.deepEqual((await readdir(vault,{recursive:true})).filter(f=>f.endsWith('.md')),[path]);
  await writeFile(join(vault,path),note('updated: 2031-05-20','Pond','A longer text now.'));
  assert.equal((await store.cleanupList({},today)).total,1);
  await assert.rejects(store.cleanupKeep({id:'0'.repeat(16)},'Test',today),/not on the list/);
});

test('a kept repeat comes back when either note changes, but not when a link is rewritten',async t=>{
  const same=words('oak',60),first='02 Areas/Yard/2031-06-01-oak.md',second='02 Areas/Yard/2031-06-20-oak.md';
  const {store,vault}=await brain(t,{[first]:note('created: 2031-06-01','Oak facts',same),[second]:note('created: 2031-06-20','More on the oak',same+' [[a]]')});
  await store.cleanupKeep({id:(await store.cleanupList({},today)).items[0].id},'Test',today);
  await writeFile(join(vault,second),note('created: 2031-06-20','More on the oak',same+' [[02 Areas/a]]'));
  assert.equal((await store.cleanupList({},today)).total,0);
  await writeFile(join(vault,second),note('created: 2031-06-20','More on the oak',same+' '+words('new',9)));
  assert.equal((await store.cleanupList({},today)).total,1);
});

test('the tools answer over MCP and are absent under a strict intake policy',async t=>{
  const call=async(store:BrainStore,method:string,params:unknown={})=>{
    const response=await createMemoryMcp(store,'Test').fetch(new Request('https://brain.example.com/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}));
    const text=await response.text();return JSON.parse(text.startsWith('{')?text:text.split('\n').find(l=>l.startsWith('data:'))!.slice(5)).result;
  };
  const {store}=await brain(t,{'01 Projects/Pond/Pond.md':note('updated: 2020-05-01','Pond')});
  const tools=(await call(store,'tools/list')).tools.filter((x:{name:string})=>x.name.startsWith('cleanup_'));
  assert.equal(tools.length,2);for(const tool of tools)assert.ok(tool.description.length<=1024);
  const found=JSON.parse((await call(store,'tools/call',{name:'cleanup_list',arguments:{}})).content[0].text);
  assert.equal(found.items[0].path,'01 Projects/Pond');
  const strict=await brain(t,{'01 Projects/Pond/Pond.md':note('updated: 2020-05-01','Pond')});
  Object.defineProperty(strict.store,'intakePolicy',{value:{}});
  await assert.rejects(strict.store.cleanupList({},today));
});
