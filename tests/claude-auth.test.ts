import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {startMemoryRuntime} from '../server/memory-runtime.ts';
import {BrainStore} from '../server/store.ts';
import {filingAuth,probeFilingModel} from '../server/claude-auth.ts';

const model='claude-test';
const ids={ANTHROPIC_ORGANIZATION_ID:'test-org',ANTHROPIC_WORKSPACE_ID:'test-workspace',
  ANTHROPIC_SERVICE_ACCOUNT_ID:'test-account',ANTHROPIC_FEDERATION_RULE_ID:'test-rule'};

async function fixture(t:TestContext){
  const dir=await mkdtemp(join(tmpdir(),'filing-auth-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const path=join(dir,'test-identity');
  const auth=filingAuth({...ids,ANTHROPIC_IDENTITY_TOKEN_FILE:path});
  assert.equal(auth.method,'oidc');
  assert.ok(auth.client);
  const client=auth.client;
  return {path,client,probe:()=>probeFilingModel(client,model,new AbortController().signal)};
}

test('missing or ambiguous credentials never start the SDK or fall back to a key',()=>{
  assert.deepEqual(filingAuth({}),{method:'disabled'});
  assert.deepEqual(filingAuth(ids),{method:'missing_identity_file'});
  const env={...ids,ANTHROPIC_IDENTITY_TOKEN_FILE:'test-path'};
  for(const k of Object.keys(ids))assert.deepEqual(filingAuth({...env,[k]:'  '}),{method:'incomplete_oidc'});
  for(const k of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN']){
    assert.deepEqual(filingAuth({...env,[k]:'synthetic'}),{method:'conflicting_credentials'});
  }
});

test('SDK exchanges the projected identity, rereads rotated files and shares the token with Messages',async t=>{
  const requests:Request[]=[];
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const request=new Request(url,init);
    requests.push(request);
    if(request.url.endsWith('/oauth/token')){
      return Response.json({access_token:'bearer-'+requests.length,expires_in:requests.length===1?10:3600});
    }
    return Response.json({id:model});
  });
  const {path,client,probe}=await fixture(t);
  for(const token of ['first','rotated']){
    await writeFile(path,token);
    assert.deepEqual(await probe(),{status:'verified'});
  }
  await client.messages.create({model,max_tokens:1,messages:[{role:'user',content:'synthetic'}]});
  const base='https://api.anthropic.com/v1';
  assert.deepEqual(requests.map(r=>r.url),['oauth/token','models/'+model,'oauth/token','models/'+model,'messages'].map(p=>base+'/'+p));
  for(const [i,r] of requests.entries()){
    assert.equal(r.redirect,'error');
    assert.equal(r.headers.has('x-api-key'),false);
    if(i===0||i===2){
      assert.deepEqual(await r.json(),{assertion:i===0?'first':'rotated',organization_id:'test-org',workspace_id:'test-workspace',
        federation_rule_id:'test-rule',service_account_id:'test-account',grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer'});
    }else{
      assert.equal(r.headers.get('authorization'),i===1?'Bearer bearer-1':'Bearer bearer-3');
      if(i!==4){assert.equal(r.method,'GET');assert.equal(r.body,null);}
    }
  }
});

test('probe distinguishes exchange and model rejection without exposing SDK details',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    if(++calls===2)return Response.json({access_token:'synthetic',expires_in:3600});
    return Response.json({error:{message:'sensitive'}},{status:calls===1?401:403,headers:{'request-id':'sensitive'}});
  });
  const {path,probe}=await fixture(t);
  assert.deepEqual(await probe(),{status:'unavailable'});
  assert.equal(calls,0);
  await writeFile(path,'synthetic');
  assert.deepEqual(await probe(),{status:'exchange_failed',httpStatus:401});
  assert.deepEqual(await probe(),{status:'model_lookup_failed',httpStatus:403});
  assert.equal(calls,3);
});

test('explicit API key deployments still use the pinned API without federation',async t=>{
  const requests:Request[]=[];
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    requests.push(new Request(url,init));
    return Response.json({id:model});
  });
  const auth=filingAuth({ANTHROPIC_API_KEY:'example-only'});
  assert.equal(auth.method,'api_key');
  assert.ok(auth.client);
  assert.deepEqual(await probeFilingModel(auth.client,model,new AbortController().signal),{status:'verified'});
  assert.equal(requests[0].method,'GET');
  assert.equal(requests[0].body,null);
  assert.equal(requests[0].redirect,'error');
  assert.equal(requests.length,1);
  assert.equal(requests[0].headers.get('authorization'),'Bearer example-only');
  assert.equal(requests[0].url,'https://api.anthropic.com/v1/models/'+model);
});

test('runtime probes an enabled API key route once and logs only safe status fields',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'auth-runtime-'));
  const store=new BrainStore({vault:join(dir,'vault'),data:join(dir,'data'),writeMode:'inbox-first',
    judge:async()=>{throw Error('offline');}});
  t.after(async()=>{store.close();await rm(dir,{force:true,recursive:true});});
  const route={sourcePrefix:'urn:test:',system:'issuer',scope:'career',hub:'02 Areas/Career/Hub.md',strategy:'claude'};
  const env={BRAIN_MEMORY_POLICY:JSON.stringify({version:'v2',ownerId:'test-owner',grants:[{clientId:'test',profile:'v2',
    sources:['urn:test:'],scopes:['career'],content:'approved_synthesis',actions:['read','inbox','file','claude']}]}),
    FILING_MODE:'shadow',FILING_ROUTES:JSON.stringify([route]),FILING_MODEL:model,FILING_PRICED_MODEL:model,
    FILING_MONTHLY_USD:'1',FILING_INPUT_USD_PER_MILLION:'1',FILING_OUTPUT_USD_PER_MILLION:'1',ANTHROPIC_API_KEY:'synthetic-key'};
  const requests:Request[]=[],logs:string[]=[];
  t.mock.method(console,'info',(line:string)=>{logs.push(line);});
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    requests.push(new Request(url,init));
    return Response.json({error:{message:'synthetic-error'}},{status:403,headers:{'request-id':'synthetic-id'}});
  });
  for(const override of [{FILING_MODE:'off'},{FILING_MONTHLY_USD:'0'},
    {FILING_ROUTES:JSON.stringify([{...route,strategy:'verified_local'}])}]){
    const stop=await startMemoryRuntime(store,{...env,...override});
    await stop();
  }
  assert.equal(requests.length,0);
  const stop=await startMemoryRuntime(store,env);
  try{
    const events=()=>logs.map(line=>JSON.parse(line)).filter(row=>row.event==='brain_claude_auth');
    await t.waitFor(()=>assert.equal(events().length,1),{timeout:1000});
    assert.deepEqual(events(),[{event:'brain_claude_auth',method:'api_key',status:'model_lookup_failed',httpStatus:403}]);
    assert.doesNotMatch(logs.join(' '),/synthetic|claude-test/);
    assert.deepEqual(requests.map(r=>[r.method,r.url,r.body]),[['GET','https://api.anthropic.com/v1/models/'+model,null]]);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM claude_usage').get()?.n,0);
  }finally{await stop();}
});
