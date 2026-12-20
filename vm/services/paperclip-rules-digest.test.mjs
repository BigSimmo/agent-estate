import test from 'node:test';
import assert from 'node:assert/strict';
import { run, readReceipt, DOC_KEY } from './paperclip-rules-digest.mjs';

const SHA = 'a'.repeat(40);
const KEY = 'synthetic-secret-key-123';
const env = { PAPERCLIP_RULES_ISSUE_ID: 'JOSA-1', PAPERCLIP_RULES_WRITER_KEY: KEY, RULES_DIR: '/r', RULES_RECEIPT: '/rc.json' };
const receipt = (o = {}) => JSON.stringify({ schema: 1, status: 'installed', commit: SHA, installed_utc: '2026-12-20T01:02:03Z', ...o });
const reader = (files) => (p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; };
const files = (o = {}) => ({ '/rc.json': receipt(), '/r/core.md': '# Core\nRule one.\n', ...o });
const res = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json });
function fake(replies) {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url, ...init }); return replies.shift()(init); };
  return { fetcher, calls };
}
const capture = () => { const out = []; return { out, log: (m) => out.push(m) }; };
const doc = (sha, rev = 'r1') => ({ body: `x\n<!-- rules-sha: ${sha} -->\ny`, latestRevisionId: rev });

test('unchanged: marker matches, no write', async () => {
  const { fetcher, calls } = fake([() => res(200, doc(SHA))]);
  const c = capture();
  assert.equal(await run({ env, fetcher, read: reader(files()), log: c.log }), 'unchanged');
  assert.equal(calls.length, 1);
  assert.deepEqual(c.out, ['unchanged']);
});

test('create on 404 without baseRevisionId, then verify', async () => {
  let written;
  const { fetcher, calls } = fake([() => res(404, {}), (i) => { written = JSON.parse(i.body); return res(200, {}); },
    () => res(200, { body: written.body, latestRevisionId: 'r1' })]);
  assert.equal(await run({ env, fetcher, read: reader(files()), log: () => {} }), 'updated');
  assert.equal(calls[1].method, 'PUT');
  assert.ok(!('baseRevisionId' in written));
  assert.equal(written.format, 'markdown');
  assert.match(calls[1].url, new RegExp(`/documents/${DOC_KEY}$`));
  assert.match(written.body, /^Shared rules for every agent\. Source: ai-rules aaaaaaa, installed 2026-12-20T01:02:03Z\./);
  assert.ok(written.body.includes(`<!-- rules-sha: ${SHA} -->`));
  assert.ok(written.body.includes('# Core\nRule one.'));
});

test('update sends baseRevisionId', async () => {
  let written;
  const { fetcher } = fake([() => res(200, doc('b'.repeat(40), 'rev9')), (i) => { written = JSON.parse(i.body); return res(200, {}); },
    () => res(200, { body: written.body })]);
  assert.equal(await run({ env, fetcher, read: reader(files()), log: () => {} }), 'updated');
  assert.equal(written.baseRevisionId, 'rev9');
});

test('verify failure throws', async () => {
  const { fetcher } = fake([() => res(404, {}), () => res(200, {}), () => res(200, doc('c'.repeat(40)))]);
  await assert.rejects(run({ env, fetcher, read: reader(files()), log: () => {} }), /could not be verified/);
});

test('failed write throws', async () => {
  const { fetcher } = fake([() => res(404, {}), () => res(409, {})]);
  await assert.rejects(run({ env, fetcher, read: reader(files()), log: () => {} }), /write failed \(HTTP 409\)/);
});

test('bad receipts refuse without any request', async () => {
  for (const bad of ['', 'not json', receipt({ status: 'refused' }), receipt({ commit: 'abc' }), receipt({ installed_utc: 'x' })]) {
    const { fetcher, calls } = fake([]);
    await assert.rejects(run({ env, fetcher, read: reader(files({ '/rc.json': bad })), log: () => {} }), /receipt/);
    assert.equal(calls.length, 0);
  }
  assert.throws(() => readReceipt('/nope', reader({})), /missing or unparsable/);
});

test('missing or empty core.md refuses', async () => {
  for (const f of [{ '/r/core.md': '  \n' }, null]) {
    const base = files(f ?? {}); if (!f) delete base['/r/core.md'];
    const { fetcher, calls } = fake([]);
    await assert.rejects(run({ env, fetcher, read: reader(base), log: () => {} }), /core\.md/);
    assert.equal(calls.length, 0);
  }
});

test('dry-run prints body, makes no request', async () => {
  const { fetcher, calls } = fake([]);
  const c = capture();
  assert.equal(await run({ env, fetcher, read: reader(files()), log: c.log, dryRun: true }), 'dry-run');
  assert.equal(calls.length, 0);
  assert.match(c.out[0], /rules-sha/);
});

test('issue id required; sweeper key is the fallback', async () => {
  await assert.rejects(run({ env: { ...env, PAPERCLIP_RULES_ISSUE_ID: '' }, read: reader(files()) }), /ISSUE_ID/);
  const { fetcher, calls } = fake([() => res(200, doc(SHA))]);
  const e = { ...env, PAPERCLIP_RULES_WRITER_KEY: '', PAPERCLIP_SWEEPER_WRITER_KEY: 'fallback-key' };
  await run({ env: e, fetcher, read: reader(files()), log: () => {} });
  assert.equal(calls[0].headers.authorization, 'Bearer fallback-key');
});

test('key never appears in output or errors', async () => {
  const c = capture();
  const { fetcher } = fake([() => res(404, {}), () => res(500, {})]);
  let msg = '';
  await run({ env, fetcher, read: reader(files()), log: c.log }).catch((e) => { msg = e.message; });
  const { fetcher: f2 } = fake([() => res(404, {}), () => res(200, {}), () => res(200, {})]);
  await run({ env, fetcher: f2, read: reader(files()), log: c.log }).catch((e) => { msg += e.message; });
  await run({ env, read: reader(files()), log: c.log, dryRun: true });
  assert.ok(!(msg + c.out.join('\n')).includes(KEY));
});
