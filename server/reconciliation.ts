import {createHash} from 'node:crypto';
import {closeSync,copyFileSync,lstatSync,mkdirSync,mkdtempSync,openSync,readdirSync,readFileSync,readSync,realpathSync,rmSync} from 'node:fs';
import {dirname,join,relative,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import type {Assessment,Operation,Source,WorkItem} from '../src/shared.ts';
import {parseNote,revision} from './vault.ts';
import {intakePolicySchema,isManagedMemory} from './policy.ts';

// Offline only. The service operator supplies the trusted owner and a protected
// companion export from the same freeze as protectUpgrade's manifest.
const id=z.string().min(1).refine(s=>s.trim()===s);
const custodySchema=z.object({ownerId:id,grants:intakePolicySchema,
  retryKeyRevision:id,checkpoints:z.array(id)}).strict();
type Custody=z.infer<typeof custodySchema>;
export type Snapshot={db:DatabaseSync;vault:string;custody:Custody};
export type Manifest={snapshot:Snapshot;ownerId:string;snapshotId:string};
type Disposition='mapped'|'verified_duplicate'|'owner_pending'|'access_pending'|'excluded'|'in_progress'|'historical';
type Item={id:string;kind:string;digest:string;disposition:Disposition;detail:string;links:string[];source?:string};
export type MigrationReport={snapshotId:string;total:number;unaccounted:number;holdGroups:number;
  byKind:Record<string,number>;byDisposition:Partial<Record<Disposition,number>>};
export type Reconciliation=MigrationReport&{inserted:number};
const hash=(value:unknown)=>revision(JSON.stringify(value));
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function requireState(ok:unknown):asserts ok{if(!ok)throw Error('RECONCILIATION_MISMATCH');}

function fileDigest(path:string){
  const buffer=Buffer.allocUnsafe(65536),h=createHash('sha256'),fd=openSync(path,'r');
  try{
    let count;
    while((count=readSync(fd,buffer)))h.update(buffer.subarray(0,count));
    return h.digest('hex');
  }finally{closeSync(fd);}
}
function walk(root:string,visit:(name:string)=>void,prefix=''){
  requireState(lstatSync(join(root,prefix)).isDirectory());
  for(const entry of readdirSync(join(root,prefix),{withFileTypes:true}).sort((a,b)=>compare(a.name,b.name))){
    const name=join(prefix,entry.name);
    if(entry.isDirectory())walk(root,visit,name);
    else{
      requireState(entry.isFile());
      visit(name);
    }
  }
}
function collect({db,vault,custody:input}:Snapshot){
  const custody=custodySchema.parse(input),owner=custody.ownerId;
  requireState(!custody.grants.ownerId||custody.grants.ownerId===owner);
  requireState(new Set(custody.checkpoints).size===custody.checkpoints.length);
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
  requireState(tables.has('operations')&&tables.has('work'));
  // Include even empty tables in the logical snapshot, except our own additive mappings.
  function rows(table:string){
    return tables.has(table)?db.prepare('SELECT * FROM '+table).iterate():[];
  }
  const itemId=(table:string,key:unknown)=>hash([owner,table,key]);
  const items=new Map<string,Item>(),holds=new Set<string>();
  const aliases=new Map<string,string>(),files=new Map<string,string>(),sources=new Map<string,string>();
  const sourceId=(list?:Source[])=>list?.length?itemId('source',list.map(s=>[s.uri,s.observedAt]).sort()):undefined;
  const byKind:Record<string,number>={},byDisposition:MigrationReport['byDisposition']={};
  let expected=custody.checkpoints.length;
  function add(table:string,key:unknown,kind:string,digest:string,disposition:Disposition,detail='',links:string[]=[],source?:string){
    const id=itemId(table,key);
    requireState(!items.has(id));
    items.set(id,{id,kind,digest,disposition,detail,links,source});
    byKind[kind]=(byKind[kind]??0)+1;
    byDisposition[disposition]=(byDisposition[disposition]??0)+1;
  }
  for(const marker of custody.checkpoints)add('checkpoint',marker,'checkpoint',hash(marker),'owner_pending');
  for(const row of rows('memory_history'))aliases.set(String(row.path),String(row.id));
  for(const row of rows('note_index')){
    const path=String(row.path);
    if(!aliases.has(path))aliases.set(path,'v_'+itemId('alias',path).slice(0,32));
  }
  walk(vault,path=>{
    if(!/\.md$/i.test(path))return;
    const bytes=readFileSync(join(vault,path));
    files.set(path,digest(bytes));
    const source=sourceId(parseNote(path,bytes.toString('utf8'),'').sources);
    if(source)sources.set(path,source);
    if(!aliases.has(path))aliases.set(path,'v_'+itemId('alias',path).slice(0,32));
  });
  requireState(files.size);
  expected+=aliases.size;
  const stages=new Set<string>();
  const journal=['operations','work','assessments','connections','observed','note_index','intake_origins',
    'memory_entries','memory_keys','memory_targets','note_categories','filing_observations','filing_runs','claude_usage'].filter(name=>tables.has(name));
  for(const table of journal){
    expected+=Number(db.prepare('SELECT COUNT(*) AS n FROM '+table).get()!.n);
    for(const row of rows(table)){
      const fingerprint=hash(row);
      if(table==='operations'){
        const op=JSON.parse(String(row.payload)) as Operation,source=sourceId(op.sources);
        const links=[itemId('file',op.path)];
        if(op.assessment)links.push(itemId('assessments',op.assessment.id));
        for(const previous of [op.undo?.operationId,op.resolution?.operationId])if(previous)links.push(itemId(table,previous));
        let kind='operation',disposition:Disposition='historical',detail='';
        const matches=files.get(op.path)===revision(op.proposed);
        if(op.promotion){
          kind='promotion';
          const original=files.get(op.promotion.sourcePath);
          links.push(itemId('file',op.promotion.sourcePath));
          const before=op.promotion.destinationBefore;
          const intact=files.get(op.path)===(before==null?undefined:revision(before));
          detail=original===op.promotion.sourceRevision?(matches?'both_present':intact?'source_only':'diverged'):
            !original&&matches?'target_only':'diverged';
          if(op.status==='pending')disposition='in_progress';
          else if(op.status==='needs_attention')disposition='owner_pending';
        }else if(op.status==='needs_attention'||op.status==='failed'){
          kind='proposal';
          const privacy=/privacy|retention|permission|access|prohibited/i.test(op.reason);
          detail=privacy?'retention_review':!source?'missing_source':
            /revision|stale|changed/i.test(op.reason)?'revision_review':
            /conflict|uncertain/i.test(op.reason)?'evidence_review':'verify_source';
          disposition=privacy?'access_pending':'owner_pending';
          holds.add(hash([source??itemId(table,row.id),detail]));
        }else if(op.status==='pending')disposition='in_progress';
        else if(op.status==='duplicate'){
          disposition=matches&&source&&source===sources.get(op.path)?'verified_duplicate':'owner_pending';
        }else if(op.status==='applied'&&matches&&op.revision===files.get(op.path)&&!op.undo){
          disposition='mapped';
          if(op.path.startsWith('00 Inbox/'))stages.add(op.path);
        }
        add(table,row.id,kind,fingerprint,disposition,detail,links,source);
      }else if(table==='work'){
        const job=JSON.parse(String(row.payload)) as WorkItem,links=[];
        if(job.operationId)links.push(itemId('operations',job.operationId));
        if(job.assessmentId)links.push(itemId('assessments',job.assessmentId));
        if(job.path)links.push(itemId('file',job.path));
        add(table,row.id,'work',fingerprint,row.status==='claimed'?'in_progress':
          ['done','stale'].includes(String(row.status))?'historical':'owner_pending','',links);
      }else if(table==='assessments'){
        const a=JSON.parse(String(row.payload)) as Assessment,progress=JSON.parse(String(row.progress??'{}')) as Assessment['progress'];
        const links=[progress?.operationId,progress?.resolution?.operationId].filter(Boolean).map(key=>itemId('operations',key));
        if(a.workId)links.push(itemId('work',a.workId));
        add(table,row.id,'assessment',fingerprint,progress?.resolution?'historical':'owner_pending','',links,sourceId(a.input?.sources));
      }else{
        if(row.owner!=null)requireState(row.owner===owner);
        if(table==='intake_origins')requireState(row.userId===owner);
        const key=table==='memory_keys'?[row.owner,row.client,row.key]:
          table==='filing_observations'?[row.day,row.id]:table==='filing_runs'?[row.owner,row.day]:row.id??row.path;
        requireState(key!=null);
        const links=row.path?[itemId('file',row.path)]:[];
        if(table==='memory_keys'||table==='filing_observations')links.push(itemId('memory_entries',row.id));
        if(row.target)links.push(itemId('file',row.target));
        if(table==='intake_origins')links.push(itemId('operations',row.id),itemId('assessments',row.id));
        let disposition:Disposition='historical',source:string|undefined;
        if(table==='memory_entries'){
          const {ref,observedAt}=JSON.parse(String(row.input)).source;
          source=itemId('source',[[ref,observedAt]]);
          if(row.status!=='filed')disposition='in_progress';
        }
        if(table==='filing_runs'&&!row.complete)disposition='in_progress';
        if(table==='connections'&&JSON.parse(String(row.payload)).status==='proposed')disposition='owner_pending';
        add(table,key,table,fingerprint,disposition,'',links,source);
      }
    }
  }
  for(const [path,alias] of aliases){
    const rev=files.get(path);
    const kind=!rev?'history':isManagedMemory(path)?'managed':stages.has(path)?'stage':path.startsWith('00 Inbox/')?'inbox':'note';
    add('file',path,kind,rev??hash(null),rev?'mapped':'historical','',[itemId('history',alias)],sources.get(path));
  }
  const ledger=[...items.values()].sort((a,b)=>compare(a.id,b.id));
  const snapshotId=hash([custody,journal,ledger]);
  const report={snapshotId,total:expected,unaccounted:expected-ledger.length,holdGroups:holds.size,byKind,byDisposition};
  requireState(report.unaccounted===0);
  return {report,ledger,aliases};
}
export function inventory(snapshot:Snapshot):MigrationReport{
  return collect(snapshot).report;
}

export function reconcile({snapshot,ownerId,snapshotId}:Manifest,mode:'dry-run'|'apply'='dry-run'):Reconciliation{
  requireState((mode==='dry-run'||mode==='apply')&&!!ownerId&&ownerId===snapshot.custody.ownerId);
  const {db}=snapshot;
  db.exec(mode==='apply'?'BEGIN IMMEDIATE':'BEGIN');
  try{
    const {report,ledger,aliases}=collect(snapshot);
    requireState(report.snapshotId===snapshotId);
    let inserted=0;
    if(mode==='apply'){
      db.exec(`CREATE TABLE IF NOT EXISTS memory_history(path TEXT PRIMARY KEY,id TEXT UNIQUE DEFAULT ('v_'||lower(hex(randomblob(16)))));
        CREATE TABLE IF NOT EXISTS reconciliation_ledger(
          snapshot TEXT NOT NULL,item TEXT NOT NULL,kind TEXT NOT NULL,digest TEXT NOT NULL,
          disposition TEXT NOT NULL,detail TEXT NOT NULL,links TEXT NOT NULL,source TEXT,
          PRIMARY KEY(snapshot,item));`);
      const alias=db.prepare('INSERT INTO memory_history(path,id) VALUES (?,?) ON CONFLICT(path) DO NOTHING');
      for(const [path,id] of aliases)alias.run(path,id);
      const save=db.prepare('INSERT INTO reconciliation_ledger VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(snapshot,item) DO NOTHING');
      for(const r of ledger)inserted+=Number(save.run(snapshotId,r.id,r.kind,r.digest,r.disposition,r.detail,JSON.stringify(r.links),r.source??null).changes);
      const stored=db.prepare('SELECT * FROM reconciliation_ledger WHERE snapshot=? ORDER BY item').all(snapshotId);
      requireState(stored.length===ledger.length&&stored.every((row,i)=>{
        const r=ledger[i];
        return row.item===r.id&&row.digest===r.digest&&row.kind===r.kind&&row.detail===r.detail&&
          row.disposition===r.disposition&&row.links===JSON.stringify(r.links)&&row.source===(r.source??null);
      }));
      requireState(inventory(snapshot).snapshotId===snapshotId);
    }
    db.exec('COMMIT');
    return {...report,inserted};
  }catch(error){db.exec('ROLLBACK');throw error;}
}

// Copy only manifest-listed data. Never open source DBs, start the service,
// execute a recovery loop or attach Sync. Leave successful copies for inspection.
export function rehearseRestore(backup:string,parent:string,proof:string){
  requireState(lstatSync(backup).isDirectory()&&lstatSync(parent).isDirectory());
  const location=relative(realpathSync(backup),realpathSync(parent));
  requireState(location==='..'||location.startsWith('..'+sep));
  const directory=mkdtempSync(join(parent,'restore-'));
  try{
    function copy(name:string){
      const from=join(backup,name),to=join(directory,name);
      requireState(lstatSync(from).isFile());
      mkdirSync(dirname(to),{recursive:true,mode:0o700});
      copyFileSync(from,to);
      return to;
    }
    const manifest=readFileSync(copy('manifest.json')),bundle=readFileSync(copy('custody.json'));
    requireState(hash([digest(manifest),digest(bundle)])===proof);
    const custody=custodySchema.parse(JSON.parse(bundle.toString()));
    const {files,databases}=JSON.parse(manifest.toString()) as {files:[string,string][];databases:Record<string,string>};
    const copied:[string,string][]=[];
    walk(join(backup,'vault'),path=>copied.push([path,fileDigest(copy(join('vault',path)))]));
    requireState(hash(files)===hash(copied));
    for(const name of ['auth.sqlite','brain.sqlite']){
      requireState(databases[name]===fileDigest(copy(name)));
      const restored=new DatabaseSync(join(directory,name),{readOnly:true});
      try{
        requireState(restored.prepare('PRAGMA integrity_check').get()?.integrity_check==='ok');
        if(name==='auth.sqlite')requireState(restored.prepare(`SELECT 1 FROM account a JOIN brainOwner o ON a.accountId=o.subject
          WHERE o.id=1 AND a.userId=? AND a.providerId='google'`).get(custody.ownerId));
      }
      finally{restored.close();}
    }
    const db=new DatabaseSync(join(directory,'brain.sqlite'),{readOnly:true});
    try{return {directory,report:inventory({db,vault:join(directory,'vault'),custody})};}
    finally{db.close();}
  }catch(error){rmSync(directory,{recursive:true,force:true});throw error;}
}
