import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DOC_KEY, parseSnapshot, pullSnapshot } from './paperclip-railway-snapshot-pull.mjs';

// Made-up figures in the shape Railway get-bill / get-usage return.
const sample = {
  month: '2026-12', asOf: '2026-12-20T22:30:00.000Z',
  bill: { billingPeriod: { start: '2026-12-08T05:41:25.000Z', end: '2027-01-08T05:41:25.000Z' },
    currentBill: 20, projectedBill: 20, plan: 'pro', extra: 'dropped' },
  usage: { total: 15.2, unit: 'USD', range: { start: '2026-11-30T16:00:00.000Z', end: '2026-12-20T22:30:00.000Z' },
    rows: [{ key: 'container', value: 15 }] },
};
const env = { PAPERCLIP_SPEND_RAILWAY_FILE: '/var/lib/paperclip-spend/railway.json',
  PAPERCLIP_SPEND_HUB_ISSUE_ID: 'hub', PAPERCLIP_SWEEPER_WRITER_KEY: 'synthetic' };
const reply = (status, json) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => json });

test('parses a fenced JSON snapshot and keeps only the reader fields', () => {
  const value = parseSnapshot(`Railway snapshot\n\n\`\`\`json\n${JSON.stringify(sample)}\n\`\`\`\n`);
  assert.equal(value.month, '2026-12');
  assert.equal(value.bill.currentBill, 20);
  assert.equal(value.usage.range.start, '2026-11-30T16:00:00.000Z');
  assert.equal(value.bill.plan, undefined);
  assert.equal(value.usage.rows, undefined);
});

test('rejects incomplete snapshots', () => {
  assert.throws(() => parseSnapshot('no json here'), /no JSON/);
  assert.throws(() => parseSnapshot(JSON.stringify({ ...sample, month: 'Dec' })), /month and asOf/);
  assert.throws(() => parseSnapshot(JSON.stringify({ ...sample, bill: { ...sample.bill, currentBill: '20' } })), /bill/);
  assert.throws(() => parseSnapshot(JSON.stringify({ ...sample, usage: { ...sample.usage, unit: 'AUD' } })), /usage/);
});

test('pulls the hub document and writes the file', async () => {
  let written;
  let requested;
  const result = await pullSnapshot({ env, write: (file, value) => { written = { file, value }; },
    fetcher: async (url, init) => { requested = { url, init }; return reply(200, { body: JSON.stringify(sample) })(); } });
  assert.deepEqual(result, { pulled: true, month: '2026-12', asOf: sample.asOf });
  assert.equal(written.file, env.PAPERCLIP_SPEND_RAILWAY_FILE);
  assert.equal(requested.url, `http://127.0.0.1:3101/api/issues/hub/documents/${DOC_KEY}`);
  assert.equal(requested.init.headers.authorization, 'Bearer synthetic');
});

test('a missing document writes nothing; a failed read or bad snapshot throws', async () => {
  const write = () => assert.fail('must not write');
  assert.equal((await pullSnapshot({ env, write, fetcher: reply(404, {}) })).pulled, false);
  await assert.rejects(pullSnapshot({ env, write, fetcher: reply(500, {}) }), /HTTP 500/);
  await assert.rejects(pullSnapshot({ env, write, fetcher: reply(200, { body: '{}' }) }), /month and asOf/);
});

test('missing settings are named, never read', async () => {
  const result = await pullSnapshot({ env: { PAPERCLIP_SPEND_HUB_ISSUE_ID: 'hub' },
    fetcher: () => assert.fail('must not fetch'), write: () => assert.fail('must not write') });
  assert.deepEqual(result.missing, ['PAPERCLIP_SPEND_RAILWAY_FILE', 'PAPERCLIP_SWEEPER_WRITER_KEY']);
});

test('units use the sweeper environment and run before the 07:00 AWST meter', () => {
  const service = readFileSync(new URL('./paperclip-railway-snapshot-pull.service', import.meta.url), 'utf8');
  const timer = readFileSync(new URL('./paperclip-railway-snapshot-pull.timer', import.meta.url), 'utf8');
  assert.match(service, /^EnvironmentFile=\/etc\/paperclip\/paperclip\.env$/m);
  assert.match(service, /^ExecStart=\/usr\/bin\/node \/opt\/paperclip\/services\/paperclip-railway-snapshot-pull\.mjs$/m);
  assert.match(service, /^StateDirectory=paperclip-spend$/m);
  assert.match(timer, /^OnCalendar=\*-\*-\* 06:45:00 Australia\/Perth$/m);
});

test('the written file feeds the spend reader and counts the Railway bill', async () => {
  const { mkdtempSync, readFileSync: read, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { writeAtomic } = await import('./paperclip-railway-snapshot-pull.mjs');
  const { spendReaders } = await import('./paperclip-spend-readers.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'railway-snap-'));
  try {
    const file = join(dir, 'sub', 'railway.json');
    writeAtomic(file, parseSnapshot(JSON.stringify(sample)));
    assert.deepEqual(readdirSync(join(dir, 'sub')), ['railway.json']);
    assert.equal(JSON.parse(read(file, 'utf8')).bill.currentBill, 20);
    const period = { month: '2026-12', start: Date.parse('2026-11-30T16:00:00.000Z'), nowMs: Date.parse('2026-12-20T23:00:00.000Z') };
    const reading = await spendReaders({ PAPERCLIP_SPEND_RAILWAY_FILE: file }).Railway(period);
    assert.equal(reading.amounts?.[0]?.amount, 20);
    const stale = await spendReaders({ PAPERCLIP_SPEND_RAILWAY_FILE: file }).Railway({ ...period, nowMs: period.nowMs + 2 * 86_400_000 });
    assert.equal(stale.amounts, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('errors never include the writer key', async () => {
  const fetcher = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3101'); };
  await assert.rejects(pullSnapshot({ env, fetcher, write: () => {} }), error => !error.message.includes('synthetic'));
});
