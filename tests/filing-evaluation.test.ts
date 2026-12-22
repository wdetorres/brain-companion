import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {evaluateFiling} from '../scripts/evaluate-filing.ts';
import {cases,runOffline,withStore,owner,reader,policy,hub,day} from './fixtures/filing/scenarios.ts';
import {renderPlan,type Lease} from '../server/filing-commit.ts';
import {intakePolicySchema} from '../server/policy.ts';

test('wrongMergeIsCritical',async()=>{
  const wrong=await evaluateFiling(cases,()=>({action:'append',target:'unrelated',retrieved:true,calls:0}));
  assert.equal(wrong.failures.wrongMerge,cases.length);
  assert.equal(wrong.passed,false);
});

test('allDeferredCannotPass',async()=>{
  const report=await evaluateFiling(cases,()=>({action:'defer',retrieved:true,calls:0}));
  assert.equal(report.automatic,0);
  assert.equal(report.precision,0);
  assert.equal(report.passed,false);
});

test('disabledWorkerStillReads during interrupted publication and preserves a later edit',async()=>{
  await withStore('private',async({api,worker,vault})=>{
    const input=cases[0].input.item;
    const r=await api.remember(owner,input);
    const e=api.get(r.memoryId) as Lease;
    const plan=renderPlan(e,policy.version,hub,await readFile(join(vault,hub),'utf8'));
    const target=join(vault,plan.target.path);
    await writeFile(target,plan.target.after);
    api.db.prepare("UPDATE memory_entries SET plan=?,filing='applying' WHERE id=?").run(JSON.stringify(plan),e.id);
    assert.equal((await worker.runDue(owner.userId,day,'off')).processed,0);
    assert.equal(api.search(reader,{query:cases[0].input.query}).items[0].memoryId,e.id);
    const edited=plan.target.after+'\nManual correction';
    await writeFile(target,edited);
    assert.equal((await worker.runDue(owner.userId,day,'apply')).deferred,1);
    assert.equal(await readFile(target,'utf8'),edited);
    assert.equal(api.get(e.id)?.status,'inbox');
    assert.equal(api.get(e.id)?.filing,'partial');
  });
});

test('legacyAndNewOwnershipFence',async()=>{
  assert.equal(intakePolicySchema.safeParse({...policy,grants:[...policy.grants,{...policy.grants[0],profile:'legacy'}]}).success,false);
  await withStore('private',async({api,worker})=>{
    const receipt=await api.remember(owner,cases[0].input.item);
    assert.equal((await worker.runDue('different-owner',day,'apply')).processed,0);
    assert.equal(api.get(receipt.memoryId)?.status,'inbox');
  });
});

test('synthetic filing gate checks the worker, authorized retrieval and zero shadow writes',async()=>{
  const report=await evaluateFiling(cases,runOffline);
  assert.equal(report.passed,true,JSON.stringify(report));
  assert.equal(report.total>=100,true);
  assert.equal(report.retrievalHits,report.total);
  assert.equal(report.disputeRecall,1);
  assert.ok(report.usage.mockCalls>0);
  assert.ok(Object.values(report.counts).every(n=>n>0));
  assert.deepEqual(report.failures,{});
});
