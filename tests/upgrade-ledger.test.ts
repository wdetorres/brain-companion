import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrainStore} from '../server/store.ts';
import {protectUpgrade} from '../server/migration.ts';
import {migrateServiceLedger} from '../server/upgrade-ledger.ts';

test('frozen startup ledger matches backup, accounts for all rows, and never rewrites the vault',async t=>{
  const root=await mkdtemp(join(tmpdir(),'frozen-')),vault=join(root,'vault'),data=join(root,'state');
  t.after(()=>rm(root,{force:true,recursive:true}));
  const store=new BrainStore({vault,data,judge:async()=>{throw Error('offline')}});
  const auth=new DatabaseSync(join(data,'auth.sqlite'));
  auth.exec(`CREATE TABLE brainOwner(subject TEXT); INSERT INTO brainOwner VALUES('test');
    CREATE TABLE account(accountId TEXT,providerId TEXT,userId TEXT); INSERT INTO account VALUES('test','google','test-owner');`);
  auth.close();
  const file=join(vault,'History.md');await writeFile(file,'Historical evidence.');
  await store.snapshot();store.close();
  await protectUpgrade(vault,data,'v2');
  await writeFile(file,'Changed after backup');
  assert.throws(()=>migrateServiceLedger(data,vault,'v2'),/RECONCILIATION_MISMATCH/);
  await writeFile(file,'Historical evidence.');
  const result=migrateServiceLedger(data,vault,'v2');
  assert.equal(result.unaccounted,0);assert.equal(result.total,result.inserted);
  assert.equal(await readFile(file,'utf8'),'Historical evidence.');
  assert.equal(migrateServiceLedger(data,vault,'v2').reused,true);
});
