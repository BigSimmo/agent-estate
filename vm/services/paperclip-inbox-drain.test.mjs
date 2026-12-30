import test from 'node:test';
import assert from 'node:assert/strict';
import { drainInbox } from './paperclip-inbox-drain.mjs';

test('fresh drain pulse is a no-op; stale pulse flushes only with --apply', async () => {
  const now = Date.parse('2026-12-30T09:00:00Z');
  const fresh = await drainInbox({
    apply: true, nowMs: now, token: 'tok', hub: 'https://hub.test',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health')) return { ok: true, json: async () => ({ inboxDrainCompletedAt: '2026-12-30T08:50:00Z' }) };
      throw new Error('should not flush');
    },
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.reason, 'fresh');

  let flushed = 0;
  const staleDry = await drainInbox({
    apply: false, nowMs: now, token: 'tok', hub: 'https://hub.test',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health')) return { ok: true, json: async () => ({ inboxDrainCompletedAt: '2026-12-30T08:00:00Z' }) };
      flushed += 1;
      return { ok: true };
    },
  });
  assert.equal(staleDry.reason, 'dry_run');
  assert.equal(flushed, 0);

  const staleLive = await drainInbox({
    apply: true, nowMs: now, token: 'tok', hub: 'https://hub.test',
    fetchImpl: async (url, opts) => {
      if (String(url).endsWith('/health')) return { ok: true, json: async () => ({ inboxDrainCompletedAt: '2026-12-30T08:00:00Z' }) };
      assert.equal(opts.method, 'POST');
      assert.equal(String(opts.headers.authorization).includes('tok'), true);
      flushed += 1;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(staleLive.flushed, true);
  assert.equal(flushed, 1);
});
