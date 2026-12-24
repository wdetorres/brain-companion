import {pilotPolicy} from './pilot.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {Principal} from './policy.ts';
import {z} from 'zod';
import {filingAuth,probeFilingModel} from './claude-auth.ts';
import {ClaudeFiling,validFilingModel} from './claude-filing.ts';
import {inputLimit,outputLimit} from './filing-context.ts';
import {InboxFiling,withExtraRoutes} from './inbox-filing.ts';
import {FilingWorker,dayKey} from './filing-worker.ts';
import {routesSchema} from './filing-rules.ts';
import {Intake} from './intake.ts';
import {registerMemory} from './mcp-memory.ts';
import {intakePolicySchema} from './policy.ts';
import type {BrainStore} from './store.ts';

const sonnet56='claude-sonnet-5-6';
export function providerSettings(env:NodeJS.ProcessEnv){
  // Bind spend configuration to one specific model. Any incomplete or invalid
  // configuration disables external processing without disabling the Inbox.
  if(!validFilingModel(env.FILING_MODEL)||env.FILING_MODEL!==env.FILING_PRICED_MODEL)return {};
  const rates=[env.FILING_MONTHLY_USD,env.FILING_INPUT_USD_PER_MILLION,env.FILING_OUTPUT_USD_PER_MILLION].map(Number);
  if(!rates.every(n=>Number.isFinite(n)&&n>0))return {};
  if(env.FILING_MODEL===sonnet56&&(rates[1]<2||rates[2]<10))return {};
  return {model:env.FILING_MODEL,
    monthlyUsd:rates[0],inputUsdPerMillion:rates[1],outputUsdPerMillion:rates[2]};
}

// Every server that can be taught checks its lessons, with or without automatic
// filing. The half hour lets a 02:00 filing pass move its notes first.
export function startSearchCheck(store:BrainStore){
  const controller=new AbortController();let running:Promise<void>|undefined;
  const tick=()=>{
    running??=store.checkSearch(dayKey(new Date(Date.now()-30*60_000)),controller.signal)
      .then(check=>{if(check)console.info(JSON.stringify({event:'brain_search_check',...check}));})
      .catch(()=>console.warn('Search check interrupted')).finally(()=>{running=undefined;});
  };
  tick();
  const timer=setInterval(tick,61000).unref();
  return async()=>{clearInterval(timer);controller.abort();await running;};
}

export async function startMemoryRuntime(store:BrainStore,env:NodeJS.ProcessEnv,auth?:DatabaseSync){
  const raw=env.BRAIN_MEMORY_POLICY,pilot=env.BRAIN_MEMORY_PILOT;
  let active:((p:Principal)=>boolean)|undefined;
  if(!raw&&!pilot&&!store.intakePolicy?.grants.some(g=>g.profile==='v2'))return async()=>{};
  let policy;
  try{
    if(raw&&store.intakePolicy)throw Error();
    if(pilot){
      if(raw||!auth)throw Error();
      ({policy,active}=pilotPolicy(store,auth,pilot,env.BRAIN_MEMORY_PILOT_COHORT));
    }else policy=raw?intakePolicySchema.parse(JSON.parse(raw)):store.intakePolicy!;
    if(!policy.ownerId||store.writeMode!=='inbox-first'||(raw&&policy.grants.some(g=>g.profile!=='v2')))throw Error();
  }catch{throw Error('Invalid memory policy or conflicting policy configuration');}
  const owner=policy.ownerId,api=new Intake(store,policy,active);
  store.relabelOwner=owner;
  registerMemory(store,api,!!pilot);
  await store.index.refresh();

  const controller=new AbortController();
  let worker:FilingWorker|undefined;
  let providerAuth='off',providerConfigured=false;
  const settings=providerSettings(env);
  const mode=z.enum(['off','shadow','apply']).safeParse(env.FILING_MODE).data??'off';
  if(mode!=='off')try{
    const routes=routesSchema.parse(JSON.parse(env.FILING_ROUTES??'[]'));
    if(!routes.length)throw Error();
    const auth=settings.model&&routes.some(r=>r.strategy==='claude')?filingAuth(env):undefined;
    worker=new FilingWorker(api,routes,new ClaudeFiling(store.db,{...settings,client:auth?.client}));
    providerAuth=auth?.method??'disabled';
    providerConfigured=!!auth?.client;
    if(auth?.client&&settings.model){
      void probeFilingModel(auth.client,settings.model,controller.signal).then(result=>{
        if(!controller.signal.aborted)console.info(JSON.stringify({event:'brain_claude_auth',method:auth.method,...result}));
      });
    }
  }catch{console.warn(JSON.stringify({event:'filing_disabled',reason:'invalid_configuration'}));}

  let inbox:InboxFiling|undefined;
  if(mode==='apply'&&pilot&&active&&env.BRAIN_INBOX_FILING){
    try{inbox=new InboxFiling(store,withExtraRoutes(env.BRAIN_INBOX_FILING,env.BRAIN_INBOX_FILING_EXTRA_ROUTES),active);}
    catch{console.warn(JSON.stringify({event:'brain_inbox_disabled',reason:'invalid_configuration'}));}
  }
  store.filing={mode:worker||inbox?mode:'off',legacyInbox:!!inbox,schedule:'02:00 Asia/Manila',providerConfigured};
  console.info(JSON.stringify({event:'brain_engine',mode:store.filing.mode,legacyInbox:!!inbox,clients:new Set(policy.grants.map(g=>g.clientId)).size,
    indexed:store.db.prepare('SELECT COUNT(*) AS n FROM note_index').get()?.n,providerConfigured,providerAuth,
    ...(providerConfigured?{sonnet56:settings.model===sonnet56,inputLimit,outputLimit,monthlyUsd:settings.monthlyUsd,
      inputUsdPerMillion:settings.inputUsdPerMillion,outputUsdPerMillion:settings.outputUsdPerMillion}:{})}));
  const startupSync=store.lastSync;
  let recovering:Promise<void>|undefined,filing:Promise<void>|undefined,local:Promise<void>|undefined;
  const syncReady=()=>env.SYNC_ENABLED!=='true'||(store.lastSync!==startupSync&&store.syncStatus==='Last sync succeeded');
  if(inbox){
    const filer=inbox;
    store.fileNow=async(p:Principal)=>{
      if(p.userId!==owner)throw Error('Only the Brain owner can start filing');
      if(!syncReady())throw Error('Vault sync is not ready yet. Try again in a minute.');
      while(local)await local;
      const run=filer.runNow(new Date(),controller.signal);
      local=run.then(summary=>{console.info(JSON.stringify({event:'brain_inbox_manual_run',...summary}));},
        ()=>console.warn('Inbox filing interrupted')).finally(()=>{local=undefined;});
      return run;
    };
  }
  function tick(){
    recovering??=api.recover().catch(()=>console.warn('Memory projection pending')).finally(()=>{recovering=undefined;});
    if(!syncReady())return;
    if(inbox&&!local){
      local=inbox.runDue(new Date(),controller.signal)
        .then(summary=>{if(summary.processed)console.info(JSON.stringify({event:'brain_inbox_run',...summary}));})
        .catch(()=>console.warn('Inbox filing interrupted')).finally(()=>{local=undefined;});
    }
    if(worker&&!filing){
      filing=worker.runDue(owner,new Date(),mode,controller.signal)
        .then(summary=>{if(summary.processed)console.info(JSON.stringify({event:'brain_filing_run',mode,...summary}));})
        .catch(()=>console.warn('Filing interrupted')).finally(()=>{filing=undefined;});
    }
  }
  tick();
  const catchup=setTimeout(tick,8000).unref();
  const timer=setInterval(tick,61000).unref();
  return async()=>{clearTimeout(catchup);clearInterval(timer);controller.abort();await Promise.all([recovering,filing,local]);};
}
