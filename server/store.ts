import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { canFile, canRead, canSendToJev, canStoreInbox, hasProhibitedMaterial, prohibitedKind, intakePolicySchema, isManagedMemory, managedNote, legacyCanStore, RetentionDenied, safeSource, type IntakePolicy, type Labels, type Principal } from './policy.ts';
import { mkdirSync, chmodSync } from 'node:fs';
import { mkdir, readFile, rename, open, unlink, stat, link } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { connectionMarkdown, createNoteResolver } from '../src/links.ts';
import { questionVersion } from './jev.ts';
import { rephraseHint, relatedNotes, shortlist } from './retrieval.ts';
import type { SearchCheck } from './search-lessons.ts';
import { folderFor, parseNote, rawLinks, revision, safePath } from './vault.ts';
import { NoteIndex } from './note-index.ts';
import { WorkQueue } from './work.ts';
import { localDay, correctedMarkdown } from './correction.ts';
import {cleanupItems,cleanupKinds,CleanupChoices} from './cleanup.ts';
import { createNoteFile, promotionLinkChanges, relinkMarkdown, undoLinkChanges, readOptional, syncDirectory } from './promotion.ts';
import { categories } from '../src/shared.ts';
import type { FilingResult, Source, WorkItem, BrainSnapshot, Judge, Note, Operation, RememberInput, RecallJudge, ConnectionJudge, Connection, MemoryCategory, RecallResult, RecallHit, SearchHit, AssessMemoryInput, Assessment, AssessmentNote, WriteAssessor } from '../src/shared.ts';

type Origin = Principal & { governed:number };
const safeRevision=z.string().max(100).refine(s=>!hasProhibitedMaterial(s),'Invalid revision');
const candidateSchema=z.object({path:z.string().max(512),markdown:z.string().min(1).refine(v=>Buffer.byteLength(v)<=131072,'Note exceeds 128 KiB'),sources:z.array(z.object({title:z.string().min(1).max(300),uri:z.string().min(1).max(2000).refine(v=>/^(https?:|obsidian:|urn:)/.test(v),'Source must be a URL or URN'),observedAt:z.iso.datetime({offset:true}),excerpt:z.string().min(1).max(6000).optional()}).strict()).min(1).max(20),expectedRevision:safeRevision.nullable(),idempotencyKey:z.string().min(8).max(128)}).strict();
export const rememberSchema=candidateSchema.extend({filingIntent:z.enum(['auto','manual']).optional(),assessment:z.object({id:z.string().min(1).max(128),claimToken:z.string().min(1).max(128),reason:z.string().trim().min(1).max(1000)}).strict().optional(),relatedAssessmentId:z.string().min(1).max(128).optional()}).refine(v=>!(v.assessment&&v.relatedAssessmentId),'Supply a primary assessment or a related assessment, not both');
const isCaptureInbox=(path:string)=>path.startsWith('00 Inbox/');
export const promoteSchema=rememberSchema.safeExtend({expectedDestinationRevision:safeRevision.min(1).optional(),sourcePath:z.string().min(1).max(512),expectedRevision:safeRevision.min(1),claimToken:z.string().min(1).max(128).optional()});
export const assessMemorySchema=candidateSchema.extend({intent:z.enum(['capture','consolidate','promote']),sourcePath:z.string().min(1).max(512).optional(),contextPaths:z.array(z.string().min(1).max(512)).max(5).refine(v=>new Set(v).size===v.length,'Context paths must be distinct').optional()})
  .refine(v=>v.intent==='promote'?!!v.sourcePath&&!!v.expectedRevision:!v.sourcePath,'Only promotion requires a source path and revision')
  .refine(v=>v.sources.some(s=>!!s.excerpt?.trim()),'Assessment requires a verified source excerpt');
export const undoMemorySchema=z.object({operationId:z.string().min(1).max(128),expectedRevision:safeRevision.min(1),reason:z.string().trim().min(1).max(1000),idempotencyKey:z.string().min(8).max(128)}).strict();
export const updateMemorySchema=z.object({
  path:z.string().min(1).max(512),expectedRevision:safeRevision.min(1),
  edits:z.array(z.object({find:z.string().min(1).max(20000),replace:z.string().max(20000)}).strict()).max(20).default([]),
  supersededBy:z.string().min(1).max(512).optional(),
  reason:z.string().trim().min(1).max(300),
  sources:candidateSchema.shape.sources,idempotencyKey:z.string().min(8).max(128)
}).strict().refine(v=>v.edits.length||v.supersededBy,'Supply edits, supersededBy or both');
export const cleanupListSchema=z.object({limit:z.number().int().min(1).max(50).default(20),kind:z.enum(cleanupKinds).optional()}).strict();
export const cleanupKeepSchema=z.object({id:z.string().regex(/^[a-f0-9]{16}$/),keep:z.boolean().default(true)}).strict();
export const learnSearchSchema=z.object({question:z.string().trim().min(3).max(500),path:z.string().min(1).max(512).optional(),forget:z.boolean().default(false)})
  .strict().refine(v=>v.forget!==!!v.path,'Supply the path of the note that answers, or forget');
// Only these two labels trade places. Private and high labels never change.
const swappable=['normal','internal'] as const;
export const relabelMemorySchema=z.object({
  path:z.string().min(1).max(512),expectedRevision:safeRevision.min(1),
  sensitivity:z.enum(swappable),reason:z.string().trim().min(1).max(300),
  sources:candidateSchema.shape.sources,idempotencyKey:z.string().min(8).max(128)
}).strict();
export class BrainStore {
  readonly db:DatabaseSync; readonly vault:string; readonly judge:Judge; readonly accept:Set<string>;
  readonly index:NoteIndex;
  readonly work:WorkQueue; private readonly cleanup:CleanupChoices;
  filing?:{legacyInbox:boolean;mode:string;schedule:string;providerConfigured:boolean};
  fileNow?:(principal:Principal)=>Promise<{processed:number;filed:number;held:number;link_pending:number;remaining:number}>;
  // The Brain owner. Only they may change a note's sensitivity label.
  relabelOwner?:string;
  pinnedInbox?:(op:Operation)=>boolean;
  private inboxOwner(path:string,rev:string){
    if(this.intakePolicy||!isCaptureInbox(path))return;
    const row=this.db.prepare(`SELECT o.payload FROM intake_origins i JOIN operations o ON i.id=o.id
      WHERE i.path=? AND i.revision=? AND i.governed=0 ORDER BY o.rowid DESC LIMIT 1`).get(path,rev);
    if(!row)return;
    const op:Operation=JSON.parse(String(row.payload));
    if(op.status!=='applied'||op.undo||op.promotion||!this.readableOperation(op))return;
    const automatic=!!op.engineSourceId||op.filingIntent==='auto'||!!this.pinnedInbox?.(op);
    return {operationId:op.engineSourceId??op.id,filingIntent:automatic?'auto':'manual'};
  }
  private filingResult(key:string):FilingResult|undefined{
    if(this.intakePolicy)return;
    const row=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('filing:'+key);
    return row?JSON.parse(String(row.value)):undefined;
  }
  readonly writeMode:'direct'|'inbox-first';
  readonly allowPrivatePersonalStorage:boolean;
  readonly allowPrivateSynthesis:boolean;
  readonly privateScopes:string[];
  readonly intakePolicy?:IntakePolicy;
  private readonly identity=new AsyncLocalStorage<Principal>();
  asPrincipal<T>(principal:Principal,fn:()=>T):T{
    return this.identity.run({userId:principal.userId,clientId:principal.clientId},fn);
  }
  private get principal(){return this.identity.getStore();}
  private origin(id:string){
    return this.db.prepare('SELECT userId,clientId,governed FROM intake_origins WHERE id=?').get(id) as Origin|undefined;
  }
  private bind(id:string,path:string,rev?:string){
    const p=this.principal;
    if(p)this.db.prepare('INSERT OR IGNORE INTO intake_origins(id,userId,clientId,governed,path) VALUES(?,?,?,?,?)')
      .run(id,p.userId,p.clientId,this.intakePolicy?1:0,path);
    if(rev)this.db.prepare('UPDATE intake_origins SET revision=? WHERE id=?').run(rev,id);
  }
  // Never accept a YAML source or caller-provided actor as evidence of the
  // authenticated lane that actually admitted this exact revision.
  private originForNote(note:Note){
    const row=this.db.prepare('SELECT o.payload FROM intake_origins i JOIN operations o ON o.id=i.id WHERE i.path=? AND i.revision=? ORDER BY o.rowid DESC LIMIT 1').get(note.path,note.revision);
    if(!row)return;
    const op:Operation=JSON.parse(String(row.payload));
    return op.undo?this.operationRecord(op.undo.operationId):op;
  }
  private permitted(note:Note,sources:Source[],p:Principal|undefined,action:'inbox'|'read'|'file'|'jev'){
    const labels=note.privacy;
    if(!labels || note.invalidPrivacy || labels.containsClientData===true || managedNote(note))return false;
    if(!this.intakePolicy)return action==='jev'?note.assessmentAllowed===true:legacyCanStore(p,labels,this);
    if(!p || labels.containsClientData!==false || !sources.length)return false;
    const check=action==='read'?canRead:action==='file'?canFile:action==='jev'?canSendToJev:undefined;
    return [...sources,...note.sources].every(({uri})=>check?check(p,uri,labels as Labels,this.intakePolicy!)
      :this.privateAdmission(p,uri,labels as Labels));
  }
  private privateAdmission(p:Principal,uri:string,labels:Labels){
    const gate=canStoreInbox(p,uri,labels,this.intakePolicy!);
    return gate.allowed&&gate.zone==='private'&&canRead(p,uri,labels,this.intakePolicy!);
  }
  private assertRetry(op:Operation){
    const origin=this.origin(op.id);
    if(!this.readableOperation(op)||(this.principal&&origin&&
      (this.principal.userId!==origin.userId||this.principal.clientId!==origin.clientId)))throw new RetentionDenied();
    this.assertOperation(op,this.principal);
  }
  private assertStorage(note:Note,sources:Source[],principal:Principal|undefined,file=false){
    const reason=this.storageProblem(note,sources,principal,file);
    if(reason)throw new RetentionDenied(reason);
  }
  // Same checks as before, in the same order, but the first failing one is
  // named so the calling agent can correct the note. Blocked values are never
  // repeated; only their kind and location are.
  private storageProblem(note:Note,sources:Source[],principal:Principal|undefined,file:boolean):string|undefined{
    if(!sources.length)return 'No sources were given.';
    for(const [i,s] of sources.entries()){
      const where=`Source ${i+1}`;
      if(!safeSource(s.uri)){
        let decoded=s.uri;try{decoded=decodeURIComponent(s.uri);}catch{}
        const kind=prohibitedKind(decoded);
        return kind?`${where} link contains ${kind}. Remove it from the link.`:`${where} link is not an allowed source link (use https, obsidian or urn, with no credentials, tokens or path tricks).`;
      }
      const titleKind=prohibitedKind(s.title);
      if(titleKind)return `${where} title contains ${titleKind}.`;
      const excerptKind=prohibitedKind(s.excerpt??'');
      if(excerptKind)return `${where} excerpt contains ${excerptKind}.`;
    }
    const textKind=prohibitedKind(note.markdown);
    if(textKind)return `The note text or front matter contains ${textKind}.`;
    const pathKind=prohibitedKind(note.path);
    if(pathKind)return `The note path contains ${pathKind}.`;
    if(!this.permitted(note,sources,principal,'inbox'))return this.labelProblem(note);
    if(file&&!this.permitted(note,sources,principal,'file'))return 'These privacy labels are not allowed for filing outside the inbox.';
  }
  private labelProblem(note:Note):string{
    const labels=note.privacy;
    if(managedNote(note))return 'Managed memory notes cannot be written with this tool.';
    if(!labels||note.invalidPrivacy)return 'The front matter privacy fields or its sources list are invalid.';
    if(labels.containsClientData!==false)return 'contains_client_data must be false.';
    const shown=(v:string)=>/^[a-z][a-z0-9_-]{0,63}$/.test(v)?`"${v}"`:'(unrecognised)';
    return `These privacy labels are not allowed for storage: scope ${shown(labels.scope)}, sensitivity ${shown(labels.sensitivity)}, portability ${shown(labels.portability)}. Check brain_status.privateScopes.`;
  }
  private assertCandidate(input:RememberInput,file=false){
    const proposed=parseNote(input.path,input.markdown,'');
    if(hasProhibitedMaterial(input.assessment?.reason??'')||hasProhibitedMaterial(input.idempotencyKey))throw new RetentionDenied();
    this.assertStorage(proposed,input.sources,this.principal,file);
    return proposed;
  }
  // A recorded label change may differ from its earlier text only by the
  // sensitivity it names, and only between normal and internal.
  private relabelBoundary(before:Note,after:Note,change:{from:string;to:string}){
    if(!before.privacy||!after.privacy||before.invalidPrivacy||after.invalidPrivacy)return false;
    const {sensitivity:from,...a}=before.privacy,{sensitivity:to,...b}=after.privacy;
    return from===change.from&&to===change.to&&from!==to&&[from,to].every(v=>(swappable as readonly string[]).includes(v))&&JSON.stringify(a)===JSON.stringify(b);
  }
  private assertTransition(current:Note|undefined,proposed:Note,sources:Source[],file=false){
    if(!current)return;
    if(!this.readable(current) || !this.sameBoundary(current,proposed))throw new RetentionDenied();
    const origin=this.intakePolicy?this.originForNote(current):undefined;
    if(this.intakePolicy&&!origin)throw new RetentionDenied();
    this.assertStorage(current,origin?.sources??sources,this.principal,file);
    // The proposed operation includes the complete previous bytes. It cannot
    // acquire a broader audience by replacing the original source pointers.
    if(origin && !origin.sources.every(old=>sources.some(next=>next.uri===old.uri)))throw new RetentionDenied();
  }
  private sameBoundary(a:Note,b:Note){
    return JSON.stringify(a.privacy)===JSON.stringify(b.privacy);
  }
  private assertOperation(op:Operation,p:Principal|undefined):void{
    const origin=this.origin(op.id);
    if((origin?.governed&&!this.intakePolicy) || (this.intakePolicy&&(!origin||!p||origin.userId!==p.userId)))throw new RetentionDenied();
    if(op.undo){
      const original=this.operationRecord(op.undo.operationId);
      if(!original||original.undo)throw new RetentionDenied();
      return this.assertOperation(original,p);
    }
    const file=!!op.promotion||!isCaptureInbox(op.path), proposed=parseNote(op.path,op.proposed,'');
    this.assertStorage(proposed,op.sources,p,file);
    for(const [path,text] of [[op.promotion?.sourcePath??op.path,op.before],[op.path,op.promotion?.destinationBefore]] as const){
      if(text==null)continue;
      const previous=parseNote(path,text,'');
      if(!(op.relabel?this.relabelBoundary(previous,proposed,op.relabel):this.sameBoundary(previous,proposed)))throw new RetentionDenied();
      this.assertStorage(previous,op.sources,p,file);
    }
  }
  private retainable(op:Operation){
    try{this.assertOperation(op,this.origin(op.id)??(op.status==='needs_attention'?this.principal:undefined));return true;}
    catch(error){if(error instanceof RetentionDenied)return false;throw error;}
  }
  private reviewable(op:Operation){
    return op.status==='needs_attention' && !op.engineSourceId && !op.resolution && !op.promotion && !op.undo && op.assessment?.role!=='primary'
      && (this.writeMode==='direct'||isCaptureInbox(op.path)) && this.retainable(op);
  }
  private operationView(op:Operation){
    return op.status==='needs_attention'&&!this.reviewable(op)?{...op,approvalBlocked:true}:op;
  }
  private readableOperation(op:Operation):boolean{
    if(!this.principal)return true;
    if(managedNote({path:op.path,markdown:op.proposed})||(op.status==='needs_attention'&&!this.retainable(op)))return false;
    const origin=this.origin(op.id);
    if(!this.intakePolicy)return !origin?.governed;
    if(origin?.userId!==this.principal.userId)return false;
    if(op.undo){
      const original=this.operationRecord(op.undo.operationId);
      return !!original&&!original.undo&&this.readableOperation(original);
    }
    return [op.proposed,op.before,op.promotion?.destinationBefore].every(text=>text==null ||
      this.permitted(parseNote(op.path,text,''),op.sources,this.principal,'read'));
  }
  private readable(note:Note){
    if(!this.principal)return true;
    if(managedNote(note))return false;
    if(!this.intakePolicy&&!this.hasGovernedRecords)return true;
    const op=this.originForNote(note);
    return op?this.readableOperation(op):!this.intakePolicy;
  }
  private assessable(note:Note){
    if(!note.assessmentAllowed||!this.readable(note))return false;
    if(!this.intakePolicy&&note.privacy&&(
       /^(?:work|client)/.test(note.privacy.scope)||
       (this.allowPrivateSynthesis&&this.privateScopes.includes(note.privacy.scope)&&note.privacy.portability!=='portable')))return false;
    if(!this.intakePolicy&&!this.hasGovernedRecords)return true;
    const op=this.originForNote(note);
    if(!this.intakePolicy)return !op||!this.origin(op.id)?.governed;
    return !!op&&this.permitted(note,op.sources,this.principal,'jev');
  }
  private readableAssessment(a:Assessment):boolean{
    if(!this.principal)return true;
    const origin=this.origin(a.id);
    if(!this.intakePolicy)return !origin?.governed;
    return origin?.userId===this.principal.userId && this.permitted(parseNote(a.input.path,a.input.markdown,''),a.input.sources,this.principal,'read')
      && [a.context.current,...a.context.related].every(n=>!n||this.readable(n));
  }
  private readonly hasGovernedRecords:boolean;
  private recallJudge?:RecallJudge; private connectionJudge?:ConnectionJudge; private writeAssessor?:WriteAssessor;
  private recallCache = new Map<string, { at:number; result:RecallResult }>();
  private queue:Promise<unknown>=Promise.resolve(); private closed=false;
  private syncReady?:Promise<void>;
  private syncView?:{snapshot:BrainSnapshot;status:ReturnType<BrainStore['statusFrom']>};
  syncStatus='Not configured'; lastSync:string|null=null;
  constructor(options:{vault:string;data:string;judge:Judge;accept?:string[];writeMode?:'direct'|'inbox-first';allowPrivatePersonalStorage?:boolean;allowPrivateSynthesis?:boolean;privateScopes?:string[];intakePolicy?:IntakePolicy;recallJudge?:RecallJudge;connectionJudge?:ConnectionJudge;writeAssessor?:WriteAssessor}) {
    this.intakePolicy=options.intakePolicy===undefined?undefined:intakePolicySchema.parse(options.intakePolicy);
    this.allowPrivateSynthesis=options.writeMode==='inbox-first'&&options.allowPrivateSynthesis===true;
    this.privateScopes=z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).refine(v=>!/^(client|raw|secret|credential|pii)/.test(v))).parse(options.privateScopes??['personal','career']);
    this.vault=resolve(options.vault); mkdirSync(this.vault,{recursive:true,mode:0o700});mkdirSync(options.data,{recursive:true,mode:0o700});chmodSync(options.data,0o700);
    this.db=new DatabaseSync(resolve(options.data,'brain.sqlite'));this.judge=options.judge;this.writeMode=options.writeMode??'direct';this.allowPrivatePersonalStorage=this.writeMode==='inbox-first'&&options.allowPrivatePersonalStorage===true;this.accept=new Set(this.writeMode==='inbox-first'?['new','update','promote']:options.accept||[]);this.recallJudge=options.recallJudge;this.connectionJudge=options.connectionJudge;
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, idem TEXT UNIQUE, fingerprint TEXT, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS observed (path TEXT PRIMARY KEY, revision TEXT, markdown TEXT); CREATE TABLE IF NOT EXISTS auth (key TEXT PRIMARY KEY, payload TEXT NOT NULL, expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    this.db.exec(`CREATE TABLE IF NOT EXISTS intake_origins(id TEXT PRIMARY KEY,userId TEXT NOT NULL,clientId TEXT NOT NULL,governed INTEGER NOT NULL,path TEXT NOT NULL,revision TEXT);
      CREATE INDEX IF NOT EXISTS intake_note ON intake_origins(path,revision);`);
    this.hasGovernedRecords=!!this.intakePolicy||!!this.db.prepare('SELECT 1 FROM intake_origins WHERE governed=1 LIMIT 1').get();
    // Losing a strict deployment policy cannot turn its edited or moved pages
    // into ungoverned history. Keep authenticated access closed until restored.
    if(this.hasGovernedRecords&&!this.intakePolicy)this.intakePolicy={version:'policy-missing',grants:[]};
    this.db.exec('CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS assessments (id TEXT PRIMARY KEY, idem TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL, progress TEXT NOT NULL DEFAULT \'{}\')');this.writeAssessor=options.writeAssessor;
    if(this.db.prepare('SELECT value FROM metadata WHERE key=?').get('noteParserVersion')?.value!=='8'){
      this.db.exec('DROP TABLE IF EXISTS note_index; DROP TABLE IF EXISTS note_fts');
      this.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run('noteParserVersion','8');
    }
    this.index=new NoteIndex(this.db,this.vault);
    this.work=new WorkQueue(this.db);this.cleanup=new CleanupChoices(this.db);
    for(const row of this.db.prepare("SELECT id,payload FROM assessments WHERE json_extract(payload,'$.status')='assessing'").all()){
      const a:Assessment=JSON.parse(row.payload as string);a.status='unavailable';a.error='Assessment interrupted; inspect the saved candidate before continuing';
      this.db.prepare('UPDATE assessments SET payload=? WHERE id=?').run(JSON.stringify(a),row.id as string);
    }
    if(!this.db.prepare('SELECT value FROM metadata WHERE key=?').get('workIndexed')){
      for(const row of this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.status')='needs_attention'").all()){
        const op:Operation=JSON.parse(row.payload as string);if(this.reviewable(op)&&op.decision?.outcome!=='not_worth_remembering')this.work.enqueue('operation:'+op.id,revision(op.proposed),op.path,'proposal',op.reason,op.id);
      }
      this.db.prepare('INSERT INTO metadata VALUES(?,?)').run('workIndexed','1');
    }
    if(!this.db.prepare('SELECT value FROM metadata WHERE key=?').get('categoriesIndexed')){
      for(const row of this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.status')='applied' ORDER BY rowid").all()){
        const op:Operation=JSON.parse(row.payload as string);this.recordCategory(op);
      }
      this.db.prepare('INSERT INTO metadata VALUES(?,?)').run('categoriesIndexed','1');
    }
    this.lastSync=(this.db.prepare('SELECT value FROM metadata WHERE key=?').get('lastSync')?.value as string)||null;
  }
  close(){if(!this.closed){this.db.close();this.closed=true;}}
  exclusive<T>(fn:()=>Promise<T>):Promise<T>{const next=this.queue.then(fn,fn);this.queue=next.catch(()=>{});return next;}
  synchronize(run:()=>Promise<void>):Promise<void>{
    let ready!:()=>void;
    const warming=new Promise<void>(resolve=>{ready=resolve;});this.syncReady=warming;
    return this.exclusive(async()=>{
      const started=performance.now();let networkMs=0;
      this.syncStatus='Syncing with Obsidian';
      try{
        // Validate derived data before network I/O; journal recovery must wait for remote changes.
        const notes=await this.index.refresh();
        this.syncView={snapshot:this.snapshotFrom(notes),status:this.statusFrom(notes)};ready();
        let succeeded=false;const networkStarted=performance.now();
        try{await run();succeeded=true;}catch{}finally{networkMs=performance.now()-networkStarted;}
        // A failed sync can still have changed files before it stopped.
        this.index.invalidate();await this.scan();
        if(succeeded){
          const lastSync=new Date().toISOString();
          this.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run('lastSync',lastSync);
          this.lastSync=lastSync;this.syncStatus='Last sync succeeded';
        }else this.syncStatus='Sync failed; server vault may be behind';
      }catch{this.index.invalidate();this.syncStatus='Sync failed; server vault may be behind';}
      finally{
        this.syncView=undefined;ready();if(this.syncReady===warming)this.syncReady=undefined;
        const durationMs=Math.round(performance.now()-started);
        if(durationMs>=1000||this.syncStatus!=='Last sync succeeded')console.info(JSON.stringify({event:'brain_sync',durationMs,networkMs:Math.round(networkMs),status:this.syncStatus}));
      }
    });
  }
  private save(op:Operation,key?:string,fingerprint?:string){
    this.db.exec('SAVEPOINT save_operation');try{
      this.db.prepare('INSERT INTO operations(id,idem,fingerprint,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(op.id,key||null,fingerprint||null,JSON.stringify(op));
      if(op.status!=='external' && (key||op.status==='pending'||op.status==='applied'))this.bind(op.id,op.path,op.status==='applied'?op.revision:undefined);
      if(op.assessment?.role==='primary'){
        const a=this.assessmentRecord(op.assessment.id);if(!a)throw Error('Assessment not found');const progress=a.progress||{};
        if(op.status==='pending')progress.operationId=op.id;
        if(['applied','duplicate'].includes(op.status)){
          if(progress.resolution&&progress.resolution.operationId!==op.id)throw Error('Assessment already completed');
          progress.operationId=op.id;progress.resolution={actor:op.actor,at:new Date().toISOString(),reason:op.assessment.reason,operationId:op.id};
          const job=this.work.get(a.workId);if(job)this.work.resolve(job,'done','See operation '+op.id);
        }
        this.db.prepare('UPDATE assessments SET progress=? WHERE id=?').run(JSON.stringify(progress),a.id);
      }
      this.db.exec('RELEASE save_operation');
    }catch(e){this.db.exec('ROLLBACK TO save_operation; RELEASE save_operation');throw e;}
    if(op.status==='pending'||op.status==='applied')this.index.invalidate();
  }
  private observe(notes:Note[]){
    const pending=this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.status')='pending'").all() as {payload:string}[];
    for(const row of pending){const op:Operation=JSON.parse(row.payload);if(op.promotion||op.undo||!this.retainable(op))continue;const current=notes.find(n=>n.path===op.path);op.status=current?.revision===revision(op.proposed)?'applied':'needs_attention';op.reason=op.status==='applied'?'Recovered committed write after restart':'Interrupted write retained for inspection';if(op.status==='applied')op.revision=current!.revision;this.save(op);if(op.status==='applied'){this.markObserved(current!);this.recordCategory(op);this.completeNoteWork(op);}else if(!op.engineSourceId&&!op.resolution&&op.assessment?.role!=='primary'&&op.decision?.outcome!=='not_worth_remembering')this.work.enqueue('operation:'+op.id,revision(op.proposed),op.path,'proposal',op.reason,op.id);}
    for(const n of notes){if(managedNote(n))continue;const prev=this.db.prepare('SELECT revision,markdown FROM observed WHERE path=?').get(n.path) as {revision:string;markdown:string}|undefined;
      if(prev&&prev.revision!==n.revision){this.work.stale('note:'+n.path);this.save({id:randomUUID(),path:n.path,actor:'Obsidian / external',at:new Date().toISOString(),status:'external',reason:'Observed a change outside the memory API',before:prev.markdown,proposed:n.markdown,sources:n.sources,revision:n.revision});if(n.assessmentAllowed!==false&&n.folder!=='inbox')this.work.enqueue('note:'+n.path,n.revision,n.path,'review','Review changed context and links');}
      if(n.folder==='inbox')this.work.enqueue('note:'+n.path,n.revision,n.path,'inbox',n.reviewReason||'Verify sources and filing destination');
      if(!prev||prev.revision!==n.revision)this.markObserved(n);
    }
    const present=new Set(notes.map(n=>n.path));for(const row of this.db.prepare('SELECT path,markdown FROM observed').all() as {path:string;markdown:string}[]){if(!present.has(row.path)&&!isManagedMemory(row.path)){this.save({id:randomUUID(),path:row.path,actor:'Obsidian / external',at:new Date().toISOString(),status:'external',reason:'Observed a removed page',before:row.markdown,proposed:'',sources:[]});this.db.prepare('DELETE FROM observed WHERE path=?').run(row.path);this.work.stale('note:'+row.path);}}
  }
  private markObserved(n:Note){this.db.prepare('INSERT INTO observed VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET revision=excluded.revision,markdown=excluded.markdown').run(n.path,n.revision,n.markdown);}
  private recordCategory(op:Operation){const category=op.category||op.decision?.category;if(op.revision&&category)this.db.prepare('INSERT OR REPLACE INTO note_categories VALUES(?,?,?)').run(op.path,op.revision,category);}
  private completeNoteWork(op:Operation){const job=this.work.active('note:'+op.path);if(!job)return;if(job.status==='claimed'&&job.owner===op.actor&&(job.leaseUntil||0)>Date.now())this.work.resolve(job,'done','Applied operation '+op.id);else this.work.stale(job.subject);}
  private async scan(){
    let notes=await this.index.refresh();
    for(const row of this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.status')='pending' AND json_extract(payload,'$.undo') IS NOT NULL").all()){
      const op:Operation=JSON.parse(row.payload as string);if(!this.retainable(op))continue;await this.applyUndo(op,notes,()=>{this.save(op);return op;});this.index.invalidate();notes=await this.index.refresh();
    }
    if(await this.recoverPromotions(notes))notes=await this.index.refresh();this.observe(notes);
    for(const c of this.connections())if(c.status==='proposed'&&(!notes.some(n=>n.path===c.source&&n.revision===c.sourceRevision)||!notes.some(n=>n.path===c.target&&n.revision===c.targetRevision))){c.status='stale';this.saveConnection(c);}
    return notes;
  }
  private connections():Connection[]{return this.db.prepare('SELECT payload FROM connections').all().map(row=>JSON.parse(row.payload as string));}
  private saveConnection(c:Connection){this.db.prepare('INSERT OR REPLACE INTO connections VALUES(?,?)').run(c.id,JSON.stringify(c));}
  private async recoverPromotions(notes:Note[],worker?:{id:string;guard:()=>void}){
    let changed=false;
    for(const row of this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.status')='pending' AND json_extract(payload,'$.promotion') IS NOT NULL").all()){
      const op:Operation=JSON.parse(row.payload as string),p=op.promotion!;
      if((worker?op.id!==worker.id||!op.engineSourceId:!!op.engineSourceId)||!this.retainable(op))continue;
      const sourcePath=await safePath(this.vault,p.sourcePath,true),target=await safePath(this.vault,op.path,true);
      const source=await readOptional(sourcePath),destination=await readOptional(target);
      if(destination===op.proposed&&(source===null||revision(source)===p.sourceRevision)){
        const note=source===null?undefined:parseNote(p.sourcePath,source,op.at);
        const beforeMove=[...notes.filter(n=>n.path!==op.path),...(p.destinationBefore===undefined?[]:[parseNote(op.path,p.destinationBefore,op.at)])];
        if(note&&promotionLinkChanges(beforeMove,note,parseNote(op.path,op.proposed,op.at)).length){op.status='needs_attention';op.reason='Promotion recovery requires link review';this.save(op);continue;}
        if(source!==null){
          if(worker){
            // A refile moves a filed note, which has no Inbox work item.
            const current=this.work.active('note:'+p.sourcePath);
            if(isCaptureInbox(p.sourcePath)?current?.status!=='open'||current.revision!==p.sourceRevision
              :!this.refilable(p.sourcePath,op.engineSourceId!,p.sourceRevision))continue;
            worker.guard();
          }
          await unlink(sourcePath);await syncDirectory(dirname(sourcePath));changed=true;}
        op.status='applied';op.revision=revision(op.proposed);op.reason='Recovered journaled promotion';this.save(op);this.recordCategory(op);
        this.db.prepare('DELETE FROM observed WHERE path=?').run(p.sourcePath);this.markObserved(parseNote(op.path,op.proposed,op.at));
        const job=this.work.active('note:'+p.sourcePath);if(job)this.work.resolve(job,'done','Promotion recovered');
      }else{op.status='needs_attention';op.reason='Interrupted promotion; source/destination changed or destination was not committed';this.save(op);}
    }
    return changed;
  }
  private snapshotFrom(notes:Note[]):BrainSnapshot{return {notes,operations:this.db.prepare('SELECT payload FROM operations ORDER BY rowid DESC LIMIT 100').all().map(r=>this.operationView(JSON.parse(r.payload as string))),connections:this.connections().filter(c=>c.status==='proposed').slice(0,200),mode:'live',status:{indexedAt:new Date().toISOString(),sync:this.syncStatus,lastSync:this.lastSync,search:'Keyword search'}};}
  async snapshot():Promise<BrainSnapshot>{await this.syncReady;if(this.syncView)return this.syncView.snapshot;return this.exclusive(async()=>this.snapshotFrom(await this.scan()));}
  async inspect(path:string):Promise<Note>{
    // Validated unchanged notes need not wait for sync or evaluation.
    const visible=(n:Note)=>{if(!this.readable(n))throw Error('Page not found');return this.visibleNote(n);};
    const current=await this.index.current(path);if(current)return visible(current);
    if(this.syncReady){await this.syncReady;const warmed=await this.index.current(path);if(warmed)return visible(warmed);}
    return this.exclusive(async()=>{
      // shortcut: other-page link changes follow refresh/sync; add filesystem invalidation if independent writers are introduced.
      const n=await this.index.current(path)||(await (this.principal?this.index.refresh():this.scan())).find(n=>n.path===path);
      if(!n)throw Error('Page not found');return visible(n);
    });
  }
  private operationRecord(id:string):Operation|undefined{const row=this.db.prepare('SELECT payload FROM operations WHERE id=?').get(id);return row?JSON.parse(row.payload as string):undefined;}
  private assessmentRecord(id:string):Assessment|undefined{const row=this.db.prepare('SELECT payload,progress FROM assessments WHERE id=?').get(id);return row?{...JSON.parse(row.payload as string),progress:JSON.parse(row.progress as string)}:undefined;}
  private useAssessment(input:RememberInput&{sourcePath?:string},actor:string,notes:Note[]){
    const id=input.assessment?.id||input.relatedAssessmentId;if(!id)return{association:undefined,guard:()=>{}};
    const a=this.assessmentRecord(id);if(!a||!this.readableAssessment(a))throw Error('Assessment not found');
    const changed=[...(a.context.current?[a.context.current]:[]),...a.context.related].some(n=>!notes.some(latest=>latest.path===n.path&&latest.revision===n.revision));
    if(input.relatedAssessmentId){
      const primary=a.progress?.resolution?.operationId&&this.operationRecord(a.progress.resolution.operationId);
      if(!primary||primary.status!=='applied')throw Error('Related writes require an applied primary operation');
      return{association:{id,role:'related' as const,reason:'Follow-up to assessed update',candidateMatches:null,contextChanged:changed},guard:()=>{}};
    }
    const guard=()=>{const latest=this.assessmentRecord(id)!;if(latest.progress?.resolution)throw Error('Assessment already completed');if(latest.status==='assessing')throw Error('Assessment is still running');
      if(latest.progress?.operationId&&this.operationRecord(latest.progress.operationId)?.status==='pending')throw Error('Inspect pending operation before continuing');
      this.work.require(a.workId,actor,input.assessment!.claimToken);};guard();
    const candidate=(v:RememberInput&{sourcePath?:string})=>JSON.stringify({path:v.path,markdown:v.markdown,sources:v.sources,expectedRevision:v.expectedRevision,sourcePath:v.sourcePath});
    return{association:{id,role:'primary' as const,reason:input.assessment!.reason,candidateMatches:candidate(input)===candidate(a.input),contextChanged:changed},guard};
  }
  assessment(id:string):Promise<Assessment|undefined>{return this.exclusive(async()=>{const a=this.assessmentRecord(id);return a&&this.readableAssessment(a)?a:undefined;});}
  async assessMemory(raw:AssessMemoryInput,actor:string):Promise<{assessment:Assessment;workId:string;claimToken?:string}>{
    const input=assessMemorySchema.parse(raw),fingerprint=revision(JSON.stringify(input));let evaluate=false;
    const proposed=this.assertCandidate(input,input.intent==='promote');
    const assessment=await this.exclusive(async()=>{
      const prior=this.db.prepare('SELECT id,fingerprint FROM assessments WHERE idem=?').get(input.idempotencyKey);
      if(prior){if(prior.fingerprint!==fingerprint)throw Error('Idempotency key reused with different content');const existing=this.assessmentRecord(prior.id as string)!;if(!this.readableAssessment(existing))throw new RetentionDenied();return existing;}
      await safePath(this.vault,input.path,true);if(input.sourcePath)await safePath(this.vault,input.sourcePath,true);
      const notes=await this.scan(),current=notes.find(n=>n.path===(input.sourcePath||input.path));
      this.assertTransition(current,proposed,input.sources,input.intent==='promote');
      if(!proposed.assessmentAllowed||!this.permitted(proposed,input.sources,this.principal,'jev'))throw Error('Candidate is outside the hosted assessment privacy scope');
      if((current?.revision??null)!==input.expectedRevision)throw Error('Revision conflict: inspect current context');
      if(input.intent==='promote'&&(current?.folder!=='inbox'||notes.some(n=>n.path===input.path)))throw Error('Promotion requires an Inbox source and absent destination');
      if(current&&!this.assessable(current))throw Error('Candidate is outside the hosted assessment privacy scope');
      const explicit:Note[]=[];for(const path of input.contextPaths||[]){await safePath(this.vault,path);const n=notes.find(n=>n.path===path);if(!n)throw Error('Context note not found');if(!this.assessable(n))throw Error('Context is outside the hosted assessment privacy scope');explicit.push(n);}
      const bounded=(n:Note):AssessmentNote=>({...this.visibleNote(n),markdown:n.markdown.slice(0,12000),body:n.body.slice(0,12000),truncated:n.markdown.length>12000});
      const selected=[...explicit,...relatedNotes(input,notes.filter(n=>this.assessable(n)))].filter((n,i,all)=>n.path!==current?.path&&all.findIndex(x=>x.path===n.path)===i).slice(0,5);
      const id=randomUUID(),a:Assessment={id,actor,at:new Date().toISOString(),input,fingerprint,workId:'',status:'assessing',context:{current:current?bounded(current):undefined,related:selected.map(bounded)}};
      this.db.exec('BEGIN');try{
        const job=this.work.enqueue('assessment:'+id,fingerprint,input.path,'assessment','Awaiting agent decision',undefined,id);a.workId=job.id;this.work.claim(job.id,actor);
        this.db.prepare('INSERT INTO assessments(id,idem,fingerprint,payload) VALUES(?,?,?,?)').run(id,input.idempotencyKey,fingerprint,JSON.stringify(a));this.bind(id,input.path);this.db.exec('COMMIT');
      }catch(e){this.db.exec('ROLLBACK');throw e;}evaluate=true;return a;
    });
    if(evaluate){
      try{if(!this.writeAssessor)throw Error('Unavailable');const result=await this.writeAssessor(input,assessment.context.current,assessment.context.related);Object.assign(assessment,result,{status:'assessed'});}
      catch{assessment.status='unavailable';assessment.error='Assessment unavailable; inspect sources before continuing or explicitly retry with a new key';}
      await this.exclusive(async()=>{this.db.prepare('UPDATE assessments SET payload=? WHERE id=?').run(JSON.stringify(assessment),assessment.id);});
    }
    return this.exclusive(async()=>{const a=this.assessmentRecord(assessment.id)!,job=this.work.get(a.workId);return{assessment:a,workId:a.workId,...(job?.status==='claimed'&&job.owner===actor&&(job.leaseUntil||0)>Date.now()?{claimToken:job.claimToken}:{})};});
  }
  operation(id:string):Promise<Operation|undefined>{return this.exclusive(async()=>{
    const op=this.operationRecord(id);if(!op||!this.readableOperation(op))return;
    if(op.status==='pending'&&!this.principal)await this.scan();
    const view=this.operationView(this.operationRecord(id)!);
    const filingResult=this.filingResult(id);
    return filingResult?{...view,filingResult}:view;
  });}
  private statusFrom(notes:Note[]){return {version:2,writeMode:this.writeMode,allowPrivateSynthesis:this.allowPrivateSynthesis,privateScopes:this.allowPrivateSynthesis&&!this.intakePolicy?this.privateScopes:[],allowPrivatePersonalStorage:this.allowPrivatePersonalStorage,notes:notes.length,autoAccept:[...this.accept],folders:[...new Set(notes.map(n=>dirname(n.path)).filter(p=>p!=='.'))].sort().slice(0,200),work:this.db.prepare('SELECT status,COUNT(*) AS count FROM work GROUP BY status').all(),sync:this.syncStatus,lastSync:this.lastSync,search:'SQLite FTS5 + Jev evidence review',index:{parsedThisRefresh:this.index.lastReadCount},claimSeconds:300,guide:'brain://guide',policy:'brain://policy'};}
  async status(){
    if(this.principal)return this.exclusive(async()=>{
      const notes=(await this.index.refresh()).filter(n=>this.readable(n));
      const status=this.statusFrom(notes);
      return this.hasGovernedRecords?{...status,work:[],index:{parsedThisRefresh:0}}:{...status,...this.searchCheckView(notes)};
    });
    await this.syncReady;if(this.syncView)return this.syncView.status;return this.exclusive(async()=>this.statusFrom(await this.scan()));}
  policy(){return this.exclusive(async()=>{
    if(this.principal&&this.intakePolicy)return 'Only approved source and scope grants are available on this client. Keep excluded content at origin.';
    const parts:string[]=[];for(const path of ['BRAIN.md','AGENTS.md','CONTEXT.md','PARA.md']){const text=await readOptional(await safePath(this.vault,path));if(text!==null){if(Buffer.byteLength(text)>65536)throw Error('Policy is too large; inspect its file directly');parts.push('# '+path+'\n\n'+text);}}return parts.join('\n\n')||'No vault-specific policy files are present. Follow brain://guide and the owner-authorized scope.';});}
  private visibleNote(n:Note){
    if(!this.principal)return n;
    const visible=(paths:string[]|undefined)=>paths?.filter(path=>{
      if(isManagedMemory(path))return false;
      if(!this.hasGovernedRecords)return true;
      const row=this.db.prepare('SELECT payload FROM note_index WHERE path=?').get(path);
      return !!row&&this.readable(JSON.parse(String(row.payload)));
    });
    return {...n,links:visible(n.links)!,replaces:visible(n.replaces),replacedBy:visible(n.replacedBy),updates:visible(n.updates),updatedBy:visible(n.updatedBy)};
  }
  search(query:string,limit=12,category?:MemoryCategory,alternatives:string[]=[]):Promise<SearchHit[]>{return this.exclusive(async()=>{
    await this.index.refresh();
    return this.localHits([query,...alternatives],Math.min(20,Math.max(1,limit)),category);
  });}
  private localHits(phrasings:string[],limit:number,category?:MemoryCategory,skip?:Set<string>):SearchHit[]{
    const ranked=this.index.rank(phrasings,{category,allow:n=>this.readable(n)}).filter(r=>!skip?.has(r.note.path)).slice(0,limit);
    return this.index.present(ranked,phrasings,1500).map(({relations,replaces,replacedBy,updates,updatedBy,...hit})=>({...hit,links:this.visibleNote(hit).links}));
  }
  // Private notes never leave the server, so they come back as local matches
  // beside the reviewed evidence. When the best match is private, the question
  // is most likely about private context and stays on the server as well.
  recall(query:string,category?:MemoryCategory,alternatives:string[]=[]):Promise<RecallResult>{return this.exclusive(async()=>{
    z.string().trim().min(1).max(1000).parse(query);if(category)z.enum(categories).parse(category);
    await this.index.refresh();
    const phrasings=[query,...alternatives];
    // Other phrasings can only keep more on the server, never send more out.
    const top=(asked:string[])=>this.index.rank(asked,{category,allow:n=>this.readable(n)})[0]?.note;
    const best=top(phrasings),staysLocal=[best,alternatives.length?top([query]):best].some(n=>n&&!this.assessable(n));
    const selected=!best||staysLocal||hasProhibitedMaterial(query)?[]:this.index.rank(phrasings,{category,assessmentOnly:true}).map(r=>r.note).filter(n=>this.assessable(n)).slice(0,8).map(n=>this.visibleNote(n));
    const withLocal=(result:RecallResult):RecallResult=>{
      const local=this.localHits(phrasings,5,category,result.status==='assessed'?new Set(selected.map(n=>n.path)):undefined);
      const warning=[result.warning,alternatives.length?undefined:rephraseHint(this.localHits(phrasings,1,category)),local.length?'The local matches were not reviewed. Inspect the relevant ones before answering, and prefer the notes listed under newer.':undefined].filter(Boolean).join(' ');
      return {...result,local,...(warning?{warning}:{})};
    };
    if(best&&!selected.length)return withLocal({notes:[],evidence:[],conflicts:[],excluded:0,status:'local',search:'Local search; nothing was sent for outside review'});
    const key=revision(JSON.stringify([this.principal,query,category,selected.map(n=>[n.path,n.revision])]));
    const cached=this.recallCache.get(key);if(cached&&Date.now()-cached.at<600000)return withLocal(cached.result);
    const unavailable:RecallResult={notes:[],evidence:[],conflicts:[],excluded:0,status:'unavailable',search:'Keyword shortlist; Jev unavailable',warning:'No assessed evidence is available. Use keyword search and inspect sources before answering.'};
    if(!this.recallJudge)return withLocal(unavailable);
    const hits:RecallHit[]=[];
    try{
      for(let i=0;i<selected.length;i+=4){const batch=await Promise.allSettled(selected.slice(i,i+4).map(async note=>({note:{...note,body:note.body.slice(0,Math.max(0,12000-(note.markdown.length-note.body.length))),markdown:note.markdown.slice(0,12000)},assessment:await this.recallJudge!(query,note,selected)})));for(const r of batch){if(r.status==='rejected')throw Error('Assessment failed');hits.push(r.value);}}
    }catch{return withLocal(unavailable);}
    const evidence=hits.filter(h=>h.assessment.route==='evidence').sort((a,b)=>b.assessment.probabilities.evidence*b.assessment.probabilities.relevant-a.assessment.probabilities.evidence*a.assessment.probabilities.relevant);
    const conflicts=hits.filter(h=>h.assessment.route==='conflict');
    const result:RecallResult={notes:evidence.map(h=>h.note),evidence,conflicts,excluded:hits.length-evidence.length-conflicts.length,status:'assessed',search:'Keyword shortlist + Jev evidence review',...(conflicts.length?{warning:'Conflicting evidence found. Address these conflicts and preserve dates/scope before answering.'}:{})};
    if(this.recallCache.size>=100)this.recallCache.delete(this.recallCache.keys().next().value!);this.recallCache.set(key,{at:Date.now(),result});return withLocal(result);
  });}
  // Teaches search from a miss: the question, as first asked, leads to
  // the note that answered it and joins the nightly check.
  learnSearch(raw:z.input<typeof learnSearchSchema>,actor:string){return this.exclusive(async()=>{
    const {question,path,forget}=learnSearchSchema.parse(raw);
    if(this.intakePolicy||hasProhibitedMaterial(question))throw new RetentionDenied();
    const notes=await this.index.refresh(),lessons=this.index.lessons;
    if(forget){
      const known=lessons.find(question),taught=known&&notes.find(n=>n.path===known.path);
      const forgotten=!!known&&(!taught||this.readable(taught))&&lessons.forget(known.question);
      if(forgotten)await this.index.refresh();
      return {status:forgotten?'forgotten':'unknown'};
    }
    const note=notes.find(n=>n.path===path);
    if(!note||!this.readable(note))throw Error('Note not found');
    if(note.folder==='system'||note.index)throw Error('Teach the note that holds the answer, not a navigation or system page');
    const before=this.lessonRank(question,note.path);
    lessons.teach(question,note.path,actor);await this.index.refresh();
    const newer=this.index.rank([question],{allow:n=>this.readable(n)}).find(r=>r.note.path===path)?.newer??[];
    return {status:'learned',before,now:this.lessonRank(question,note.path),...(newer.length?{warning:'A newer note updates this one: '+newer.map(n=>n.path).join(', ')+'. Teach that note if it holds the current answer.'}:{})};
  });}
  // What the owner may want to close, merge or settle. Reads notes, calls no
  // model and changes nothing.
  cleanupList(raw:z.input<typeof cleanupListSchema>={},now=new Date()){return this.exclusive(async()=>{
    const {limit,kind}=cleanupListSchema.parse(raw),items=await this.cleanupNow(now),kept=this.cleanup.kept();
    const open=items.filter(i=>!kept.has(i.id)),chosen=open.filter(i=>!kind||i.kind===kind);
    return {day:localDay(now),total:open.length,counts:Object.fromEntries(cleanupKinds.map(k=>[k,open.filter(i=>i.kind===k).length])),
      kept:items.length-open.length,items:chosen.slice(0,limit),more:Math.max(0,chosen.length-limit)};
  });}
  // Remembers that the owner wants an entry left alone, or lists it again.
  cleanupKeep(raw:z.input<typeof cleanupKeepSchema>,actor:string,now=new Date()){return this.exclusive(async()=>{
    const {id,keep}=cleanupKeepSchema.parse(raw),item=(await this.cleanupNow(now)).find(i=>i.id===id);
    if(!item)throw Error('That entry is not on the list. Call cleanup_list again.');
    if(keep)this.cleanup.keep(item,actor);else this.cleanup.release(id);
    return {status:keep?'kept':'listed',path:item.path};
  });}
  private async cleanupNow(now:Date){
    if(this.intakePolicy)throw new RetentionDenied();
    return cleanupItems((await this.index.refresh()).filter(n=>this.readable(n)),localDay(now));
  }
  // Position of the taught note for a question, or null outside the first twenty.
  private lessonRank(question:string,path:string,plain=false):number|null{
    const at=this.index.rank([question],{plain}).slice(0,20).findIndex(r=>r.note.path===path);
    return at<0?null:at+1;
  }
  // Asks every taught question again, with and without what was taught. Runs on
  // the server without a model; each question takes its own turn in the queue.
  async checkSearch(day:string,signal?:AbortSignal):Promise<SearchCheck|undefined>{
    if(this.closed||this.lastSearchCheck()?.day===day||!this.index.lessons.all().length)return;
    const at=new Date().toISOString(),totals={first:0,topFive:0},without={first:0,topFive:0};let questions=0;
    const count=(sum:typeof totals,rank:number|null)=>{if(rank===1)sum.first++;if(rank!==null&&rank<=5)sum.topFive++;};
    const present=await this.exclusive(async()=>new Set((await this.index.refresh()).map(n=>n.path)));
    for(const lesson of this.index.lessons.all()){
      if(signal?.aborted)return;
      if(!present.has(lesson.path))continue;
      await this.exclusive(async()=>{
        const rank=this.lessonRank(lesson.question,lesson.path),plain=this.lessonRank(lesson.question,lesson.path,true);
        this.index.lessons.record(lesson.id,rank,plain,at);count(totals,rank);count(without,plain);questions++;
      });
      await new Promise(resolve=>setImmediate(resolve));
    }
    const check:SearchCheck={at,questions,...totals,withoutLessons:without};
    this.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run('searchCheck',JSON.stringify({day,...check}));
    return check;
  }
  private lastSearchCheck():(SearchCheck&{day:string})|undefined{
    const row=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('searchCheck');
    return row&&JSON.parse(String(row.value));
  }
  // What the last check found, with the questions that still miss.
  private searchCheckView(notes:Note[]){
    const last=this.lastSearchCheck();if(!last)return {};
    const {day,...check}=last,byPath=new Map(notes.map(n=>[n.path,n]));
    const missed=this.index.lessons.all().filter(l=>l.checked===check.at&&(l.rank===null||l.rank>5)&&byPath.has(l.path)&&this.readable(byPath.get(l.path)!))
      .slice(0,10).map(l=>({question:l.question,path:l.path,rank:l.rank}));
    return {searchCheck:{...check,missed}};
  }
  suggestConnections(path:string):Promise<Connection[]>{return this.exclusive(async()=>{
    await safePath(this.vault,path,true);if(!this.connectionJudge)throw Error('Jev is not configured');
    const notes=await this.scan(),source=notes.find(n=>n.path===path);if(!source)throw Error('Page not found');if(!this.assessable(source))throw Error('This note is excluded from external assessment');
    const eligible=this.index.search(source.title+' '+source.body,64,undefined,true).filter(n=>this.assessable(n)&&n.path!==path&&!source.links.includes(n.path)&&!n.links.includes(path)&&!/[%\[\]#|\r\n]/.test(n.path));
    const candidates=relatedNotes({path,markdown:source.markdown,sources:[],expectedRevision:source.revision,idempotencyKey:''},eligible);
    for(const target of candidates){
      try{await safePath(this.vault,target.path,true);}catch{continue;}
      const id=revision(JSON.stringify([questionVersion,source.path,source.revision,target.path,target.revision]));
      if(this.connections().some(c=>c.id===id))continue;
      const assessment=await this.connectionJudge(source,target);
      this.saveConnection({id,source:path,target:target.path,sourceRevision:source.revision,targetRevision:target.revision,status:assessment.useful?'proposed':'dismissed',assessment});
    }
    const visible=new Set((await this.scan()).filter(n=>this.readable(n)).map(n=>n.path));
    return this.connections().filter(c=>c.source===path&&c.status==='proposed'&&visible.has(c.source)&&visible.has(c.target));
  });}
  reviewConnection(id:string,action:'accept'|'dismiss',actor='Owner'):Promise<Connection>{return this.exclusive(async()=>{
    z.string().min(1).max(128).parse(id);z.enum(['accept','dismiss']).parse(action);
    const notes=await this.scan(),c=this.connections().find(c=>c.id===id);if(!c)throw Error('Suggestion not found');
    const endpoints=notes.filter(n=>n.path===c.source||n.path===c.target);
    if(endpoints.some(n=>!this.readable(n))||(this.intakePolicy&&endpoints.length!==2))throw new RetentionDenied();
    if(this.intakePolicy&&endpoints.length===2&&!this.sameBoundary(endpoints[0],endpoints[1]))throw new RetentionDenied();
    if((action==='accept'||this.intakePolicy)&&c.status==='proposed')for(const n of endpoints){
      const origin=this.originForNote(n);
      this.assertStorage(n,origin?.sources??[{title:'Reviewed connection',uri:'urn:brain:connection:'+c.id,observedAt:''}],this.principal,!isCaptureInbox(n.path));
    }
    if(c.operationId){const previous=this.operationRecord(c.operationId);if(previous?.status==='applied'){c.status='accepted';this.saveConnection(c);return c;}}
    if(c.status!=='proposed')return c;
    if(action==='accept'&&this.writeMode==='inbox-first'&&!isCaptureInbox(c.source))throw Error('Stage permanent connection edits in 00 Inbox/ before promoting');
    c.reviewedBy=actor;c.reviewedAt=new Date().toISOString();
    if(action==='dismiss'){c.status='dismissed';this.saveConnection(c);return c;}
    const source=notes.find(n=>n.path===c.source)!,target=notes.find(n=>n.path===c.target)!;
    if(this.inboxOwner(source.path,source.revision)?.filingIntent==='auto')throw Error('Service owns automatic filing');
    const path=await safePath(this.vault,source.path,true);await safePath(this.vault,target.path,true);
    // Recheck both files after review; a suggestion never authorizes overwriting a later edit.
    if(revision(await readFile(path,'utf8'))!==c.sourceRevision||revision(await readFile(await safePath(this.vault,target.path),'utf8'))!==c.targetRevision){c.status='stale';this.saveConnection(c);return c;}
    if(/[%\[\]#|\r\n]/.test(target.path))throw Error('Target cannot be represented as a wiki link');
    const op:Operation={id:randomUUID(),path:source.path,actor:actor+' · connection review',at:new Date().toISOString(),status:'needs_attention',reason:'Reviewed connection',category:source.category,before:source.markdown,proposed:source.markdown+connectionMarkdown(source.path,target.path),sources:this.intakePolicy?[...this.originForNote(source)!.sources,...this.originForNote(target)!.sources]:[{title:'Reviewed link to '+target.title,uri:'urn:brain:connection:'+c.id,observedAt:new Date().toISOString()}]};
    c.operationId=op.id;this.saveConnection(c);
    await this.apply(op,path,c.sourceRevision,()=>{this.save(op);return op;});
    c.status=op.status==='applied'?'accepted':'stale';this.saveConnection(c);return c;
  });}
  private canAccessWork(job:WorkItem,notes:Note[],write=false){
    if(isManagedMemory(job.path)||notes.some(n=>n.path===job.path&&managedNote(n)))return false;
    if(job.operationId){
      const op=this.operationRecord(job.operationId);
      if(!op||!this.readableOperation(op)||(job.kind==='proposal'&&!this.reviewable(op)))return false;
      if(write&&this.intakePolicy)this.assertOperation(op,this.principal);
      return true;
    }
    if(job.assessmentId){
      const a=this.assessmentRecord(job.assessmentId);
      if(!a||!this.readableAssessment(a))return false;
      if(write&&this.intakePolicy)this.assertCandidate(a.input,a.input.intent==='promote');
      return true;
    }
    if(!this.principal||!this.hasGovernedRecords)return true;
    const note=notes.find(n=>n.path===job.path&&n.revision===job.revision);
    if(!note||!this.readable(note))return false;
    if(write&&this.intakePolicy)this.assertStorage(note,this.originForNote(note)?.sources??[],this.principal);
    return true;
  }
  listWork(options:Parameters<WorkQueue['list']>[0]={}){return this.exclusive(async()=>{
    const notes=await (this.principal?this.index.refresh():this.scan());
    const limit=Math.min(20,Math.max(1,options.limit||20)),offset=options.offset??0;
    const items:WorkItem[]=[];
    for(let skip=0;items.length<offset+limit;skip+=20){
      const page=this.work.list({...options,limit:20,offset:skip});
      items.push(...page.filter(job=>this.canAccessWork(job,notes)));
      if(page.length<20)break;
    }
    return items.slice(offset,offset+limit).map(job=>{
      if(job.kind!=='inbox')return job;
      const owner=this.inboxOwner(job.path,job.revision);
      const filingResult=this.filingResult(owner?.operationId??job.id)??this.filingResult(job.id);
      return {...job,...owner,...(filingResult?{filingResult}:{})};
    });
  });}
  claimWork(id:string,actor:string){return this.exclusive(async()=>{
    const job=this.work.get(id);
    if(!job||!this.canAccessWork(job,await this.index.refresh(),true))throw Error('Work is no longer available');
    await this.scan();
    if(job.kind==='inbox'&&this.inboxOwner(job.path,job.revision)?.filingIntent==='auto')throw Error('Service owns automatic filing');
    return this.work.claim(id,actor);
  });}
  finishWork(input:{id:string;claimToken:string;outcome:'done'|'deferred';reason:string;operationId?:string;retryAt?:number},actor:string){return this.exclusive(async()=>{
    if(hasProhibitedMaterial(input.reason))throw new RetentionDenied();
    const item=this.work.require(input.id,actor,input.claimToken);
    if(!this.canAccessWork(item,await this.index.refresh(),true))throw new RetentionDenied();
    await this.scan();const job=this.work.require(input.id,actor,input.claimToken);
    if(job.assessmentId){
      const a=this.assessmentRecord(job.assessmentId)!;if(a.status==='assessing')throw Error('Assessment is still running');
      if(input.operationId)throw Error('Assessment writes finish their own work; inspect the applied operation');
      if(input.outcome==='done'){
        this.db.exec('SAVEPOINT finish_assessment');try{
          this.db.prepare('UPDATE assessments SET progress=? WHERE id=?').run(JSON.stringify({...a.progress,resolution:{actor,at:new Date().toISOString(),reason:input.reason}}),a.id);
          const finished=this.work.finish(input.id,actor,input.claimToken,input.outcome,input.reason,input.retryAt);this.db.exec('RELEASE finish_assessment');return finished;
        }catch(e){this.db.exec('ROLLBACK TO finish_assessment; RELEASE finish_assessment');throw e;}
      }
    }
    if(input.operationId){if(input.outcome!=='done')throw Error('An applied result must finish the work');const op=this.operationRecord(input.operationId);if(!op||!this.readableOperation(op)||!['applied','duplicate'].includes(op.status)||(op.path!==job.path&&op.promotion?.sourcePath!==job.path))throw Error('Result must be an applied operation for this work item');
      if(job.operationId){const original=this.operationRecord(job.operationId);if(original){original.resolution={actor,at:new Date().toISOString(),reason:input.reason,operationId:op.id};this.save(original);}}
    }
    return this.work.finish(input.id,actor,input.claimToken,input.outcome,input.reason,input.retryAt);
  });}
  reviewMemory(input:{id:string;action:'accept'|'dismiss';reason:string;claimToken?:string;idempotencyKey?:string},actor:string,owner=false):Promise<Operation>{return this.exclusive(async()=>{
    await this.scan();const original=this.operationRecord(input.id);if(!original)throw Error('Proposal not found');
    const principal=this.principal??(owner?this.origin(original.id):undefined);
    if(!this.retainable(original)||!this.readableOperation(original)||hasProhibitedMaterial(input.reason))throw new RetentionDenied();
    this.assertOperation(original,principal);
    if(original.resolution){
      const result=original.resolution.operationId?this.operationRecord(original.resolution.operationId)!:original;
      if(!this.readableOperation(result))throw new RetentionDenied();
      return result;
    }
    if(original.status!=='needs_attention'||original.promotion||original.undo||original.assessment?.role==='primary')throw Error('This operation cannot be approved as a memory; resume its assessment or undo when linked');
    const job=this.work.active('operation:'+original.id);
    const guard=()=>{if(!owner){if(!job)throw Error('Proposal is not actionable');this.work.require(job.id,actor,input.claimToken);}};guard();
    if(input.action==='dismiss'){
      original.resolution={actor,at:new Date().toISOString(),reason:input.reason};this.save(original);if(job)this.work.resolve(job,'done',input.reason);return original;
    }
    const {idempotencyKey}=input;if(!idempotencyKey)throw Error('An idempotency key is required');
    if(this.writeMode==='inbox-first'&&!isCaptureInbox(original.path))throw Error('Stage permanent changes in 00 Inbox/ before promoting');
    const save=()=>this.rememberUnlocked({path:original.path,markdown:original.proposed,sources:original.sources,expectedRevision:original.expectedRevision!==undefined?original.expectedRevision:(original.before===null?null:revision(original.before)),idempotencyKey},actor,guard);
    const result=await (principal?this.asPrincipal(principal,save):save());
    guard();original.resolution={actor,at:new Date().toISOString(),reason:input.reason,operationId:result.id};this.save(original);if(job)this.work.resolve(job,'done','Reviewed; see operation '+result.id);return result;
  });}
  // Corrects a filed note in place. The service, not the caller, renders the
  // result, so labels, sources and untouched text cannot change by accident.
  updateMemory(raw:z.input<typeof updateMemorySchema>,actor:string):Promise<Operation>{return this.exclusive(async()=>{
    const input=updateMemorySchema.parse(raw),fingerprint=revision(JSON.stringify(input));
    if(this.intakePolicy||hasProhibitedMaterial(input.reason)||hasProhibitedMaterial(input.idempotencyKey)||isManagedMemory(input.path))throw new RetentionDenied();
    const target=await safePath(this.vault,input.path,true);
    if(isCaptureInbox(input.path))throw Error('This note is still waiting to be filed. Save a new note that opens with "Updates [[note name]]" instead');
    if(!['projects','areas','resources'].includes(folderFor(input.path)))throw Error('Only notes in Projects, Areas or Resources can be updated');
    const existing=this.db.prepare('SELECT payload,fingerprint FROM operations WHERE idem=?').get(input.idempotencyKey);
    if(existing){
      if(existing.fingerprint!==fingerprint)throw Error('Idempotency key reused with different content');
      const op:Operation=JSON.parse(String(existing.payload));this.assertRetry(op);
      if(op.status==='pending')await this.scan();
      return this.operationRecord(op.id)!;
    }
    const notes=await this.scan(),current=notes.find(n=>n.path===input.path);
    if(!current||!this.readable(current))throw Error('Note not found');
    if(current.revision!==input.expectedRevision)throw Error('The note changed since you read it. Inspect it again and resubmit');
    if(!this.accept.has('update'))throw Error('Updates are not enabled');
    if(this.filingUnfinished(input.path))throw Error('Filing of this note is still finishing. Try again after the next filing run');
    const newer=input.supersededBy===undefined?undefined:notes.find(n=>n.path===input.supersededBy);
    if(input.supersededBy!==undefined&&(!newer||newer.path===input.path||!this.readable(newer)||/[%\[\]#|\r\n"\\]/.test(newer.path)))throw Error('supersededBy must be another existing note');
    const now=new Date().toISOString();
    const markdown=correctedMarkdown(current,{edits:input.edits,newer:newer?.path,reason:input.reason,source:input.sources[0],at:new Date(now)});
    const proposed=this.assertCandidate({path:input.path,markdown,sources:input.sources,expectedRevision:input.expectedRevision,idempotencyKey:input.idempotencyKey},true);
    if(Buffer.byteLength(markdown)>131072)throw Error('Note exceeds 128 KiB');
    this.assertTransition(current,proposed,input.sources,true);
    if(undoLinkChanges(notes,[{path:input.path,before:current.markdown,after:markdown}]).length)throw Error('This edit would break links from other notes. Keep the title those links use');
    const op:Operation={id:randomUUID(),path:input.path,actor,at:now,status:'needs_attention',reason:'Update retained',category:proposed.category||current.category,before:current.markdown,proposed:markdown,sources:input.sources,expectedRevision:input.expectedRevision};
    return this.apply(op,target,input.expectedRevision,()=>{this.save(op,input.idempotencyKey,fingerprint);return op;});
  });}
  // Changes a filed note's sensitivity between normal and internal, and nothing
  // else: the service rewrites only the label line, so no other edit can move
  // a label, and the change is an ordinary journaled write that undo_memory
  // reverses. Scope, portability and the client-data flag stay locked.
  relabelMemory(raw:z.input<typeof relabelMemorySchema>,actor:string):Promise<Operation>{return this.exclusive(async()=>{
    const input=relabelMemorySchema.parse(raw),fingerprint=revision(JSON.stringify(input));
    if(this.intakePolicy||hasProhibitedMaterial(input.reason)||hasProhibitedMaterial(input.idempotencyKey)||isManagedMemory(input.path))throw new RetentionDenied();
    if(!this.relabelOwner||this.principal?.userId!==this.relabelOwner)throw Error('Only the Brain owner can change a note\'s label');
    const target=await safePath(this.vault,input.path,true);
    if(isCaptureInbox(input.path)||!['projects','areas','resources'].includes(folderFor(input.path)))throw Error('Only notes in Projects, Areas or Resources can change label');
    const existing=this.db.prepare('SELECT payload,fingerprint FROM operations WHERE idem=?').get(input.idempotencyKey);
    if(existing){
      if(existing.fingerprint!==fingerprint)throw Error('Idempotency key reused with different content');
      const op:Operation=JSON.parse(String(existing.payload));this.assertRetry(op);
      if(op.status==='pending')await this.scan();
      return this.operationRecord(op.id)!;
    }
    const notes=await this.scan(),current=notes.find(n=>n.path===input.path);
    if(!current||!this.readable(current))throw Error('Note not found');
    if(current.revision!==input.expectedRevision)throw Error('The note changed since you read it. Inspect it again and resubmit');
    if(!this.accept.has('update'))throw Error('Updates are not enabled');
    if(this.filingUnfinished(input.path))throw Error('Filing of this note is still finishing. Try again after the next filing run');
    const from=current.privacy?.sensitivity;
    if(!current.privacy||current.invalidPrivacy||!(swappable as readonly string[]).includes(from??''))
      throw Error('Only normal and internal labels can change; private and high labels stay as they are');
    if(from===input.sensitivity)throw Error('The note already has that label');
    const header=current.markdown.slice(0,current.markdown.length-current.body.length);
    const lines=header.split(/(?<=\n)/),at=lines.flatMap((l,i)=>/^sensitivity:[ \t]*(?:normal|internal)[ \t]*\r?\n?$/.test(l)?[i]:[]);
    if(!header.startsWith('---')||at.length!==1)throw Error('The note needs exactly one sensitivity line in its front matter');
    lines[at[0]]=lines[at[0]].replace(/(normal|internal)/,input.sensitivity);
    const markdown=lines.join('')+current.body;
    const proposed=this.assertCandidate({path:input.path,markdown,sources:input.sources,expectedRevision:input.expectedRevision,idempotencyKey:input.idempotencyKey},true);
    const {sensitivity:_a,...kept}=current.privacy,{sensitivity:_b,...next}=proposed.privacy??{sensitivity:''};
    if(proposed.invalidPrivacy||proposed.privacy?.sensitivity!==input.sensitivity||JSON.stringify(kept)!==JSON.stringify(next))throw new RetentionDenied();
    this.assertStorage(current,input.sources,this.principal,true);
    // A normal note must not name stricter notes, or a reader of normal notes
    // learns those names. Links into this note need no change either way.
    if(input.sensitivity==='normal'){
      const stricter=this.stricterNamed(notes,current.path,current.markdown);
      if(stricter.length)throw Error('This note links '+stricter.length+' note(s) that are not normal, such as '+stricter[0]+'. Remove those links first');
    }
    if(undoLinkChanges(notes,[{path:input.path,before:current.markdown,after:markdown}]).length)throw Error('This change would break links from other notes');
    const op:Operation={id:randomUUID(),path:input.path,actor,at:new Date().toISOString(),status:'needs_attention',
      reason:'Label change requested',relabel:{from:from!,to:input.sensitivity,reason:input.reason},category:proposed.category||current.category,
      before:current.markdown,proposed:markdown,sources:input.sources,expectedRevision:input.expectedRevision};
    return this.apply(op,target,input.expectedRevision,()=>{this.save(op,input.idempotencyKey,fingerprint);return op;});
  });}
  // Notes named anywhere in this text, front matter included (supersedes,
  // superseded_by, parent), whose label is not normal.
  private stricterNamed(notes:Note[],path:string,markdown:string){
    const resolve=createNoteResolver(notes);
    const named=new Set(rawLinks(markdown).map(raw=>resolve(path,raw)).filter((p):p is string=>!!p&&p!==path));
    return [...named].filter(p=>{const n=notes.find(x=>x.path===p);return !!n&&n.privacy?.sensitivity!=='normal';});
  }
  private filingUnfinished(path:string){
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox_filing'").get())return false;
    return !!this.db.prepare("SELECT 1 FROM inbox_filing WHERE plan IS NOT NULL AND json_extract(plan,'$.target')=?").get(path);
  }
  remember(raw:RememberInput,actor:string):Promise<Operation>{return this.exclusive(()=>this.rememberUnlocked(raw,actor));}
  undoMemory(raw:z.infer<typeof undoMemorySchema>,actor:string):Promise<Operation>{return this.exclusive(async()=>{
    const input=undoMemorySchema.parse(raw),fingerprint=revision(JSON.stringify(input));
    if(hasProhibitedMaterial(input.reason)||hasProhibitedMaterial(input.idempotencyKey))throw new RetentionDenied();
    const original=this.operationRecord(input.operationId);if(!original)throw Error('Operation not found');
    const principal=this.principal??this.origin(original.id);
    if(!this.readableOperation(original)||!this.retainable(original))throw new RetentionDenied();
    this.assertOperation(original,principal);
    const existing=this.db.prepare('SELECT payload,fingerprint FROM operations WHERE idem=?').get(input.idempotencyKey);
    if(existing&&existing.fingerprint!==fingerprint)throw Error('Idempotency key reused with different content');
    const notes=await this.scan();
    for(const current of notes.filter(n=>n.path===original.path||n.path===original.promotion?.sourcePath)){
      this.assertStorage(current,original.sources,principal,!!original.promotion||!isCaptureInbox(current.path));
      // After a label change, the note may already carry its earlier label
      // again (a finished undo being retried), which is just as authorized.
      if(!this.sameBoundary(current,parseNote(original.path,original.proposed,''))&&
        !(original.relabel&&original.before!==null&&this.sameBoundary(current,parseNote(original.path,original.before,''))))throw new RetentionDenied();
    }
    const completed=this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.undo.operationId')=? AND json_extract(payload,'$.status')='applied' LIMIT 1").get(original.id);
    if(completed)return JSON.parse(completed.payload as string);
    const active=this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.undo.operationId')=? AND json_extract(payload,'$.undo.started')=1 AND json_extract(payload,'$.status') IN ('pending','needs_attention') LIMIT 1").get(original.id);
    if(active&&(!existing||JSON.parse(existing.payload as string).id!==JSON.parse(active.payload as string).id))throw Error('Undo already journaled; inspect it and retry its original idempotency key');
    const op:Operation=existing?this.operationRecord(JSON.parse(existing.payload as string).id)!:{id:randomUUID(),path:original.path,actor,at:new Date().toISOString(),status:'needs_attention',reason:'Undo requested',before:original.proposed,proposed:(original.promotion?original.promotion.destinationBefore:original.before)??'',sources:[{title:'Undo of recorded operation',uri:'urn:brain:operation:'+original.id,observedAt:new Date().toISOString()}],expectedRevision:input.expectedRevision,undo:{operationId:original.id,files:original.promotion?[{path:original.promotion.sourcePath,before:null,after:original.before},{path:original.path,before:original.proposed,after:original.promotion.destinationBefore??null}]:[{path:original.path,before:original.proposed,after:original.before}],reason:input.reason}};
    const finish=()=>{const save=()=>this.save(op,input.idempotencyKey,fingerprint);if(principal)this.asPrincipal(principal,save);else save();return op;};
    if(original.status!=='applied'||original.undo||!original.revision){op.reason='Only an applied write or promotion can be undone';return finish();}
    const scope=original.promotion?'promote':original.before===null?'new':'update';
    if(!this.accept.has(scope)){op.reason='Undo requires enabled '+scope+' writes';return finish();}
    if(input.expectedRevision!==original.revision){op.reason='Undo requires the original resulting revision; later edits must be preserved';return finish();}
    // Undoing a change to internal makes the note normal again, so the same
    // link check as a direct change to normal applies.
    if(original.relabel?.from==='normal'&&original.before!==null&&this.stricterNamed(notes,original.path,original.before).length){
      op.reason='Undo would make this note normal while it links notes that are not normal. Remove those links or change their labels first';return finish();}
    return this.applyUndo(op,notes,finish);
  });}
  private async applyUndo(op:Operation,notes:Note[],finish:()=>Operation):Promise<Operation>{
    const undo=op.undo!,original=this.operationRecord(undo.operationId)!;
    for(const file of undo.files){
      const target=await safePath(this.vault,file.path,true),current=await readOptional(target);
      if(current!==file.before&&(!undo.started||current!==file.after)){op.status='needs_attention';op.reason='Undo would overwrite a later edit or reused path: '+file.path;return finish();}
      for(const text of [file.before,file.after]){
        if(text!==null)this.assertStorage(parseNote(file.path,text,op.at),original.sources,this.origin(op.id)??this.principal??this.origin(original.id),!!original.promotion||!isCaptureInbox(file.path));
      }
    }
    const affected=undoLinkChanges(notes,undo.files,original.promotion?{from:original.path,to:original.promotion.sourcePath,retainsFrom:original.promotion.destinationBefore!==undefined}:undefined);
    if(affected.length){op.status='needs_attention';op.reason='Undo would change resolved links'+(this.principal?'':'; review: '+affected.slice(0,10).join(', '));return finish();}
    undo.started=true;op.status='pending';op.reason='Undo journaled';finish();
    try{
      for(const file of undo.files){
        const target=await safePath(this.vault,file.path,true),current=await readOptional(target);if(current===file.after)continue;
        if(current!==file.before){op.status='needs_attention';op.reason='Page changed during undo: '+file.path;return finish();}
        if(file.after===null){await unlink(target);await syncDirectory(dirname(target));}
        else{
          await mkdir(dirname(target),{recursive:true});await safePath(this.vault,file.path,true);
          if(file.before===null)await createNoteFile(target,file.after);
          else{const temp=target+'.undo-'+randomUUID()+'.tmp';try{await createNoteFile(temp,file.after);await rename(temp,target);await syncDirectory(dirname(target));}finally{await unlink(temp).catch(()=>{});}}
        }
      }
      for(const file of undo.files){this.work.stale('note:'+file.path);if(file.after===null)this.db.prepare('DELETE FROM observed WHERE path=?').run(file.path);else this.markObserved(parseNote(file.path,file.after,op.at));}
      op.status='applied';op.reason='Undo applied to server vault; device sync is separate';const target=undo.files.find(f=>f.path===op.path);op.revision=target?.after===null?undefined:revision(target!.after!);return finish();
    }catch{op.reason='Undo interrupted; inspect this operation to recover its journal';return finish();}
  }
  // The worker uses the same revision, policy, exact-stage and journal checks
  // as MCP. Keep a single serialized writer across the three short local steps.
  async fileOne<T>(fn:(actions:{
    notes:Note[];
    refresh:()=>Promise<Note[]>;
    recover:(id:string,guard:()=>void)=>Promise<void>;
    stage:(input:RememberInput,guard:()=>void,id:string)=>Promise<Operation>;
    move:(input:z.infer<typeof promoteSchema>,guard:()=>void,id:string,refile?:boolean)=>Promise<Operation>;
    connect:(hub:Note,target:string,sources:Source[],key:string,guard:()=>void)=>Promise<Operation>;
    relink:(note:Note,from:string,to:string,sources:Source[],key:string,guard:()=>void,id:string)=>Promise<Operation>;
  })=>Promise<T>):Promise<T>{
    return this.exclusive(async()=>{
      if(this.intakePolicy||this.writeMode!=='inbox-first'||!this.allowPrivateSynthesis)throw new RetentionDenied();
      return fn({
        notes:await this.scan(),refresh:()=>this.scan(),
        recover:async(id,guard)=>{guard();await this.recoverPromotions(await this.index.refresh(),{id,guard});},
        stage:(input,guard,id)=>this.rememberUnlocked(input,'Brain filing',guard,undefined,id),
        move:(input,guard,id,refile)=>this.promoteUnlocked(input,'Brain filing',guard,id,refile),
        connect:(hub,target,sources,idempotencyKey,guard)=>this.rememberUnlocked({
          path:hub.path,markdown:hub.markdown+connectionMarkdown(hub.path,target),
          expectedRevision:hub.revision,sources,idempotencyKey
        },'Brain filing',guard,target),
        relink:async(note,from,to,sources,idempotencyKey,guard,id)=>this.rememberUnlocked({
          path:note.path,markdown:relinkMarkdown(await this.scan(),note,from,to),
          expectedRevision:note.revision,sources,idempotencyKey
        },'Brain filing',guard,undefined,id,{from,to})
      });
    });
  }
  promote(raw:z.infer<typeof promoteSchema>,actor:string):Promise<Operation>{
    return this.exclusive(()=>this.promoteUnlocked(raw,actor));
  }
  // A note this service filed may be moved again by the service only while
  // every applied change since its filing move is the service's own write and
  // the file still matches the last one, so no edit by a person or app moves.
  refilable(path:string,engineSourceId:string,currentRevision:string){
    if(isCaptureInbox(path)||!['projects','areas','resources'].includes(folderFor(path)))return false;
    const ops:Operation[]=this.db.prepare("SELECT payload FROM operations WHERE json_extract(payload,'$.path')=? ORDER BY rowid").all(path).map(r=>JSON.parse(String(r.payload)));
    const start=ops.findLastIndex(op=>op.promotion&&op.status==='applied'&&op.engineSourceId===engineSourceId&&op.actor==='Brain filing');
    if(start<0)return false;
    let last=ops[start].revision;
    for(const op of ops.slice(start+1)){
      if(op.status!=='applied')continue;
      if(op.actor!=='Brain filing'||op.undo||op.promotion||op.before===null||revision(op.before)!==last)return false;
      last=op.revision;
    }
    return last===currentRevision;
  }
  private async promoteUnlocked(raw:z.infer<typeof promoteSchema>,actor:string,check?:()=>void,engineSourceId?:string,refile?:boolean):Promise<Operation>{
    const input=promoteSchema.parse(raw),destination=this.assertCandidate(input,true);
    if(isManagedMemory(input.sourcePath))throw new RetentionDenied();
    if(this.writeMode==='direct'&&input.sources.some(s=>!s.excerpt?.trim()))throw Error('Promotion requires verified source excerpts');
    const fingerprint=revision(JSON.stringify({...input,claimToken:undefined,assessment:input.assessment?{...input.assessment,claimToken:undefined}:undefined}));
    const existing=this.db.prepare('SELECT fingerprint,payload FROM operations WHERE idem=?').get(input.idempotencyKey);
    if(existing){if(existing.fingerprint!==fingerprint)throw Error('Idempotency key reused with different content');const prior:Operation=JSON.parse(existing.payload as string);this.assertRetry(prior);await this.scan();return this.operationRecord(prior.id)!;}
    const refiling=!!refile&&!!engineSourceId&&actor==='Brain filing'&&this.writeMode==='inbox-first'&&input.sourcePath!==input.path;
    if(refile&&!refiling)throw new RetentionDenied();
    if(!refiling&&(this.writeMode==='inbox-first'?!isCaptureInbox(input.sourcePath):folderFor(input.sourcePath)!=='inbox')||!['projects','areas','resources'].includes(folderFor(input.path)))throw Error('Promotion must file an Inbox note into Projects, Areas or Resources');
    const sourcePath=await safePath(this.vault,input.sourcePath,true),target=await safePath(this.vault,input.path,true);
    if(!(await stat(dirname(target))).isDirectory())throw Error('Destination folder must already exist');
    const notes=await this.scan(),source=notes.find(n=>n.path===input.sourcePath);if(!source)throw Error('Inbox source not found');
    if(refiling&&!this.refilable(source.path,engineSourceId!,source.revision))throw new RetentionDenied();
    if(!engineSourceId&&this.inboxOwner(source.path,source.revision)?.filingIntent==='auto')throw Error('Service owns automatic filing');
    const previousText=await readOptional(target);
    const previous=previousText===null?undefined:parseNote(input.path,previousText,'');
    this.assertTransition(source,destination,input.sources,true);
    this.assertTransition(previous,destination,input.sources,true);
    if(previous&&(this.writeMode==='direct'||!input.expectedDestinationRevision))throw Error('Promotion destination already exists; supply its revision for an inbox-first update');
    if(this.writeMode==='direct'&&input.expectedDestinationRevision)throw Error('Destination revisions require inbox-first mode');
    const job=this.work.active('note:'+source.path);
    if((this.writeMode==='direct'||input.claimToken)&&(!job||!input.claimToken))throw Error('Claim the Inbox work item first');
    const assessed=this.useAssessment(input,actor,notes);
    const guard=()=>{check?.();if(job&&input.claimToken)this.work.require(job.id,actor,input.claimToken);assessed.guard();};guard();
    const op:Operation={id:randomUUID(),path:input.path,actor,at:new Date().toISOString(),status:'needs_attention',reason:'Promotion retained',engineSourceId,before:source.markdown,proposed:input.markdown,sources:input.sources,expectedRevision:input.expectedDestinationRevision??null,promotion:{sourcePath:source.path,sourceRevision:input.expectedRevision,destinationBefore:previous?.markdown},assessment:assessed.association};
    const finish=()=>{this.save(op,input.idempotencyKey,fingerprint);return op;};
    if(source.revision!==input.expectedRevision){op.reason='Source revision changed; inspect and claim current work';return finish();}
    if((previous?.revision??null)!==(input.expectedDestinationRevision??null)){op.reason='Destination revision changed; inspect before promoting';return finish();}
    if(this.writeMode==='inbox-first'&&source.markdown!==input.markdown)throw Error('Promotion must use the exact staged Markdown; update the Inbox note first');
    const affected=promotionLinkChanges(notes,source,destination);if(affected.length){op.reason='Promotion would change resolved links'+(this.principal?'':'; review: '+affected.slice(0,10).join(', '));return finish();}
    if(!this.accept.has('promote')){op.reason='Automatic promotion is not enabled';return finish();}
    op.category=destination.category||source.category;
    if(revision(await readFile(sourcePath,'utf8'))!==input.expectedRevision){op.reason='Source changed before promotion';return finish();}guard();
    op.status='pending';op.reason='Promotion journaled';finish();
    try{
      if(previous){
        const temp=target+'.promote-'+randomUUID()+'.tmp';
        try{
          await createNoteFile(temp,input.markdown);
          if(await readOptional(target)!==previous.markdown)throw Error('Destination changed before publishing promotion');
          await rename(temp,target);await syncDirectory(dirname(target));
        }finally{await unlink(temp).catch(()=>{});}
      }else await createNoteFile(target,input.markdown);
      if(revision(await readFile(sourcePath,'utf8'))!==input.expectedRevision)throw Error('Source changed');
      check?.();await unlink(sourcePath);await syncDirectory(dirname(sourcePath));
    }catch{op.reason='Promotion interrupted; inspect both paths to reconcile the journal';return finish();}
    // Completion failures leave the durable pending journal for the next inspection.
    op.status='applied';op.reason='Promoted in server vault; device sync is separate';op.revision=revision(input.markdown);finish();this.recordCategory(op);
    this.db.prepare('DELETE FROM observed WHERE path=?').run(input.sourcePath);this.markObserved(destination);if(previous)this.completeNoteWork(op);if(job)this.work.resolve(job,'done','Promoted to '+input.path);return op;
  }
  private async rememberUnlocked(raw:RememberInput,actor:string,beforeWrite?:()=>void,linkTarget?:string,engineSourceId?:string,relink?:{from:string;to:string}):Promise<Operation>{
    const input=rememberSchema.parse(raw), proposed=this.assertCandidate(input,!isCaptureInbox(input.path));
    if(this.writeMode==='inbox-first'&&!isCaptureInbox(input.path)&&!linkTarget&&!relink)throw Error('Stage permanent changes in 00 Inbox/ before promoting');const target=await safePath(this.vault,input.path,true);const fingerprint=revision(JSON.stringify({...input,assessment:input.assessment?{...input.assessment,claimToken:undefined}:undefined}));
    const existing=this.db.prepare('SELECT payload,fingerprint FROM operations WHERE idem=?').get(input.idempotencyKey);
    if(existing){if(existing.fingerprint!==fingerprint)throw Error('Idempotency key reused with different content');const op:Operation=JSON.parse(existing.payload as string);this.assertRetry(op);if(op.status==='pending'){await this.scan();return this.operationRecord(op.id)!;}return op;}
    const notes=await this.scan();const current=notes.find(n=>n.path===input.path);
    if(!engineSourceId&&current&&this.inboxOwner(current.path,current.revision)?.filingIntent==='auto')throw Error('Service owns automatic filing');
    // A filing move may rewrite links in notes outside the Inbox, and only the
    // links that point at the note being moved.
    if(relink&&(!engineSourceId||!current||isCaptureInbox(input.path)||linkTarget||input.markdown===current.markdown||
      input.markdown!==relinkMarkdown(notes,current,relink.from,relink.to)))throw new RetentionDenied();
    if(linkTarget){
      const destination=notes.find(n=>n.path===linkTarget);
      if(!current||!destination||!this.readable(destination)||dirname(linkTarget)!==dirname(input.path)||
        input.markdown!==current.markdown+connectionMarkdown(input.path,linkTarget))throw new RetentionDenied();
    }
    this.assertTransition(current,proposed,input.sources,!isCaptureInbox(input.path));
    const assessed=this.useAssessment(input,actor,notes);
    const op:Operation={id:randomUUID(),path:input.path,actor,at:new Date().toISOString(),status:'needs_attention',reason:'Proposal retained',engineSourceId,filingIntent:input.filingIntent,before:current?.markdown??null,proposed:input.markdown,sources:input.sources,expectedRevision:input.expectedRevision,assessment:assessed.association};
    const finish=()=>{this.save(op,input.idempotencyKey,fingerprint);if(op.status==='needs_attention'&&!op.engineSourceId&&op.assessment?.role!=='primary'&&op.decision?.outcome!=='not_worth_remembering')this.work.enqueue('operation:'+op.id,fingerprint,op.path,'proposal',op.reason,op.id);return op;};
    if((current?.revision??null)!==input.expectedRevision){op.reason='Revision conflict: inspect the current page and resubmit';return finish();}
    if(current?.markdown===input.markdown){op.status='duplicate';op.revision=current.revision;op.reason='Exact content already present';return finish();}
    const expected=current?'update':'new';if(!this.accept.has(expected)){op.reason='Automatic '+expected+' writes are not enabled';return finish();}
    op.category=proposed.category||current?.category;
    return this.apply(op,target,input.expectedRevision,finish,()=>{beforeWrite?.();assessed.guard();});
  }
  private async apply(op:Operation,target:string,expectedRevision:string|null,finish:()=>Operation,beforeWrite?:()=>void):Promise<Operation>{
    let latest:string|null=null;try{latest=await readFile(target,'utf8')}catch(e:any){if(e.code!=='ENOENT')throw e;}
    if((latest===null?null:revision(latest))!==expectedRevision){op.reason='Page changed before writing; inspect the current page and resubmit';return finish();}
    beforeWrite?.();op.status='pending';op.reason='Write journaled';finish();let temp='';
    try{
      await mkdir(dirname(target),{recursive:true});await safePath(this.vault,op.path,true);temp=target+'.'+randomUUID()+'.tmp';
      const fd=await open(temp,'wx',0o600);try{await fd.writeFile(op.proposed,'utf8');await fd.sync();}finally{await fd.close();}
      await safePath(this.vault,op.path,true);
      const current=await readOptional(target);
      if((current===null?null:revision(current))!==expectedRevision){await unlink(temp);temp='';op.status='needs_attention';op.reason='Page changed while preparing write; inspect and resubmit';return finish();}
      if(expectedRevision===null){await link(temp,target);await unlink(temp);}else await rename(temp,target);
      temp='';await syncDirectory(dirname(target));
    }catch(e){if(temp)await unlink(temp).catch(()=>{});op.reason='Write interrupted; inspect server state to reconcile the journal';return finish();}
    // Do not demote a published write when recording completion fails.
    op.status='applied';op.reason='Applied to server vault; device sync is separate';op.revision=revision(op.proposed);finish();this.recordCategory(op);this.completeNoteWork(op);
    this.db.prepare('INSERT INTO observed VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET revision=excluded.revision,markdown=excluded.markdown').run(op.path,op.revision,op.proposed);
    if(isCaptureInbox(op.path)){
      const note=parseNote(op.path,op.proposed,op.at);
      this.work.enqueue('note:'+op.path,note.revision,op.path,'inbox',note.reviewReason||'Verify sources and filing destination');
    }
    return op;
  }
}
