import test from 'node:test';
import assert from 'node:assert/strict';
import {checkpointPage, type CollectorLane, type Delivery, type SourceMarker} from '../server/collector.ts';

const lane: CollectorLane = {
  workflowVersion:'legacy', filingOwner:'engine', legacyInbox:true, assessmentRequired:false,
  clientId:'collector', policyRevision:'policy-2'
};
const source = {system:'fixture', ref:'urn:fixture:42', observedAt:'2026-01-01T00:00:00Z'};
const marker: SourceMarker = {clientId:'collector', token:'fixture-42', sourceRevision:'r1', source};
const note = {
  path:'00 Inbox/Synthetic.md', revision:'saved-revision',
  sources:[{uri:source.ref, observedAt:source.observedAt}]
};
const operation = {...note, id:'op', status:'applied', filingIntent:'auto', expectedRevision:null};
const item: Delivery = {
  workflowVersion:'legacy', filingOwner:'engine', marker, deliveryReceipt:operation,
  claimVerified:true, inspected:note, hit:note
};

function adapter() {
  const events:string[] = [];
  return {
    events,
    async saveIfCurrent(active:CollectorLane, delivery:Delivery) {
      events.push('save '+delivery.marker.token);
      return active.policyRevision === lane.policyRevision && delivery.marker.sourceRevision === marker.sourceRevision;
    },
    async acknowledgeIfCurrent(_active:CollectorLane, current:SourceMarker) {
      events.push('ack '+current.token);
      return true;
    }
  };
}

test('engine-owned legacy delivery needs a verified searchable Inbox receipt before acknowledgement', async () => {
  const sink = adapter();
  assert.equal(await checkpointPage(lane,[item],sink),1);
  assert.deepEqual(sink.events,['save fixture-42','ack fixture-42']);
});

test('manual, incomplete, unverified and relocated stages cannot advance automatic delivery', async () => {
  const sink = adapter();
  const unrelated = [{uri:'urn:fixture:other',observedAt:source.observedAt}];
  const moved = {...note,path:'Projects/Synthetic.md'};
  const bad: Delivery[] = [
    {...item,claimVerified:false},
    {...item,deliveryReceipt:{...operation,filingIntent:undefined}},
    {...item,deliveryReceipt:{...operation,filingResult:{status:'filed'}}},
    {...item,deliveryReceipt:{...operation,filingResult:{status:'link_pending'}}},
    {...item,deliveryReceipt:{...operation,filingIntent:'manual'}},
    {...item,deliveryReceipt:{...operation,status:'pending'}},
    {...item,deliveryReceipt:{...operation,expectedRevision:'previous'}},
    {...item,deliveryReceipt:{...operation,revision:'different'}},
    {...item,deliveryReceipt:{...operation,sources:unrelated}},
    {...item,inspected:{...note,sources:unrelated}},
    {...item,hit:{...note,sources:unrelated}},
    {...item,hit:{...note,revision:'stale'}},
    {...item,inspected:moved,hit:moved,deliveryReceipt:{...operation,path:moved.path}},
    {...item,inspected:moved},
    {...item,marker:{...marker,source:{...source,observedAt:'2026-01-02T00:00:00Z'}}},
  ];
  for(const entry of bad) assert.equal(await checkpointPage(lane,[entry,item],sink),0);
  assert.deepEqual(sink.events,[]);
});

test('automatic legacy delivery cannot cross owners or bypass assessment checks', async () => {
  const sink = adapter();
  const client:CollectorLane = {workflowVersion:'legacy',filingOwner:'client',assessmentRequired:false,
    clientId:lane.clientId,policyRevision:lane.policyRevision};
  const assessed:Delivery = {...item,deliveryReceipt:{...operation,assessment:{id:'a'}},
    assessment:{id:'a',progress:{resolution:{operationId:'op'}}}};
  assert.equal(await checkpointPage(client,[item],sink),0);
  const staleClient:Delivery = {workflowVersion:'legacy',marker,deliveryReceipt:operation,
    readbackVerified:true,navigationVerified:true};
  assert.equal(await checkpointPage(client,[staleClient],sink),0);
  assert.equal(await checkpointPage(lane,[staleClient],sink),0);
  assert.equal(await checkpointPage(lane,[{...item,marker:{...marker,clientId:'other'}}],sink),0);
  assert.equal(await checkpointPage({...lane,assessmentRequired:true},[item],sink),0);
  assert.equal(await checkpointPage(lane,[{...assessed,assessment:undefined}],sink),0);
  assert.equal(await checkpointPage(lane,[{...assessed,assessment:{id:'a',progress:{resolution:{operationId:'other'}}}}],sink),0);
  assert.deepEqual(sink.events,[]);
  assert.equal(await checkpointPage({...lane,assessmentRequired:true},[assessed],sink),1);
});

test('a changed source or policy blocks acknowledgement even after successful readback', async () => {
  const sink = adapter();
  assert.equal(await checkpointPage({...lane,policyRevision:'expired'},[item],sink),0);
  assert.equal(await checkpointPage(lane,[{...item,marker:{...marker,sourceRevision:'old'}}],sink),0);
  assert.deepEqual(sink.events,['save fixture-42','save fixture-42']);
});

test('a replaced queue marker cannot be substituted between save and acknowledgement', async () => {
  const current = structuredClone(marker);
  const saved = structuredClone(item);
  saved.marker = current;
  const acknowledged:string[] = [];
  const completed = await checkpointPage(lane,[saved],{
    async saveIfCurrent() {
      current.token = 'replacement';
      current.sourceRevision = 'r2';
      return true;
    },
    async acknowledgeIfCurrent(_lane, expected) {
      if (expected.token !== current.token || expected.sourceRevision !== current.sourceRevision) return false;
      acknowledged.push(expected.token);
      return true;
    }
  });
  assert.deepEqual(acknowledged,[]);
  assert.equal(completed,0);
});
