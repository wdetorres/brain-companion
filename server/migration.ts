import {backup, DatabaseSync} from 'node:sqlite';
import {createReadStream,existsSync} from 'node:fs';
import {open,lstat,realpath,chmod,cp,mkdir,mkdtemp,readFile,readdir,rename,rm,statfs,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve,relative,sep} from 'node:path';
import {syncDirectory} from './promotion.ts';

export function inventory(db:DatabaseSync) {
  const empty={privacyHolds:0,openInbox:0,claimed:0,open:0};
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work'").get()) return empty;
  return db.prepare(`SELECT
    count(*) FILTER(WHERE status='open' AND json_extract(payload,'$.kind')='proposal'
      AND lower(json_extract(payload,'$.reason')) LIKE '%privacy scope%') AS privacyHolds,
    count(*) FILTER(WHERE status='open' AND json_extract(payload,'$.kind')='inbox') AS openInbox,
    count(*) FILTER(WHERE status='claimed') AS claimed, count(*) FILTER(WHERE status='open') AS open FROM work`).get() as typeof empty;
}
async function digest(path:string) {
  const h=createHash('sha256');
  for await(const chunk of createReadStream(path))h.update(chunk);
  return h.digest('hex');
}
async function contents(root:string,folder=''):Promise<[string,string][]>{
  const result:[string,string][]=[];
  const entries=await readdir(join(root,folder),{withFileTypes:true});
  for(const e of entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
    const name=join(folder,e.name);
    if(e.isDirectory())result.push(...await contents(root,name));
    else if(e.isFile())result.push([name,await digest(join(root,name))]);
    else throw Error('Unsupported vault entry during snapshot');
  }
  return result;
}
async function flushTree(path:string){
  for(const entry of await readdir(path,{withFileTypes:true})){
    const file=join(path,entry.name);
    if(entry.isDirectory())await flushTree(file);
    else if(entry.isFile()){
      const handle=await open(file,'r');
      try{await handle.sync();}finally{await handle.close();}
    }else throw Error('Unexpected backup entry');
  }
  await syncDirectory(path);
}
async function verify(root:string){
  const files=await contents(join(root,'vault'));
  const databases:Record<string,string>={};
  for(const name of ['brain.sqlite','auth.sqlite']){
    const file=join(root,name);
    if(!existsSync(file))continue;
    const db=new DatabaseSync(file,{readOnly:true});
    try{
      if(db.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok')throw Error('Snapshot integrity mismatch');
    }finally{db.close();}
    databases[name]=await digest(file);
  }
  return {files,databases};
}
// Run before opening either live DB or starting Sync. Keep snapshots outside the synced tree.
export async function protectUpgrade(vault:string,state:string,tag:string){
  if(!/^[a-z0-9-]+$/.test(tag))throw Error('Invalid upgrade name');
  const realVault=await realpath(vault), realState=await realpath(state);
  if(!(await lstat(vault)).isDirectory()||!(await lstat(state)).isDirectory())throw Error('Use physical roots for migration');
  vault=realVault;state=realState;
  const parent=resolve(state,'backups'),base=join(parent,tag);
  if(!relative(vault,parent).startsWith('..'+sep))throw Error('State must be outside the vault');
  const summary=(m:Awaited<ReturnType<typeof verify>>)=>({files:m.files.length,databases:Object.keys(m.databases).length});
  for(const dir of [parent,base,join(base,'vault')]){
    if(existsSync(dir)&&!(await lstat(dir)).isDirectory())throw Error('Invalid backup directory');
  }
  for(const name of ['brain.sqlite','auth.sqlite']){
    if(!existsSync(join(state,name)))throw Error('Required live database missing');
    for(const file of [join(state,name),join(base,name)]){
      if(existsSync(file)&&(!(await lstat(file)).isFile()||!(await lstat(file)).size))throw Error('Invalid database');
    }
  }
  if(existsSync(base)){
    if(!(await contents(vault)).some(([name])=>name.endsWith('.md')))throw Error('Live vault empty');
    if(!(await lstat(join(base,'manifest.json'))).isFile())throw Error('Invalid manifest');
    const copy=await verify(base);
    if(await readFile(join(base,'manifest.json'),'utf8')!==JSON.stringify(copy))throw Error('Snapshot integrity mismatch');
    return summary(copy);
  }

  await mkdir(parent,{recursive:true,mode:0o700});
  const tmp=await mkdtemp(join(parent,'.pending-'));
  try{
    const before=await contents(vault);
    if(!before.some(([name])=>name.endsWith('.md')))throw Error('Live vault empty');
    await cp(vault,join(tmp,'vault'),{recursive:true,force:false,errorOnExist:true});
    for(const name of ['brain.sqlite','auth.sqlite']){
      const source=join(state,name);
      if(!existsSync(source))throw Error('Live DB missing');
      const db=new DatabaseSync(source,{readOnly:true});
      try{await backup(db,join(tmp,name));}finally{db.close();}
      await chmod(join(tmp,name),0o600);
    }
    const copy=await verify(tmp);
    if(JSON.stringify(before)!==JSON.stringify(copy.files)||JSON.stringify(before)!==JSON.stringify(await contents(vault)))throw Error('Vault snapshot mismatch');
    const disk=await statfs(state);
    if(disk.bavail*disk.bsize<32*1024*1024)throw Error('Insufficient disk reserve');
    await writeFile(join(tmp,'manifest.json'),JSON.stringify(copy),{flag:'wx',mode:0o600,flush:true});
    await flushTree(tmp);await rename(tmp,base);await syncDirectory(parent);
    return summary(copy);
  }catch(error){await rm(tmp,{recursive:true,force:true});throw error;}
}
