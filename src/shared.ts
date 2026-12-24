export type Source = { title: string; uri: string; observedAt: string; excerpt?: string };
export const categories = ['preference', 'decision', 'task', 'project_fact'] as const;
export type MemoryCategory = typeof categories[number];
export const categoryLabels: Record<MemoryCategory, string> = { preference: 'Preferences', decision: 'Decisions', task: 'Tasks', project_fact: 'Project facts' };
export type NotePrivacy = { scope:string; sensitivity:string; portability:string; containsClientData?:boolean };
export type Note = { privacy?: NotePrivacy; invalidPrivacy?:boolean; path: string; title: string; folder: string; markdown: string; body: string; revision: string; links: string[]; unresolved: string[]; tags: string[]; sources: Source[]; modifiedAt: string; category?: MemoryCategory; assessmentAllowed?: boolean; privatePersonalStorage?: boolean; reviewReason?:string; asOf?:string; status?:string; confidence?:string; index?:boolean; aliases?:string[]; replaces?:string[]; replacedBy?:string[]; updates?:string[]; updatedBy?:string[]; relations?:NoteRelations };
// Raw link targets as written. The vault reader resolves them to note paths.
export type NoteRelations = { replaces:string[]; replacedBy:string[]; updates:string[]; updatedBy:string[] };
// How a hit matched, and which newer notes changed what it says.
export type SearchHit = Note & { matched:number; missing:string[]; truncated:boolean; newer:{path:string;title:string;asOf?:string;replaces:boolean}[] };
export type Decision = { outcome: 'new'|'update'|'duplicate'|'conflict'|'uncertain'|'not_worth_remembering'; confidence: number; model: string; usage: Record<string,number>; probabilities?: Record<string,number>; category?: MemoryCategory; worthRemembering?: boolean; questionVersion?: string; comparison?: 'exact_content'|'model' };
export type RememberInput = { filingIntent?:'auto'|'manual'; path: string; markdown: string; sources: Source[]; expectedRevision: string|null; idempotencyKey: string; assessment?:{id:string;claimToken:string;reason:string}; relatedAssessmentId?:string };
export type AssessMemoryInput = Omit<RememberInput,'filingIntent'|'assessment'|'relatedAssessmentId'> & { intent: 'capture'|'consolidate'|'promote'; sourcePath?: string; contextPaths?: string[] };
export const candidateActions = ['save','revise','merge','skip','investigate'] as const;
export const contextActions = ['keep','merge','promote','archive','delete','investigate'] as const;
export type Recommendation = { target:'candidate'; action:typeof candidateActions[number]; confidence:number; probabilities:Record<typeof candidateActions[number],number> } | { target:'context'; path:string; revision:string; action:typeof contextActions[number]; confidence:number; probabilities:Record<typeof contextActions[number],number> };
export type AssessmentNote = Note & { truncated:boolean };
export type AssessmentResult = { decision:Decision; recommendations:Recommendation[]; advice?:{model:string;questionVersion:string;usage:Record<string,number>} };
export type AssessmentProgress = { operationId?:string; resolution?:{actor:string;at:string;reason:string;operationId?:string} };
export type Assessment = { id:string; actor:string; at:string; input:AssessMemoryInput; fingerprint:string; workId:string; context:{current?:AssessmentNote;related:AssessmentNote[]}; status:'assessing'|'assessed'|'unavailable'; decision?:Decision; recommendations?:Recommendation[]; advice?:AssessmentResult['advice']; error?:string; progress?:AssessmentProgress };
export type WriteAssessor = (input:AssessMemoryInput,current:AssessmentNote|undefined,related:AssessmentNote[])=>Promise<AssessmentResult>;
export type FileChange = {path:string;before:string|null;after:string|null};
export type FilingResult = {status:'filed'|'held'|'link_pending';reason:string;path?:string;operationId?:string;revision?:string};
export type Operation = { relabel?:{from:string;to:string;reason:string}; engineSourceId?:string; filingIntent?:'auto'|'manual';filingResult?:FilingResult; approvalBlocked?:boolean; id: string; path: string; actor: string; at: string; status: 'applied'|'duplicate'|'needs_attention'|'failed'|'external'|'pending'; reason: string; before: string|null; proposed: string; sources: Source[]; decision?: Decision; category?: MemoryCategory; revision?: string; expectedRevision?:string|null; resolution?:{actor:string;at:string;reason:string;operationId?:string}; promotion?:{sourcePath:string;sourceRevision:string;destinationBefore?:string;preservation?:Decision}; assessment?:{id:string;role:'primary'|'related';reason:string;candidateMatches:boolean|null;contextChanged:boolean}; undo?:{operationId:string;files:FileChange[];started?:boolean;reason:string} };
export type WorkKind = 'inbox'|'review'|'proposal'|'assessment';
export type WorkStatus = 'open'|'claimed'|'deferred'|'done'|'stale';
export type WorkItem = {id:string;subject:string;revision:string;path:string;kind:WorkKind;status:WorkStatus;reason:string;createdAt:number;updatedAt:number;operationId?:string;assessmentId?:string;owner?:string;claimToken?:string;leaseUntil?:number;retryAt?:number};
export type BrainSnapshot = { notes: Note[]; operations: Operation[]; connections?: Connection[]; mode: 'demo'|'live'; status: { indexedAt: string; sync: string; lastSync: string|null; search: string } };
export type Judge = (input: RememberInput, current: Note|undefined, related: Note[]) => Promise<Decision>;
export type PassageAssessment = { route: 'evidence'|'conflict'|'excluded'; probabilities: Record<'relevant'|'evidence'|'conflict'|'injection',number>; model: string; usage: Record<string,number>; questionVersion: string };
export type RecallHit = { note: Note; assessment: PassageAssessment };
// local holds matches that were not sent for review, such as private notes.
export type RecallResult = { notes: Note[]; evidence: RecallHit[]; conflicts: RecallHit[]; local?: SearchHit[]; excluded: number; status: 'assessed'|'local'|'unavailable'; search: string; warning?: string };
export type RecallJudge = (query: string, note: Note, peers: Note[]) => Promise<PassageAssessment>;
export type ConnectionAssessment = { useful: boolean; score: number; model: string; usage: Record<string,number>; questionVersion: string };
export type ConnectionJudge = (source: Note, target: Note) => Promise<ConnectionAssessment>;
export type Connection = { id: string; source: string; target: string; sourceRevision: string; targetRevision: string; status: 'proposed'|'accepted'|'dismissed'|'stale'; assessment: ConnectionAssessment; operationId?: string; reviewedBy?:string; reviewedAt?:string };
export interface InterestSummary {
  clicks: number;
  clicks30Days: number;
  waitlistCount: number;
  subscribers: { email: string; createdAt: string }[];
}
