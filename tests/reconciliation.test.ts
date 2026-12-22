import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {test,type TestContext} from 'node:test';
import {revision} from '../server/vault.ts';
import {protectUpgrade} from '../server/migration.ts';
import {inventory,reconcile,rehearseRestore} from '../server/reconciliation.ts';

const custody={ownerId:'fixture-owner',grants:{version:'v1',grants:[]},retryKeyRevision:'fixture-version',checkpoints:['marker-private']};
function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'reconciliation-')),vault=join(root,'vault'),state=join(root,'state');
  mkdirSync(vault);mkdirSync(join(vault,'00 Inbox'));mkdirSync(state);
  const db=new DatabaseSync(join(state,'brain.sqlite'));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE operations(id TEXT PRIMARY KEY,payload TEXT);
    CREATE TABLE assessments(id TEXT PRIMARY KEY,payload TEXT,progress TEXT);
    CREATE TABLE work(id TEXT PRIMARY KEY,status TEXT,payload TEXT);
    CREATE TABLE observed(path TEXT PRIMARY KEY,revision TEXT,markdown TEXT);
    CREATE TABLE memory_history(path TEXT PRIMARY KEY,id TEXT UNIQUE);
    INSERT INTO memory_history VALUES ('removed.md','v_retained'), ('00 Inbox/real.md','v_known');
    INSERT INTO observed VALUES ('removed.md','old','private contents');`);
  const path='00 Inbox/stage.md',proposed='protected marker',sources=[{uri:'urn:test:private',observedAt:'2026-01-01'}];
  const file=(path:string,text:string)=>writeFileSync(join(vault,path),text);
  file(path,proposed);file('00 Inbox/real.md','manual');file('target.md',proposed);
  const op=db.prepare('INSERT INTO operations VALUES (?,?)');
  op.run('applied',JSON.stringify({path,proposed,sources,status:'applied',revision:revision(proposed)}));
  op.run('move',JSON.stringify({path:'target.md',proposed,sources,status:'pending',promotion:{sourcePath:path,sourceRevision:revision(proposed)}}));
  for(const id of ['held','successor']){
    op.run(id,JSON.stringify({path,proposed:'private draft',status:'needs_attention',reason:'privacy scope',sources,
      assessment:{id:'a'},resolution:id==='held'?{operationId:'successor'}:undefined}));
  }
  db.prepare('INSERT INTO assessments VALUES (?,?,?)').run('a',JSON.stringify({input:{sources}}),JSON.stringify({operationId:'held'}));
  db.prepare('INSERT INTO work VALUES (?,?,?)').run('lease','claimed',JSON.stringify({kind:'proposal',operationId:'held',leaseUntil:9999999999999,claimToken:'private claim'}));
  return {root,state,snapshot:{db,vault,custody},file};
}
test('fixtureWithHeldProposalChain, realInboxAndLegacyStageDiffer, unresolvedLeaseSurvives',t=>{
  const {snapshot}=fixture(t),{db}=snapshot;
  const before=db.prepare('SELECT * FROM work').all();
  const report=inventory(snapshot);
  assert.equal(report.unaccounted,0);
  assert.equal(report.byKind.stage,1);assert.equal(report.byKind.inbox,1);
  assert.equal(report.byKind.history,1);assert.equal(report.byKind.observed,1);
  assert.equal(report.byKind.promotion,1);assert.equal(report.byKind.work,1);
  assert.equal(report.byKind.assessment,1);assert.equal(report.byKind.proposal,2);
  assert.equal(report.holdGroups,1);assert.equal(report.byDisposition.access_pending,2);
  assert.doesNotMatch(JSON.stringify(report),/private|protected|fixture|\.md|claim/);
  const applied=reconcile({snapshot,ownerId:custody.ownerId,snapshotId:report.snapshotId},'apply');
  assert.equal(applied.inserted,report.total);
  assert.deepEqual(db.prepare('SELECT * FROM work').all(),before);
  const rows=db.prepare('SELECT * FROM reconciliation_ledger').all();
  assert.equal(rows.length,report.total);
  assert.doesNotMatch(JSON.stringify(rows),/private|protected|fixture|\.md|claim/);
  assert.equal(rows.find(r=>r.kind==='work')?.disposition,'in_progress');
  assert.equal(rows.find(r=>r.kind==='promotion')?.detail,'both_present');
  assert.equal(db.prepare("SELECT id FROM memory_history WHERE path='00 Inbox/real.md'").get()?.id,'v_known');
});
test('readOnlyRerunStable, noBulkRewrite and additive deltas',t=>{
  const {snapshot,file}=fixture(t),{db}=snapshot;
  const report=inventory(snapshot),manifest={snapshot,ownerId:custody.ownerId,snapshotId:report.snapshotId};
  db.exec('PRAGMA query_only=ON');
  assert.equal(reconcile(manifest,'dry-run').inserted,0);
  assert.deepEqual(inventory(snapshot),report);
  db.exec('PRAGMA query_only=OFF');
  assert.throws(()=>reconcile({...manifest,ownerId:'other'},'apply'));
  reconcile(manifest,'apply');
  assert.deepEqual(inventory(snapshot),report);
  assert.equal(reconcile(manifest,'apply').inserted,0);
  assert.equal(readFileSync(join(snapshot.vault,'00 Inbox/stage.md'),'utf8'),'protected marker');
  file('00 Inbox/stage.md','edited');
  assert.throws(()=>reconcile(manifest,'apply'));
  const delta=inventory(snapshot);
  assert.equal(delta.byKind.stage??0,0);
  reconcile({...manifest,snapshotId:delta.snapshotId},'apply');
  assert.equal(db.prepare('SELECT count(DISTINCT snapshot) AS n FROM reconciliation_ledger').get()?.n,2);
});
test('job, grant, marker and revision changes invalidate the manifest',t=>{
  const {snapshot}=fixture(t),manifest={snapshot,ownerId:custody.ownerId,snapshotId:inventory(snapshot).snapshotId};
  for(const changed of [{checkpoints:[]},{grants:{version:'v2',grants:[]}}]){
    assert.throws(()=>reconcile({...manifest,snapshot:{...snapshot,custody:{...custody,...changed}}},'apply'));
  }
  snapshot.db.exec("UPDATE work SET status='done'");
  assert.throws(()=>reconcile(manifest,'apply'));
  assert.equal(snapshot.db.prepare("SELECT name FROM sqlite_master WHERE name='reconciliation_ledger'").get(),undefined);
  symlinkSync(join(snapshot.vault,'target.md'),join(snapshot.vault,'alias.md'));
  assert.throws(()=>inventory(snapshot));
});
test('disconnected physical restore checks WAL, identity, custody, files and a separately pinned proof',async t=>{
  const {root,state,snapshot}=fixture(t);
  const identity=new DatabaseSync(join(state,'auth.sqlite'));
  identity.exec(`CREATE TABLE brainOwner(id INTEGER, subject TEXT); INSERT INTO brainOwner VALUES (1,'subject');
    CREATE TABLE account(userId TEXT,accountId TEXT,providerId TEXT); INSERT INTO account VALUES ('fixture-owner','subject','google')`);identity.close();
  await protectUpgrade(snapshot.vault,state,'fixture');
  const backup=join(state,'backups/fixture'),bundle=JSON.stringify(custody);
  writeFileSync(join(backup,'custody.json'),bundle,{mode:0o600});
  const proof=revision(JSON.stringify([revision(readFileSync(join(backup,'manifest.json'),'utf8')),revision(bundle)]));
  const restored=rehearseRestore(backup,root,proof);
  assert.deepEqual(restored.report,inventory(snapshot));
  const auth=new DatabaseSync(join(restored.directory,'auth.sqlite'),{readOnly:true});
  assert.equal(auth.prepare('SELECT count(*) AS n FROM account').get()?.n,1);auth.close();
  assert.throws(()=>rehearseRestore(backup,root,'bad'));
  assert.throws(()=>rehearseRestore(backup,backup,proof));
  const wrong=JSON.stringify({...custody,ownerId:'other'});
  writeFileSync(join(backup,'custody.json'),wrong);
  const wrongProof=revision(JSON.stringify([revision(readFileSync(join(backup,'manifest.json'),'utf8')),revision(wrong)]));
  assert.throws(()=>rehearseRestore(backup,root,wrongProof));
  writeFileSync(join(backup,'custody.json'),bundle);
  writeFileSync(join(backup,'vault/target.md'),'tampered');
  assert.throws(()=>rehearseRestore(backup,root,proof));
});

test('CLI defaults to a disposable synthetic dry-run and requires explicit apply scope',()=>{
  const run=(...args:string[])=>JSON.parse(execFileSync(process.execPath,['scripts/migrate-memory.ts',...args],{encoding:'utf8',stdio:'pipe'}));
  const report=run();
  assert.equal(report.inserted,0);
  assert.throws(()=>run('--apply'));
  assert.throws(()=>run('--apply','--owner','other','--snapshot',report.snapshotId));
  assert.equal(run('--apply','--owner','synthetic','--snapshot',report.snapshotId).inserted,report.total);
});
test('all retained receipt keys, daily runs and filing history are counted without starting workers',t=>{
  const {snapshot}=fixture(t);
  snapshot.db.exec(`CREATE TABLE filing_runs(owner TEXT,day TEXT,complete INTEGER);
    INSERT INTO filing_runs VALUES ('fixture-owner','yesterday',1),('fixture-owner','today',0);
    CREATE TABLE filing_observations(day TEXT,id TEXT);
    INSERT INTO filing_observations VALUES ('yesterday','one'),('today','one');
    CREATE TABLE memory_keys(owner TEXT,client TEXT,key TEXT,id TEXT);
    INSERT INTO memory_keys VALUES ('fixture-owner','a','retry','one'),('fixture-owner','b','retry','one');`);
  const report=inventory(snapshot);
  for(const kind of ['filing_runs','filing_observations','memory_keys'])assert.equal(report.byKind[kind],2);
  const manifest={snapshot,ownerId:custody.ownerId,snapshotId:report.snapshotId};
  assert.equal(reconcile(manifest,'apply').inserted,report.total);
  snapshot.db.exec("UPDATE reconciliation_ledger SET detail='not verified'");
  assert.throws(()=>reconcile(manifest,'apply'));
});
