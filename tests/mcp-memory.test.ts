import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BrainStore} from '../server/store.ts';
import {createMemoryMcp} from '../server/mcp.ts';
import {intakePolicySchema} from '../server/policy.ts';

test('V2 writers see three tools, read-only agents discover the same Inbox without a model',async t=>{
 const root=await mkdtemp(join(tmpdir(),'memory-mcp-'));
 const policy=intakePolicySchema.parse({version:'v2',ownerId:'owner',vaultReaders:['writer'],grants:['writer','reader'].map(clientId=>({
   clientId,sources:['urn:demo:'],scopes:['personal'],actions:clientId==='writer'?['read','inbox']:['read'],profile:'v2',content:'approved_synthesis'
 }))});
 const store=new BrainStore({vault:join(root,'vault'),data:join(root,'state'),intakePolicy:policy,writeMode:'inbox-first',judge:async()=>{throw Error('offline')}});
 t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
 const call=async (clientId:string,name?:string,args:object={})=>{
   const client=createMemoryMcp(store,'friendly',{userId:'owner',clientId});
   const request=new Request('https://brain.test/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:args}:{}})});
   const text=await (await client.fetch(request)).text(),body=JSON.parse(text.split('\n').find(s=>s.startsWith('data:'))?.slice(5)??text);
   return body.result??body.error;
 };
 assert.deepEqual((await call('writer')).tools.map((x:any)=>x.name),['remember','search','inspect']);
 assert.deepEqual((await call('reader')).tools.map((x:any)=>x.name),['search','inspect']);
 const input={text:'The experiment is complete',idempotencyKey:'test-delivery',source:{system:'user',ref:'urn:demo:3',observedAt:'2026-12-02T12:00:00Z'},privacy:{scope:'personal',sensitivity:'normal',portability:'private',containsClientData:false}};
 const saved=await call('writer','remember',input);
 assert.equal(saved.structuredContent?.status,'inbox',JSON.stringify(saved));
 const id=saved.structuredContent.memoryId;
 assert.equal((await call('writer','remember',input)).structuredContent.memoryId,id);
 assert.equal((await call('reader','search',{query:'experiment'})).structuredContent.items[0].memoryId,id);
 assert.equal((await call('reader','inspect',{memoryId:id})).structuredContent.text,input.text);
 assert.equal((await call('reader','remember',input)).structuredContent,undefined);
 assert.equal((await call('writer','remember',{...input,text:'different'})).isError,true);
 await writeFile(join(store.vault,'Existing.md'),'# Earlier record\nAn experiment');
 await store.index.refresh();
 assert.equal((await call('reader','search',{query:'experiment'})).structuredContent.items.length,1);
 const page=(await call('writer','search',{query:'experiment',limit:1})).structuredContent;
 const history=(await call('writer','search',{query:'experiment',limit:1,cursor:page.nextCursor})).structuredContent.items[0];
 assert.equal(history.path,'Existing.md');
 assert.match((await call('writer','inspect',{memoryId:history.memoryId})).structuredContent.text,/Earlier record/);
 assert.equal((await call('reader','inspect',{path:history.path})).isError,true);
 await writeFile(join(store.vault,'Existing.md'),'Earlier edited experiment');
 await store.index.refresh();
 assert.equal((await call('writer','inspect',{path:history.path})).structuredContent.memoryId,history.memoryId);
 assert.equal((await call('writer','search',{query:'experiment',cursor:page.nextCursor})).isError,true);
});
