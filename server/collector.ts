import type { Contribution } from './intake.ts';

// Source adapters derive this from the authenticated client and its pinned policy.
// Keep queue credentials and checkpoint storage outside the Brain.
export type CollectorLane = { clientId:string; policyRevision:string } & (
  | { workflowVersion:'v2'; filingOwner:'engine' }
  | { workflowVersion:'legacy'; filingOwner:'client'; assessmentRequired:boolean }
  | { workflowVersion:'legacy'; filingOwner:'engine'; legacyInbox:true; assessmentRequired:boolean }
);
type Source = Contribution['source'];
export type SourceMarker = { clientId:string; token:string; sourceRevision:string; source:Source };
type Receipt = {
  memoryId:string; operationId:string; revision:string; searchable:boolean; status:string; projection?:string; path?:string;
};
type LegacyOperation = {id:string; status:string; assessment?:{id:string}; filingIntent?:string};
type InboxEvidence = {path:string; revision:string; sources:{uri:string; observedAt:string}[]};
type LegacyDelivery = {
  workflowVersion:'legacy';
  assessment?:{id:string;progress?:{resolution?:{operationId?:string}}};
} & (
  | { filingOwner?:'client'; deliveryReceipt:LegacyOperation; readbackVerified:boolean; navigationVerified:boolean }
  | { filingOwner:'engine'; claimVerified:boolean;
      deliveryReceipt:LegacyOperation & InboxEvidence & {
        expectedRevision:string|null; filingResult?:{status:string}
      };
      inspected:InboxEvidence; hit:InboxEvidence }
);
export type Delivery = { marker:SourceMarker } & (
  | { workflowVersion:'v2'; claimVerified:boolean; deliveryReceipt:Receipt; inspected:Receipt & {source:Source}; hit:Receipt & {source:Source} }
  | LegacyDelivery
);

// Compare the inspected operation with both the current note and its local search hit.
// A moved stage needs reconciliation. A filing result alone cannot prove its contents.
function verifiedInbox(item:Extract<LegacyDelivery,{filingOwner:'engine'}>, source:Source) {
  const op = item.deliveryReceipt;
  if (item.claimVerified !== true || op.filingIntent !== 'auto' || op.expectedRevision !== null ||
      !op.revision || !op.path?.startsWith('00 Inbox/') || !op.path.endsWith('.md') ||
      op.path.includes('\\') || op.path.split('/').some(part => !part || part === '.' || part === '..') ||
      (op.filingResult && op.filingResult.status !== 'held')) return false;
  return !!source.system && !!source.ref && !!source.observedAt && [op,item.inspected,item.hit].every(read =>
    read?.path === op.path && read.revision === op.revision &&
    read.sources?.some(s => s.uri === source.ref && s.observedAt === source.observedAt));
}

function verified(lane:CollectorLane, item:Delivery):boolean {
  const {marker} = item;
  if (!lane.policyRevision || !lane.clientId || !marker.token || !marker.sourceRevision ||
      lane.clientId !== marker.clientId || lane.workflowVersion !== item.workflowVersion) return false;
  if (item.workflowVersion === 'legacy' && lane.workflowVersion === 'legacy') {
    const op = item.deliveryReceipt;
    if (!op.id || op.status !== 'applied') return false;
    if (item.filingOwner === 'engine') {
      if (lane.filingOwner !== 'engine' || lane.legacyInbox !== true || !verifiedInbox(item,marker.source)) return false;
    } else if (lane.filingOwner !== 'client' || op.filingIntent === 'auto' || !item.readbackVerified || !item.navigationVerified) return false;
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
  const pinned = {...lane};
  for (const item of page) {
    if (!item || !verified(pinned,item)) break;
    // Queue adapters may reuse mutable event objects while the checkpoint is saving.
    const marker = structuredClone(item.marker);
    if (!await adapter.saveIfCurrent({...pinned},item)) break;
    if (!await adapter.acknowledgeIfCurrent({...pinned},marker)) break;
    completed++;
  }
  return completed;
}
