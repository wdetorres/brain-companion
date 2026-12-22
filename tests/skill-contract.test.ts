import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parse} from 'yaml';
import {parseNote} from '../server/vault.ts';
import {BrainStore, rememberSchema} from '../server/store.ts';

test('the guide shows a sourced standalone Inbox stage with the filing intent outside Markdown', async t => {
  const guide = await readFile('docs/agent-guide.md','utf8');
  const [v2,legacy] = guide.split('## Legacy clients');
  assert.doesNotMatch(v2,/filingIntent|legacyInbox/);
  const example = legacy.match(/^```yaml\n([\s\S]+?)^```/m);
  assert.ok(example,'Provide a synthetic automatic Inbox request');
  const request = rememberSchema.parse(parse(example[1]));
  assert.equal(request.filingIntent,'auto');
  assert.equal(request.expectedRevision,null);
  assert.match(request.path,/^00 Inbox\/.+\.md$/);
  assert.match(request.markdown,/^confidence: verified$/m);
  assert.match(request.markdown,/^status: inbox$/m);
  assert.doesNotMatch(request.markdown,/review_reason|filingIntent/);
  const note = parseNote(request.path, request.markdown, '');
  assert.equal(note.invalidPrivacy,false);
  assert.equal(note.privacy?.containsClientData,false);
  assert.equal(note.privacy?.portability,'private');
  assert.equal(note.assessmentAllowed,false);
  assert.ok(note.category);
  assert.ok(note.sources.length);
  assert.deepEqual(note.sources,request.sources);

  const root = await mkdtemp(join(tmpdir(),'skill-fixture-'));
  const store = new BrainStore({
    vault:join(root,'vault'), data:join(root,'state'), writeMode:'inbox-first',
    allowPrivateSynthesis:true, judge:async () => { throw Error('unexpected external assessment'); }
  });
  t.after(async () => { store.close(); await rm(root,{recursive:true,force:true}); });
  store.filing = {legacyInbox:true,mode:'test',schedule:'test',providerConfigured:false};
  await store.asPrincipal({userId:'owner',clientId:'example'}, async () => {
    const saved = await store.remember(request,'example');
    assert.equal(saved.status,'applied');
    assert.equal(saved.filingIntent,'auto');
    assert.equal((await store.remember(request,'example')).id,saved.id);
    assert.equal((await store.operation(saved.id))?.revision,note.revision);
    assert.equal((await store.inspect(saved.path)).markdown,request.markdown);
    assert.equal((await store.search('offline'))[0]?.revision,note.revision);
  });
});

test('portable workflows reserve automatic filing for the enabled legacy Inbox', async () => {
  const manifest = JSON.parse(await readFile('skills/.claude-plugin/plugin.json','utf8'));
  assert.equal(manifest.version,'0.5.0');
  for(const skill of manifest.skills) {
    const content = await readFile('skills/'+skill+'/SKILL.md','utf8');
    const [before,legacy] = content.split('## Legacy ');
    assert.doesNotMatch(before,/filingIntent|legacyInbox/);
    assert.match(legacy,/brain_status\.filing\.legacyInbox/);
  }
  const capture = await readFile('skills/brain-capture/SKILL.md','utf8');
  assert.match(capture,/false or absent, omit the field/);
  assert.match(capture,/Never `promote` .*automatic stage/);
  assert.match(capture,/filingIntent: "manual"/);
});
