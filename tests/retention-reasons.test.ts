import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrainStore} from '../server/store.ts';
import {RetentionDenied} from '../server/policy.ts';

async function fixture(t:any){
  const root=await mkdtemp(join(tmpdir(),'retention-reasons-')),vault=join(root,'vault');
  await mkdir(join(vault,'00 Inbox'),{recursive:true});
  const store=new BrainStore({vault,data:join(root,'state'),writeMode:'inbox-first',allowPrivateSynthesis:true,privateScopes:['personal','career','finance'],
    writeAssessor:async()=>{throw Error('Unexpected assessor call');},judge:async()=>{throw Error('Jev unavailable');}});
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  return store;
}
// Mirrors a real refused sync save: allowed labels, but a Gmail link that
// selects the mailbox with ?authuser=<email>.
const note=(uri:string,scope='finance')=>({path:'00 Inbox/Synthetic address update.md',expectedRevision:null,idempotencyKey:'reason-'+scope+uri.length,
  markdown:`---\nscope: ${scope}\nportability: private\nsensitivity: private\ncontains_client_data: false\nsources:\n  - title: "Synthetic approval"\n    uri: "${uri}"\n    observedAt: "2026-12-23T00:00:00Z"\n---\n# Synthetic address update\nThe registration update was approved.`,
  sources:[{title:'Synthetic approval',uri,observedAt:'2026-12-23T00:00:00Z',excerpt:'The update has been approved.'}]});
const owner={userId:'owner',clientId:'agent'};
const as=<T>(store:BrainStore,fn:()=>T)=>store.asPrincipal(owner,fn);
const withEmail='https://mail.google.com/mail/?authuser=someone@example.com#all/thread-f:123|msg-f:456';
const withoutEmail='https://mail.google.com/mail/u/0/#all/thread-f:123|msg-f:456';

test('a Gmail link with the mailbox email address now saves',async t=>{
  const store=await fixture(t);
  assert.equal((await as(store,()=>store.remember(note(withEmail),'Agent'))).status,'applied');
});
test('a password in the note is still refused, and the refusal says why without repeating it',async t=>{
  const store=await fixture(t);
  const input=note(withoutEmail);
  await assert.rejects(as(store,()=>store.remember({...input,markdown:input.markdown+'\nWifi password: syntheticsecret99'},'Agent')),(e:unknown)=>{
    assert.ok(e instanceof RetentionDenied);assert.equal(e.code,'RETENTION_DENIED');
    assert.match(e.message,/The note text or front matter contains a password, code or other secret/);
    assert.doesNotMatch(e.message,/syntheticsecret99/);
    return true;
  });
});
test('a private finance note with a plain Gmail link saves',async t=>{
  const store=await fixture(t);
  assert.equal((await as(store,()=>store.remember(note(withoutEmail),'Agent'))).status,'applied');
});
test('labels outside the allowed scopes are named in the refusal',async t=>{
  const store=await fixture(t);
  await assert.rejects(as(store,()=>store.remember(note(withoutEmail,'health'),'Agent')),/privacy labels are not allowed for storage: scope "health"/);
});
