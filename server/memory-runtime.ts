import {pilotPolicy} from './pilot.ts';
import type {DatabaseSync} from 'node:sqlite';
import type {Principal} from './policy.ts';
import {z} from 'zod';
import {filingAuth,probeOidc} from './claude-auth.ts';
import {ClaudeFiling,validFilingModel} from './claude-filing.ts';
import {FilingWorker} from './filing-worker.ts';
import {routesSchema} from './filing-rules.ts';
import {Intake} from './intake.ts';
import {registerMemory} from './mcp-memory.ts';
import {intakePolicySchema} from './policy.ts';
import type {BrainStore} from './store.ts';

export function providerSettings(env:NodeJS.ProcessEnv){
  // Bind spend configuration to one specific model. Any incomplete or invalid
  // configuration disables external processing without disabling the Inbox.
  if(!validFilingModel(env.FILING_MODEL)||env.FILING_MODEL!==env.FILING_PRICED_MODEL)return {};
  const rates=[env.FILING_MONTHLY_USD,env.FILING_INPUT_USD_PER_MILLION,env.FILING_OUTPUT_USD_PER_MILLION].map(Number);
  if(!rates.every(n=>Number.isFinite(n)&&n>0))return {};
  return {model:env.FILING_MODEL,
    monthlyUsd:rates[0],inputUsdPerMillion:rates[1],outputUsdPerMillion:rates[2]};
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
      ({policy,active}=pilotPolicy(store,auth,pilot));
    }else policy=raw?intakePolicySchema.parse(JSON.parse(raw)):store.intakePolicy!;
    if(!policy.ownerId||store.writeMode!=='inbox-first'||(raw&&policy.grants.some(g=>g.profile!=='v2')))throw Error();
  }catch{throw Error('Invalid memory policy or conflicting policy configuration');}
  const owner=policy.ownerId,api=new Intake(store,policy,active);
  registerMemory(store,api,!!pilot);
  await store.index.refresh();

  const controller=new AbortController();
  let worker:FilingWorker|undefined;
  let providerAuth='off',providerConfigured=false;
  const mode=z.enum(['off','shadow','apply']).safeParse(env.FILING_MODE).data??'off';
  if(mode!=='off')try{
    const routes=routesSchema.parse(JSON.parse(env.FILING_ROUTES??'[]'));
    if(!routes.length)throw Error();
    const settings=providerSettings(env);
    const auth=settings.model&&routes.some(r=>r.strategy==='claude')?filingAuth(env):undefined;
    worker=new FilingWorker(api,routes,new ClaudeFiling(store.db,{...settings,client:auth?.client}));
    providerAuth=auth?.method??'disabled';
    providerConfigured=!!auth?.client;
    if(auth?.method==='oidc'&&auth.client&&settings.model){
      void probeOidc(auth.client,settings.model,controller.signal).then(result=>{
        if(!controller.signal.aborted)console.info(JSON.stringify({event:'brain_claude_auth',method:'oidc',...result}));
      });
    }
  }catch{console.warn(JSON.stringify({event:'filing_disabled',reason:'invalid_configuration'}));}

  console.info(JSON.stringify({event:'brain_engine',mode:worker?mode:'off',clients:new Set(policy.grants.map(g=>g.clientId)).size,
    indexed:store.db.prepare('SELECT COUNT(*) AS n FROM note_index').get()?.n,providerConfigured,providerAuth}));
  let recovering:Promise<void>|undefined,filing:Promise<void>|undefined;
  function tick(){
    recovering??=api.recover().catch(()=>console.warn('Memory projection pending')).finally(()=>{recovering=undefined;});
    if(worker&&!filing){
      filing=worker.runDue(owner,new Date(),mode,controller.signal)
        .then(summary=>{if(summary.processed)console.info(JSON.stringify({event:'filing_run',mode,...summary}));})
        .catch(()=>console.warn('Filing interrupted')).finally(()=>{filing=undefined;});
    }
  }
  tick();
  const timer=setInterval(tick,60000).unref();
  return async()=>{clearInterval(timer);controller.abort();await Promise.all([recovering,filing]);};
}
