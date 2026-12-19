import assert from 'node:assert/strict';
import test from 'node:test';
import { plan } from './backup-retention-dryrun.mjs';

const mk = (n, d, extra = {}) => ({ name: n, createdAt: d, ...extra });
test('exact duplicates keep the oldest upload only', () => {
  const r = plan([mk('b', '2026-12-09T09:10:04Z', { sha256: 'x', size: 1 }), mk('a', '2026-12-09T07:49:01Z', { sha256: 'x', size: 1 })]);
  assert.deepEqual(r.remove.map(x => x.name), ['b']);
});
test('newest copy is never removed; old dailies outside 7/4/3 are listed', () => {
  const items = Array.from({ length: 60 }, (_, i) => mk(`n${i}`, new Date(Date.UTC(2026, 11, 19) - i * 864e5).toISOString()));
  const r = plan(items);
  assert.ok(!r.remove.some(x => x.name === 'n0'));
  assert.ok(r.remove.length > 0 && r.keep.length >= 7);
});
test('nothing is removed when every copy is inside the policy', () => {
  assert.equal(plan([mk('a', '2026-12-18T00:00:00Z'), mk('b', '2026-12-19T00:00:00Z')]).remove.length, 0);
});
test('newest drill-passed copy survives', () => {
  const items = Array.from({ length: 90 }, (_, i) => mk(`n${i}`, new Date(Date.UTC(2026, 11, 19) - i * 864e5).toISOString(), i === 80 ? { drillPassed: true } : {}));
  assert.ok(!plan(items).remove.some(x => x.name === 'n80'));
});
