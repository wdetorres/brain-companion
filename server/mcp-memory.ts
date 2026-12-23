import {McpServer,createMcpHandler} from '@modelcontextprotocol/server';
import {z} from 'zod';
import {Intake,contribution,reference,querySchema} from './intake.ts';
import {RetentionDenied,type Principal} from './policy.ts';
import type {BrainStore} from './store.ts';

const instances=new WeakMap<BrainStore,Intake>();
export const pilots=new WeakSet<BrainStore>();
export function registerMemory(store:BrainStore,api:Intake,pilot=false){
  instances.set(store,api);
  if(pilot){pilots.add(store);return;}
  const pin=store.db.prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES(?, 'v2')");
  for(const grant of api.policy.grants)if(grant.profile==='v2')pin.run('memory_profile:'+grant.clientId);
}
export function memoryFor(store:BrainStore){
  let api=instances.get(store);
  if(!api&&store.intakePolicy?.grants.some(g=>g.profile==='v2')){
    api=new Intake(store,store.intakePolicy);
    registerMemory(store,api);
  }
  return api;
}
const guidance='Search the Inbox and filed evidence. Inspect and cite the strongest sources. Preserve scope, uncertainty and dates. Save only authorized summaries. No credentials, personal identifiers, restricted documents or raw client data. A recorded receipt is searchable but still awaiting file verification. Only inbox or filed confirms a file. Edited or historical results require checking current evidence before checkpointing. Never change a privacy label to enable a tool. Retry uncertain deliveries with the exact same request and key. The service owns daily filing and links. Do not choose folders or promote. A held Inbox item remains searchable.';
const receipt=z.object({status:z.string(),memoryId:z.string(),operationId:z.string(),path:z.string().optional(),revision:z.string(),searchable:z.boolean(),filing:z.string(),deviceSync:z.literal('unconfirmed')});
const searchResult=z.object({items:z.array(z.object({memoryId:z.string(),status:z.string(),excerpt:z.string()}).passthrough()),coverage:z.string(),lastSync:z.string().nullable(),nextCursor:z.string().nullable()});
const item=z.object({memoryId:z.string(),status:z.string(),text:z.string()}).passthrough();
async function invoke(schema:z.ZodType,call:()=>unknown){
  try{
    const value=schema.parse(await call()) as Record<string,unknown>;
    return {structuredContent:value,content:[{type:'text' as const,text:JSON.stringify(value)}]};
  }catch(e){
    const code=e instanceof RetentionDenied?e.code:e instanceof Error&&['KEY_REUSED','NOT_FOUND','CURSOR_STALE'].includes(e.message)?e.message:'UNCONFIRMED';
    const next=code==='RETENTION_DENIED'?'Keep evidence at origin. Do not relabel.'+(e instanceof RetentionDenied&&e.reason?' '+e.reason:''):code==='CURSOR_STALE'?'Restart search.':code==='KEY_REUSED'?'Inspect the previous operation.':code==='NOT_FOUND'?'Check the reference and authorization.':'Retry the same request and key.';
    return {isError:true,content:[{type:'text' as const,text:JSON.stringify({code,next})}]};
  }
}
export function memoryMcp(api:Intake,p:Principal){
  const grants=api.policy.grants.filter(g=>g.profile==='v2'&&g.clientId===p.clientId);
  if(!grants.length||!api.active(p))return;
  const active=!api.policy.ownerId||api.policy.ownerId===p.userId;
  const write=active&&grants.some(g=>g.actions.includes('inbox')&&g.actions.includes('read'));
  const read=active&&grants.some(g=>g.actions.includes('read'));
  const instructions=guidance+' Contract '+api.policy.version+'. '+(active?JSON.stringify(grants.map(({sources,scopes,actions})=>({sources,scopes,actions}))):'No access.');
  return createMcpHandler(()=>{
    const server=new McpServer({name:'brain-companion',version:'2.1.0'},{instructions});
    server.registerResource('policy','brain://policy',{mimeType:'text/plain'},async uri=>({contents:[{uri:uri.href,text:instructions}]}));
    if(write)server.registerTool('remember',{description:'Record one permitted contribution. Keep its source reference, confidence and privacy. No destination needed.',inputSchema:contribution,outputSchema:receipt,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}},
      input=>invoke(receipt,()=>api.remember(p,input)));
    if(read){
      server.registerTool('search',{description:'Find local evidence including newly recorded and unfiled contributions. Check coverage before inferring absence.',inputSchema:querySchema,outputSchema:searchResult,annotations:{readOnlyHint:true,openWorldHint:false}},
        input=>invoke(searchResult,()=>api.search(p,input)));
      server.registerTool('inspect',{description:'Read a permitted capture, operation or historical note by one stable reference.',inputSchema:reference,outputSchema:item,annotations:{readOnlyHint:true,openWorldHint:false}},
        input=>invoke(item,()=>api.inspect(p,input)));
    }
    return server;
  },{legacy:'stateless'});
}
