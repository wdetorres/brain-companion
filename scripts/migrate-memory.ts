import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {inventory,reconcile,rehearseRestore,type Snapshot} from '../server/reconciliation.ts';

function main(){
  const {values}=parseArgs({options:{
    apply:{type:'boolean'},owner:{type:'string'},snapshot:{type:'string'},
    backup:{type:'string'},scratch:{type:'string'},proof:{type:'string'}
  }});
  if(values.apply&&(!values.owner||!values.snapshot))throw Error();
  function run(snapshot:Snapshot){
    const ownerId=values.owner??snapshot.custody.ownerId;
    const snapshotId=values.snapshot??inventory(snapshot).snapshotId;
    const report=reconcile({snapshot,ownerId,snapshotId},values.apply?'apply':'dry-run');
    console.log(JSON.stringify(report));
  }
  if(values.backup!==undefined||values.scratch!==undefined||values.proof!==undefined){
    if(!values.backup||!values.scratch||!values.proof)throw Error();
    const {directory}=rehearseRestore(values.backup,values.scratch,values.proof);
    const db=new DatabaseSync(join(directory,'brain.sqlite'),{readOnly:!values.apply});
    try{run({db,vault:join(directory,'vault'),custody:JSON.parse(readFileSync(join(directory,'custody.json'),'utf8'))});}
    finally{db.close();}
    return;
  }
  const vault=mkdtempSync(join(tmpdir(),'memory-fixture-'));
  const db=new DatabaseSync(':memory:');
  try{
    mkdirSync(join(vault,'00 Inbox'));
    writeFileSync(join(vault,'00 Inbox/example.md'),'Synthetic note');
    db.exec(`CREATE TABLE operations(id TEXT PRIMARY KEY,payload TEXT);
      CREATE TABLE work(id TEXT PRIMARY KEY,status TEXT,payload TEXT);
      INSERT INTO work VALUES ('fixture-work','claimed','{"kind":"inbox","path":"00 Inbox/example.md"}');`);
    run({db,vault,custody:{ownerId:'synthetic',grants:{version:'fixture',grants:[]},retryKeyRevision:'fixture',checkpoints:['example']}});
  }finally{db.close();rmSync(vault,{recursive:true,force:true});}
}
try{main();}catch{
  console.error('Reconciliation stopped. Check the protected backup, proof, owner and snapshot identity.');
  process.exitCode=1;
}
