import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {inventory,reconcile} from './reconciliation.ts';
import {intakePolicySchema} from './policy.ts';

// Call only between the verified on-disk snapshot and service startup. This
// inventory covers service-owned state. Source collector checkpoints stay at
// origin. Recording mappings neither authorizes nor replays an old proposal.
export function migrateServiceLedger(state:string,vault:string,tag:string){
  if(!/^[a-z0-9-]+$/.test(tag))throw Error('Invalid snapshot');
  const base=join(state,'backups',tag);
  const auth=new DatabaseSync(join(base,'auth.sqlite'),{readOnly:true});
  const db=new DatabaseSync(join(state,'brain.sqlite'));
  const backup=new DatabaseSync(join(base,'brain.sqlite'),{readOnly:true});
  try{
    const pin=auth.prepare("SELECT DISTINCT a.userId FROM account a JOIN brainOwner o ON o.subject=a.accountId WHERE a.providerId='google'").all();
    if(pin.length!==1||!pin[0].userId)throw Error('No unique owner');
    const ownerId=String(pin[0].userId),key='ledger:'+tag;
    const existing=db.prepare('SELECT value FROM metadata WHERE key=?').get(key);
    if(existing)return {completed:true,reused:true};
    const custody={ownerId,grants:intakePolicySchema.parse({version:'legacy-inventory',ownerId,grants:[]}),
      retryKeyRevision:'legacy-no-external-checkpoints',checkpoints:[]};
    const before=inventory({db:backup,vault:join(base,'vault'),custody});
    const manifest={snapshot:{db,vault,custody},snapshotId:before.snapshotId,ownerId};
    const applied=reconcile(manifest,'apply');
    const verified=reconcile(manifest,'apply');
    if(verified.inserted!==0||verified.unaccounted!==0||verified.total!==before.total)throw Error('Reconciliation changed');
    db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run(key,before.snapshotId);
    return {completed:true,reused:false,total:verified.total,unaccounted:verified.unaccounted,
      mapped:verified.byDisposition.mapped??0,work:verified.byKind.work??0,inserted:applied.inserted,
      historical:verified.byDisposition.historical??0,active:verified.byDisposition.in_progress??0};
  }finally{backup.close();db.close();auth.close();}
}
