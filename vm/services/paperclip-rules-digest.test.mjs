import test from 'node:test';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { run, readReceipt, DOC_KEY } from './paperclip-rules-digest.mjs';

const SHA = 'a'.repeat(40);
const KEY = 'synthetic-secret-key-123';
const env = { PAPERCLIP_RULES_ISSUE_ID: 'JOSA-1', PAPERCLIP_RULES_WRITER_KEY: KEY, RULES_DIR: '/r', RULES_RECEIPT: '/rc.json' };
const corePath = join(env.RULES_DIR, 'core.md');
const CORE = '# Core\nRule one.\n';
const CSHA = createHash('sha256').update(CORE).digest('hex');
const NOW = Date.parse('2026-12-20T05:00:00Z');
const CHECKED = '2026-12-20T04:30:00Z';
const receipt = (o = {}) => JSON.stringify({ schema: 1, status: 'installed', commit: SHA, installed_utc: '2026-12-20T01:02:03Z',
  checked_utc: CHECKED, files: [{ path: 'core.md', dest: '/opt/ai-rules/core.md', sha256: CSHA }], ...o });
const reader = (files) => (p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; };
const files = (o = {}) => ({ '/rc.json': receipt(), [corePath]: CORE, ...o });
const res = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json });
function fake(replies) {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url, ...init }); return replies.shift()(init); };
  return { fetcher, calls };
}
const capture = () => { const out = []; return { out, log: (m) => out.push(m) }; };
const doc = (sha, rev = 'r1', checked = CHECKED) => ({ body: `h, checked ${checked}. x\n<!-- rules-sha256: ${sha} -->\ny`, latestRevisionId: rev });

test('unchanged: marker matches, no write', async () => {
  const { fetcher, calls } = fake([() => res(200, doc(CSHA))]);
  const c = capture();
  assert.equal(await run({ now: () => NOW, env, fetcher, read: reader(files()), log: c.log }), 'unchanged');
  assert.equal(calls.length, 1);
  assert.deepEqual(c.out, ['unchanged']);
});

test('create on 404 without baseRevisionId, then verify', async () => {
  let written;
  const { fetcher, calls } = fake([() => res(404, {}), (i) => { written = JSON.parse(i.body); return res(200, {}); },
    () => res(200, { body: written.body, latestRevisionId: 'r1' })]);
  assert.equal(await run({ now: () => NOW, env, fetcher, read: reader(files()), log: () => {} }), 'updated');
  assert.equal(calls[1].method, 'PUT');
  assert.equal(written.baseRevisionId, null);
  assert.equal(written.format, 'markdown');
  assert.match(calls[1].url, new RegExp(`/documents/${DOC_KEY}$`));
  assert.match(written.body, /^Shared rules for every agent\. Source: ai-rules aaaaaaa, installed 2026-12-20T01:02:03Z, checked 2026-12-20T04:30:00Z\./);
  assert.ok(written.body.includes(`<!-- rules-sha256: ${CSHA} -->`));
  assert.ok(written.body.includes('# Core\nRule one.'));
});

test('update sends baseRevisionId', async () => {
  let written;
  const { fetcher } = fake([() => res(200, doc('b'.repeat(40), 'rev9')), (i) => { written = JSON.parse(i.body); return res(200, {}); },
    () => res(200, { body: written.body })]);
  assert.equal(await run({ now: () => NOW, env, fetcher, read: reader(files()), log: () => {} }), 'updated');
  assert.equal(written.baseRevisionId, 'rev9');
});

test('verify failure throws', async () => {
  const { fetcher } = fake([() => res(404, {}), () => res(200, {}), () => res(200, doc('c'.repeat(40)))]);
  await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(files()), log: () => {} }), /could not be verified/);
});

test('failed write throws', async () => {
  const { fetcher } = fake([() => res(404, {}), () => res(409, {})]);
  await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(files()), log: () => {} }), /write failed \(HTTP 409\)/);
});

test('bad receipts refuse without any request', async () => {
  for (const bad of ['', 'not json', receipt({ status: 'refused' }), receipt({ status: 'waiting-canary-overdue' }), receipt({ status: 'waiting-canary', checked_utc: '2026-12-20T02:59:00Z' }), receipt({ status: 'waiting-canary', checked_utc: undefined }), receipt({ commit: 'abc' }), receipt({ installed_utc: 'x' }), receipt({ checked_utc: undefined })]) {
    const { fetcher, calls } = fake([]);
    await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(files({ '/rc.json': bad })), log: () => {} }), /receipt/);
    assert.equal(calls.length, 0);
  }
  assert.throws(() => readReceipt('/nope', reader({})), /missing or unparsable/);
});

test('a rules version still on trial is a normal finish: nothing read or written', async () => {
  const { fetcher, calls } = fake([]);
  const c = capture();
  const waiting = receipt({ status: 'waiting-canary', commit: '', installed_utc: '', files: [] });
  assert.equal(await run({ now: () => NOW, env, fetcher, read: reader(files({ '/rc.json': waiting })), log: c.log }), 'waiting');
  assert.equal(calls.length, 0);
  assert.match(c.out[0], /waiting for the rules trial/);
});

test('missing or empty core.md refuses', async () => {
  for (const f of [{ [corePath]: '  \n' }, null]) {
    const base = files(f ?? {}); if (!f) delete base[corePath];
    const { fetcher, calls } = fake([]);
    await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(base), log: () => {} }), /core\.md/);
    assert.equal(calls.length, 0);
  }
});

test('dry-run prints body, makes no request', async () => {
  const { fetcher, calls } = fake([]);
  const c = capture();
  assert.equal(await run({ now: () => NOW, env, fetcher, read: reader(files()), log: c.log, dryRun: true }), 'dry-run');
  assert.equal(calls.length, 0);
  assert.match(c.out[0], /rules-sha256/);
});

test('issue id required; sweeper key is the fallback', async () => {
  await assert.rejects(run({ now: () => NOW, env: { ...env, PAPERCLIP_RULES_ISSUE_ID: '' }, read: reader(files()) }), /ISSUE_ID/);
  const { fetcher, calls } = fake([() => res(200, doc(CSHA))]);
  const e = { ...env, PAPERCLIP_RULES_WRITER_KEY: '', PAPERCLIP_SWEEPER_WRITER_KEY: 'fallback-key' };
  await run({ now: () => NOW, env: e, fetcher, read: reader(files()), log: () => {} });
  assert.equal(calls[0].headers.authorization, 'Bearer fallback-key');
});

test('key never appears in output or errors', async () => {
  const c = capture();
  const { fetcher } = fake([() => res(404, {}), () => res(500, {})]);
  let msg = '';
  await run({ now: () => NOW, env, fetcher, read: reader(files()), log: c.log }).catch((e) => { msg = e.message; });
  const { fetcher: f2 } = fake([() => res(404, {}), () => res(200, {}), () => res(200, {})]);
  await run({ now: () => NOW, env, fetcher: f2, read: reader(files()), log: c.log }).catch((e) => { msg += e.message; });
  await run({ now: () => NOW, env, read: reader(files()), log: c.log, dryRun: true });
  assert.ok(!(msg + c.out.join('\n')).includes(KEY));
});

test('core.md differing from the receipt hash refuses, no request', async () => {
  const { fetcher, calls } = fake([]);
  await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(files({ [corePath]: '# New\n' })), log: () => {} }), /does not match the receipt/);
  assert.equal(calls.length, 0);
});

test('receipt without a core.md entry refuses', async () => {
  for (const f of [[], [{ path: 'other.md', sha256: CSHA }], [{ path: 'core.md' }]]) {
    const { fetcher, calls } = fake([]);
    await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(files({ '/rc.json': receipt({ files: f }) })), log: () => {} }), /no sha256 for core\.md/);
    assert.equal(calls.length, 0);
  }
});

test('stale checked_utc refuses; env overrides the limit', async () => {
  const old = receipt({ checked_utc: '2026-12-20T02:30:00Z' }); // 2.5h before NOW
  const { fetcher, calls } = fake([]);
  await assert.rejects(run({ now: () => NOW, env, fetcher, read: reader(files({ '/rc.json': old })), log: () => {} }), /more than 120 minutes/);
  assert.equal(calls.length, 0);
  const f2 = fake([() => res(200, doc(CSHA, 'r1', '2026-12-20T02:30:00Z'))]);
  assert.equal(await run({ now: () => NOW, env: { ...env, RULES_MAX_CHECK_AGE_MIN: '240' }, fetcher: f2.fetcher, read: reader(files({ '/rc.json': old })), log: () => {} }), 'unchanged');
});

test('same sha with checked time under 12h behind: no write; over 12h behind: rewrite', async () => {
  const recent = fake([() => res(200, doc(CSHA, 'r1', '2026-12-19T18:00:00Z'))]); // 10.5h behind
  assert.equal(await run({ now: () => NOW, env, fetcher: recent.fetcher, read: reader(files()), log: () => {} }), 'unchanged');
  let written;
  const old = fake([() => res(200, doc(CSHA, 'r7', '2026-12-19T16:00:00Z')), (i) => { written = JSON.parse(i.body); return res(200, {}); },
    () => res(200, { body: written.body })]); // 12.5h behind
  assert.equal(await run({ now: () => NOW, env, fetcher: old.fetcher, read: reader(files()), log: () => {} }), 'updated');
  assert.equal(written.baseRevisionId, 'r7');
  assert.match(written.body, /checked 2026-12-20T04:30:00Z/);
});
