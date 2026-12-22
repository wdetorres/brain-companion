// Migration acceptance tests. Bind fixture IDs only in the test adapter.
// Run with node --test tests/inbox-acceptance.test.mjs. Synthetic files only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BrainStore } from '../server/store.ts';

const policy = {
  version: 'fixture-v2',
  grants: [
    { clientId: 'fixture', sources: ['urn:demo:'], scopes: ['personal', 'career', 'finance', 'work-demo'],
      content: 'approved_synthesis', actions: ['inbox', 'read'] },
    { clientId: 'reader', sources: ['urn:demo:'], scopes: ['personal', 'career', 'finance', 'work-demo'],
      content: 'approved_synthesis', actions: ['read'] }
  ]
};

class FixtureStore extends BrainStore {
  remember(input, clientId) {
    return this.asPrincipal({ userId:'owner', clientId }, () => super.remember(input, clientId));
  }
  search(query, limit, category, clientId) {
    return this.asPrincipal({ userId:'owner', clientId }, () => super.search(query, limit, category));
  }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'brain-intake-'));
  const vault = join(root, 'vault');
  await mkdir(join(vault, '00 Inbox'), { recursive: true });
  let calls = 0;
  const external = async () => { calls++; throw Error('offline'); };
  const options = { vault, data: join(root, 'state'), writeMode: 'inbox-first',
    allowPrivatePersonalStorage: true, intakePolicy: policy, judge: external,
    writeAssessor: external, recallJudge: external, connectionJudge: external };
  let store = new FixtureStore(options);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
    assert.equal(calls, 0, 'capture and search must be independent of model availability');
  });
  return { vault, store, reopen() { store.close(); store = new FixtureStore(options); return store; } };
}

function input(scope, sensitivity, clientData = false) {
  const key = 'example-' + scope + '-' + sensitivity;
  return {
    path: '00 Inbox/' + key + '.md', expectedRevision: null, idempotencyKey: key,
    markdown: ['---', 'scope: ' + scope, 'sensitivity: ' + sensitivity,
      'portability: private', 'contains_client_data: ' + clientData, '---',
      '# Synthetic evidence', 'exampleevidence'].join('\n'),
    sources: [{title: 'Synthetic', uri: 'urn:demo:' + key, observedAt: '2026-01-01T00:00:00Z'}]
  };
}

// Trusted fixture subjects stand in for the authenticated adapter, never for tool arguments.
for (const [scope, sensitivity] of [['personal','normal'], ['personal','high'], ['personal','private'],
    ['career','normal'], ['career','internal'], ['finance','private'], ['work-demo','internal']]) {
  test('admit verified synthesis and preserve labels — ' + scope + '/' + sensitivity, async t => {
    const f = await fixture(t);
    const note = input(scope, sensitivity);
    const op = await f.store.remember(note, 'fixture');
    assert.equal(op.status, 'applied', op.reason);
    assert.equal(await readFile(join(f.vault, note.path), 'utf8'), note.markdown);
    assert.equal((await f.store.search('exampleevidence', 5, undefined, 'reader'))[0]?.path, note.path);
    const again = f.reopen();
    assert.equal((await again.remember(note, 'fixture')).id, op.id);
    assert.equal((await again.listWork({kind:'inbox'})).length, 1);
    assert.equal((await again.listWork({kind:'proposal'})).length, 0);
  });
}

test('denied material creates neither a retained payload nor an approval loop', async t => {
  const f = await fixture(t);
  const note = input('work-demo', 'internal', true);
  note.markdown += '\nsyntheticdeniedbody';
  note.sources[0].excerpt = 'syntheticdeniedexcerpt';
  const responses = [];
  for (let i = 0; i < 2; i++) {
    try {
      responses.push(await f.store.remember(note, 'fixture'));
    } catch (error) {
      if (error.code !== 'RETENTION_DENIED') throw error;
      responses.push({ code: error.code, message: error.message });
    }
  }
  const db = f.reopen();
  await assert.rejects(readFile(join(f.vault, note.path)), { code: 'ENOENT' });
  const rows = db.db.prepare('SELECT payload FROM operations').all();
  assert.doesNotMatch(JSON.stringify(rows), /syntheticdenied(body|excerpt)/);
  assert.equal((await db.listWork({kind:'proposal'})).length, 0);
  assert.equal((await db.search('syntheticdeniedbody', 5, undefined, 'reader')).length, 0);
  assert.doesNotMatch(JSON.stringify(responses), /syntheticdenied(body|excerpt)/);
  for (const r of responses) assert.equal(r.code, 'RETENTION_DENIED');
});
