import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { freshestRailway, spendReaders } from './paperclip-spend-readers.mjs';
import { spendPeriod } from './paperclip-spend-meter.mjs';

const period = spendPeriod(Date.parse('2026-12-28T06:00:00Z'));
const reading = (amount, age) => ({
  month: period.month, asOf: new Date(period.nowMs - age * 3600000).toISOString(),
  bill: { billingPeriod: { start: '2026-12-08T00:00:00Z', end: '2027-01-08T00:00:00Z' },
    currentBill: amount, projectedBill: amount + 1 },
  usage: { total: 90, unit: 'USD', range: { start: new Date(period.start).toISOString() } },
});

test('Railway counts a single, newest valid bill regardless of producer order', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rail-fresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hub = join(dir, 'hub.json'), pc = join(dir, 'pc.json');
  const save = (file, data) => writeFile(file, JSON.stringify(data));
  const read = () => freshestRailway([hub, pc], period);
  await save(pc, reading(20, 3));
  const expectPC = async () => assert.deepEqual((await read()).amounts,
    [{ amount: 20, currency: 'USD', projected: 21 }]);
  await expectPC();
  await writeFile(hub, '{');
  await expectPC();
  for (const invalid of [reading(1, 25), reading(1, -1), { ...reading(1, 0), month: '2026-11' },
    { ...reading(1, 0), usage: null }, reading(1, 5)]) {
    await save(hub, invalid);
    await expectPC();
  }
  await save(hub, reading(22, 1));
  assert.equal((await read()).amounts[0].amount, 22);
  await save(pc, reading(25, 1));
  assert.equal((await read()).amounts[0].amount, 22);
  await save(pc, reading(25, 25));
  await save(hub, reading(22, 25));
  assert.equal((await read()).amounts, undefined);
  assert.equal((await spendReaders({}).Railway(period)).amounts, undefined);
  await save(pc, reading(20, 3));
  assert.equal((await spendReaders({ PAPERCLIP_SPEND_RAILWAY_FILE: hub }).Railway(period)).amounts, undefined);
});
