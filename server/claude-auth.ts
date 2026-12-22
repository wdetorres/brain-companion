import Anthropic,{type ClientOptions} from '@anthropic-ai/sdk';

const exchangeTimeout=10000;
function connect(credential:Pick<ClientOptions,'apiKey'|'config'>){
  return new Anthropic({...credential,baseURL:'https://api.anthropic.com',timeout:30000,
    maxRetries:0,logLevel:'off',openTelemetry:false,
    // The SDK exchanges and refreshes credentials independently of the
    // Messages request. Bound these network calls too, including on startup.
    fetch:(url,init)=>fetch(url,{...init,redirect:'error',signal:init?.signal??AbortSignal.timeout(exchangeTimeout)})
  });
}

export function filingAuth(env:NodeJS.ProcessEnv){
  const apiKey=env.ANTHROPIC_API_KEY?.trim();
  const rule=env.ANTHROPIC_FEDERATION_RULE_ID?.trim();
  const organization=env.ANTHROPIC_ORGANIZATION_ID?.trim();
  const account=env.ANTHROPIC_SERVICE_ACCOUNT_ID?.trim();
  const workspace=env.ANTHROPIC_WORKSPACE_ID?.trim();
  const path=env.ANTHROPIC_IDENTITY_TOKEN_FILE?.trim();
  // Always pin one explicit credential. A partial deployment must never pick
  // up another workspace's key, a developer profile or a static bearer token.
  if(rule||organization||account||workspace||path){
    if(apiKey||env.ANTHROPIC_AUTH_TOKEN?.trim())return {method:'conflicting_credentials'};
    if(!rule||!organization||!account||!workspace)return {method:'incomplete_oidc'};
    if(!path)return {method:'missing_identity_file'};
    return {method:'oidc',client:connect({config:{
      organization_id:organization,workspace_id:workspace,
      authentication:{type:'oidc_federation',federation_rule_id:rule,service_account_id:account,
        identity_token:{source:'file',path}}
    }})};
  }
  if(apiKey)return {method:'api_key',client:connect({apiKey})};
  return {method:'disabled'};
}

// Exercise the same SDK instance as filing, without a prompt or generation.
// Never return SDK errors, response bodies, headers, identity values or paths.
export async function probeFilingModel(client:Anthropic,model:string,signal:AbortSignal){
  try{
    const info=await client.models.retrieve(model,{},{
      signal:AbortSignal.any([signal,AbortSignal.timeout(exchangeTimeout)]),timeout:exchangeTimeout
    });
    return {status:info.id===model?'verified':'model_mismatch'};
  }catch(error){
    if(error instanceof Anthropic.APIError && error.status)return {status:'model_lookup_failed',httpStatus:error.status};
    if(error instanceof Error && 'statusCode' in error && typeof error.statusCode==='number')
      return {status:'exchange_failed',httpStatus:error.statusCode};
    return {status:'unavailable'};
  }
}
