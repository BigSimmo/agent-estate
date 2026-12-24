import test from 'node:test';
import assert from 'node:assert/strict';
import { spendPeriod, summarizeSpend, parseRbaRate, publishSpend, spendCapAud, spendDocument } from './paperclip-spend-meter.mjs';
import { railwayReading } from './paperclip-spend-readers.mjs';
import { formatMorningBrief } from './paperclip-sweeper.mjs';

const period = spendPeriod(Date.parse('2026-12-20T00:00:00+08:00'));
const rate = { rate: 0.5, date: '2026-12-18' };
const makeMeter = (amount, month = period) => summarizeSpend(month,
  { Railway: { amounts: [{ amount, currency: 'AUD' }] } }, null);

test('a configured cap that rounds to zero uses AUD 60, while one cent is valid', () => {
  assert.equal(spendCapAud({ PAPERCLIP_SPEND_CAP_AUD: '0.0049' }), 60);
  assert.equal(spendCapAud({ PAPERCLIP_SPEND_CAP_AUD: '0.005' }), 0.01);
});

test('Perth month boundary and RBA age, partial data, and unknown totals', () => {
  assert.equal(spendPeriod(Date.parse('2026-12-31T15:59:59Z')).month, '2026-12');
  assert.equal(spendPeriod(Date.parse('2026-12-31T16:00:00Z')).month, '2027-01');
  const xml = date => `<title xml:lang="en">AU: 0.5000 USD = 1 AUD ${date} RBA 4.00 pm</title>`;
  assert.deepEqual(parseRbaRate(xml('2026-12-18'), period), rate);
  assert.equal(parseRbaRate(xml('2026-12-12'), period), null);
  assert.equal(parseRbaRate(xml('2026-12-21'), period), null);
  const reading = { 'GCP Paperclip VM': { amounts: [{ amount: 7, currency: 'USD', runRate: true }] },
    Railway: { amounts: [{ amount: 20, currency: 'AUD' }] } };
  assert.equal(summarizeSpend(period, reading, rate).total, 34);
  assert.equal(summarizeSpend(period, reading, rate).forecast, 42.84);
  assert.equal(summarizeSpend(period, reading, null).total, 20);
  assert.equal(summarizeSpend(period, {}, rate).forecast, null);
  assert.equal(makeMeter(0).total, 0);
});

test('Railway list price is informational and the fee is not extrapolated', () => {
  const usage = { total: 14.14, unit: 'USD', range: { start: new Date(period.start).toISOString() } };
  const bill = { currentBill: 20, projectedBill: 21,
    billingPeriod: { start: '2026-12-08T05:00:00Z', end: '2027-01-08T05:00:00Z' } };
  const meter = summarizeSpend(period, { Railway: railwayReading(bill, usage, period) }, rate);
  assert.equal(meter.total, 40);
  assert.equal(meter.forecast, 42);
  assert.match(meter.rows[0].note, /14\.14 calendar-month usage at list price/);
  bill.billingPeriod.start = '2026-11-08T05:00:00Z';
  assert.equal(railwayReading(bill, usage, period).amounts, undefined);
});

test('one unassigned needs=josh alert per monthly threshold, including after a lost response or closure', async () => {
  const docs = new Map();
  const alerts = [];
  let failResponse = true;
  const call = async (method, route, body) => {
    if (route.includes('/documents/')) {
      if (method === 'PUT') {
        assert.equal(body.baseRevisionId, null);
        docs.set(route, { ...body, key: route.split('/').at(-1) });
      }
      return { statusCode: docs.has(route) ? 200 : 404, json: docs.get(route) };
    }
    if (method === 'POST') {
      alerts.push({ ...body, status: 'done' });
      assert.deepEqual(body.kvLabels, { needs: 'josh' });
      assert.equal(body.assigneeUserId, null);
      assert.equal(body.assigneeAgentId, null);
      if (failResponse) {
        failResponse = false;
        throw new Error('connection lost after commit');
      }
      return { statusCode: 201 };
    }
    const title = new URL(route, 'http://local').searchParams.get('q');
    return { statusCode: 200, json: alerts.filter(alert => alert.title === title) };
  };
  const run = (meter, dryRun = false) => publishSpend({ call, companyPath: '/api/companies/c',
    issueId: 'hub', projectId: 'p', meter, dryRun });
  await run(makeMeter(100), true);
  assert.equal(docs.size, 0);
  await run(makeMeter(48));
  assert.equal(alerts.length, 0);
  const nextDay = spendPeriod(period.nowMs + 86_400_000);
  await assert.rejects(run(makeMeter(60, nextDay)), /connection lost/);
  await run(makeMeter(100, nextDay));
  alerts[0].assigneeUserId = 'changed by operator';
  await run(makeMeter(60, spendPeriod(nextDay.nowMs + 86_400_000)));
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].title, /80%/);
  assert.match(alerts[1].title, /100%/);
  await run(makeMeter(49, spendPeriod(Date.parse('2027-01-10T00:00:00+08:00'))));
  assert.equal(alerts.length, 3);
});

test('the normal weekday morning brief includes the same spend summary', () => {
  const summary = makeMeter(40).summary;
  const brief = formatMorningBrief({ issues: [], completed: [], failures: [], agents: [],
    nowMs: Date.parse('2026-12-19T07:00:00+08:00'), spendSummary: summary });
  assert.ok(brief.includes(`## Spend meter\n${summary}\n`));
});

test('the cap comes from one setting: default 60, env override, junk falls back', async () => {
  assert.equal(spendCapAud({}), 60);
  assert.equal(spendCapAud({ PAPERCLIP_SPEND_CAP_AUD: '45' }), 45);
  for (const junk of ['', 'abc', '0', '-5', 'Infinity', 'NaN']) assert.equal(spendCapAud({ PAPERCLIP_SPEND_CAP_AUD: junk }), 60);
  const def = makeMeter(40);
  assert.match(def.summary, /\/ AUD 60\.00\*\*/);
  assert.match(spendDocument(def), /^<!-- spend-cap-aud=60 -->$/m);
  const meter = summarizeSpend(period, { Railway: { amounts: [{ amount: 40, currency: 'AUD' }] } }, null, spendCapAud({ PAPERCLIP_SPEND_CAP_AUD: '45' }));
  assert.match(meter.summary, /\/ AUD 45\.00\*\*/);
  assert.match(spendDocument(meter), /^<!-- spend-cap-aud=45 -->$/m);
  assert.match(spendDocument(meter), /^<!-- spend-forecast-aud=40 -->$/m);
  const alerts = [];
  const docs = new Map();
  const call = async (method, route, body) => {
    if (route.includes('/documents/')) {
      if (method === 'PUT') docs.set(route, { ...body, key: route.split('/').at(-1) });
      return { statusCode: docs.has(route) ? 200 : 404, json: docs.get(route) };
    }
    if (method === 'POST') { alerts.push(body); return { statusCode: 201 }; }
    const title = new URL(route, 'http://local').searchParams.get('q');
    return { statusCode: 200, json: alerts.filter(a => a.title === title).map(a => ({ ...a, projectId: 'p' })) };
  };
  await publishSpend({ call, companyPath: '/api/companies/c', issueId: 'hub', projectId: 'p', meter });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /80% of AUD 45$/);
});

test('the document carries one machine-readable reading below the existing lines, null when unknown', () => {
  const read = meter => {
    const lines = spendDocument(meter).split('\n');
    const found = lines.filter(line => line.startsWith('<!-- spend-reading '));
    assert.equal(found.length, 1);
    assert.equal(lines[2], meter.summary);
    return JSON.parse(found[0].slice('<!-- spend-reading '.length, -' -->'.length));
  };
  assert.deepEqual(read(makeMeter(12.344)), { v: 1, month: '2026-12', aud: 12.34, cap_aud: 60, complete: false,
    as_of: '2026-12-19T16:00:00.000Z' });
  assert.equal(read(summarizeSpend(period, {}, null)).aud, null);
  assert.equal(read(makeMeter(0)).aud, 0);
  const all = Object.fromEntries(makeMeter(0).rows.map(({ service }) =>
    [service, { amounts: [{ amount: 1, currency: 'AUD' }], complete: true }]));
  assert.equal(read(summarizeSpend(period, all, null)).complete, true);
});
