import type { Contribution } from './intake.ts';

// Source adapters derive this from the authenticated client and its pinned policy.
// Keep queue credentials and checkpoint storage outside the Brain.
export type CollectorLane = { clientId:string; policyRevision:string } & (
  | { workflowVersion:'v2'; filingOwner:'engine' }
  | { workflowVersion:'legacy'; filingOwner:'client'; assessmentRequired:boolean }
);
type Source = Contribution['source'];
export type SourceMarker = { clientId:string; token:string; sourceRevision:string; source:Source };
type Receipt = {
  memoryId:string; operationId:string; revision:string; searchable:boolean; status:string; projection?:string; path?:string;
};
export type Delivery = { marker:SourceMarker } & (
  | { workflowVersion:'v2'; claimVerified:boolean; deliveryReceipt:Receipt; inspected:Receipt & {source:Source}; hit:Receipt & {source:Source} }
  | { workflowVersion:'legacy'; deliveryReceipt:{id:string;status:string;assessment?:{id:string}};
      assessment?:{id:string;progress?:{resolution?:{operationId?:string}}};
      readbackVerified:boolean; navigationVerified:boolean }
);

function verified(lane:CollectorLane, item:Delivery):boolean {
  const {marker} = item;
  if (!lane.policyRevision || !lane.clientId || !marker.token || !marker.sourceRevision ||
      lane.clientId !== marker.clientId || lane.workflowVersion !== item.workflowVersion) return false;
  if (item.workflowVersion === 'legacy' && lane.workflowVersion === 'legacy') {
    const op = item.deliveryReceipt;
    if (lane.filingOwner !== 'client' || !op.id || op.status !== 'applied' ||
        !item.readbackVerified || !item.navigationVerified) return false;
    if (!op.assessment) return lane.assessmentRequired === false && !item.assessment;
    return !!op.assessment.id && item.assessment?.id === op.assessment.id &&
      item.assessment.progress?.resolution?.operationId === op.id;
  }
  if (item.workflowVersion !== 'v2' || lane.filingOwner !== 'engine') return false;
  const r = item.deliveryReceipt;
  if (!item.claimVerified || !r.memoryId || !r.operationId || !r.revision || !r.path || !r.searchable ||
      (r.status !== 'inbox' && r.status !== 'filed')) return false;
  return [item.inspected,item.hit].every(read =>
    read.memoryId === r.memoryId && read.operationId === r.operationId && read.revision === r.revision &&
    read.searchable && (!read.projection||read.projection==='verified') && read.status === r.status && read.path === r.path &&
    read.source.system === marker.source.system && read.source.ref === marker.source.ref &&
    read.source.observedAt === marker.source.observedAt);
}

// Both operations must atomically compare the current lane, token and source version.
// saveIfCurrent durably upserts the receipt before returning true. If ack loses a race,
// replay the same checkpoint, never advance by page or acknowledge a replacement token.
type SourceAdapter = {
  saveIfCurrent(lane:CollectorLane, item:Delivery):Promise<boolean>;
  acknowledgeIfCurrent(lane:CollectorLane, marker:SourceMarker):Promise<boolean>;
};
export async function checkpointPage(lane:CollectorLane, page:readonly (Delivery|null)[], adapter:SourceAdapter) {
  let completed = 0;
  for (const item of page) {
    if (!item || !verified(lane,item)) break;
    if (!await adapter.saveIfCurrent(lane,item)) break;
    if (!await adapter.acknowledgeIfCurrent(lane,item.marker)) break;
    completed++;
  }
  return completed;
}
