import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointPage, type Delivery, type CollectorLane, type SourceMarker } from '../server/collector.ts';

const lane: CollectorLane = {clientId:'alpha', policyRevision:'p1', workflowVersion:'v2', filingOwner:'engine'};
const source = {system:'events', ref:'urn:demo:1', observedAt:'2026-01-01T00:00:00Z'};
const marker: SourceMarker = {clientId:'alpha', token:'event-1', sourceRevision:'r1', source};
const receipt = {memoryId:'m_1', operationId:'op', revision:'rev', searchable:true, status:'inbox', path:'00 Inbox/m_1.md'};
const delivery: Delivery = {marker, workflowVersion:'v2', claimVerified:true, deliveryReceipt:receipt,
  inspected:{...receipt,source}, hit:{...receipt,source}};

function collector(current = marker) {
  const events: string[] = [];
  return {
    events,
    async saveIfCurrent(_lane:CollectorLane, item:Delivery) {
      events.push('save '+item.marker.token);
      return item.marker.sourceRevision === current.sourceRevision;
    },
    async acknowledgeIfCurrent(_lane:CollectorLane, item:SourceMarker) {
      events.push('ack '+item.token);
      return item.sourceRevision === current.sourceRevision;
    }
  };
}

test('sameMarkerNewerSource', async () => {
  const sink = collector({...marker,sourceRevision:'r2'});
  assert.equal(await checkpointPage(lane,[delivery],sink),0);
  assert.deepEqual(sink.events,['save event-1']);
  const racing = collector();
  racing.acknowledgeIfCurrent = async () => false;
  assert.equal(await checkpointPage(lane,[delivery],racing),0);
});

test('oneGapInPage', async () => {
  const sink = collector();
  const later = {...delivery,marker:{...marker,token:'later'}};
  assert.equal(await checkpointPage(lane,[delivery,null,later],sink),1);
  assert.deepEqual(sink.events,['save event-1','ack event-1']);
});

test('receivedButNoFile', async () => {
  const sink = collector();
  for (const item of [
    {...delivery,deliveryReceipt:{...receipt,status:'recorded',path:undefined}},
    {...delivery,claimVerified:false},
    {...delivery,inspected:{...delivery.inspected,revision:'changed'}},
    {...delivery,hit:{...delivery.hit,source:{...source,ref:'urn:demo:2'}}}
  ]) assert.equal(await checkpointPage(lane,[item],sink),0);
  assert.deepEqual(sink.events,[]);
});

test('secondCollectorSameEvent', async () => {
  const sink = collector();
  const other = {...lane,clientId:'beta'};
  assert.equal(await checkpointPage(other,[delivery],sink),0);
  assert.deepEqual(sink.events,[]);
  const own = {...marker,clientId:'beta',token:'beta-1'};
  assert.equal(await checkpointPage(other,[{...delivery,marker:own}],sink),1);
  assert.deepEqual(sink.events,['save beta-1','ack beta-1']);
});

test('legacyCheckpointRequiresAssessment', async () => {
  const legacy: CollectorLane = {...lane,workflowVersion:'legacy',filingOwner:'client',assessmentRequired:true};
  const item: Delivery = {marker,workflowVersion:'legacy',deliveryReceipt:{id:'op',status:'applied',assessment:{id:'a'}},
    readbackVerified:true,navigationVerified:true};
  const sink = collector();
  assert.equal(await checkpointPage(legacy,[delivery],sink),0);
  assert.equal(await checkpointPage(legacy,[item],sink),0);
  const assessed = {...item,assessment:{id:'a',progress:{resolution:{operationId:'op'}}}};
  assert.equal(await checkpointPage(legacy,[{...assessed,navigationVerified:false}],sink),0);
  assert.equal(await checkpointPage(legacy,[{...assessed,deliveryReceipt:{...item.deliveryReceipt,assessment:{id:'b'}}}],sink),0);
  assert.deepEqual(sink.events,[]);
  assert.equal(await checkpointPage(legacy,[assessed],sink),1);
});

test('filedEquivalentAfterRecovery', async () => {
  const sink = collector();
  const filed = {...receipt,status:'filed',path:'Areas/m_1.md'};
  const recovered = {...delivery,deliveryReceipt:filed,inspected:{...filed,source},hit:{...filed,source}};
  assert.equal(await checkpointPage(lane,[recovered],sink),1);
  assert.deepEqual(sink.events,['save event-1','ack event-1']);
});

test('explicitUnassessedLegacyLane', async () => {
  const legacy: CollectorLane = {...lane,workflowVersion:'legacy',filingOwner:'client',assessmentRequired:false};
  const item: Delivery = {marker,workflowVersion:'legacy',deliveryReceipt:{id:'op',status:'applied'},
    readbackVerified:true,navigationVerified:true};
  const sink = collector();
  assert.equal(await checkpointPage({...legacy,assessmentRequired:true},[item],sink),0);
  assert.equal(await checkpointPage(legacy,[item],sink),1);
});
