// The hub's real reply shapes (fixtures/hub-estop-replies.json, printed by the hub's own handler) through the whole chain on
// this side: the relay reads the hub, the marker it leaves is read by everything else. Made-up data, temp folders, no network.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkFreezeMarker as runHelperFreeze } from '../../pc/adapters/paperclip-run-helper.mjs';
import { relayOnce } from './paperclip-hub-estop-relay.mjs';
import { readEstop } from './paperclip-ops-common.mjs';

const { replies } = JSON.parse(readFileSync(new URL('./fixtures/hub-estop-replies.json', import.meta.url), 'utf8'));

/** The same reply as if the hub had just made it: every time in it moves by the same amount. */
function fresh(reply) {
  const by = Date.now() - Date.parse(reply.server_time);
  return JSON.parse(JSON.stringify(reply), (_key, v) =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v) ? new Date(Date.parse(v) + by).toISOString() : v);
}

function rig(t, name, { keyed = true, roster = [{ id: 'id-1', name: 'alpha', status: 'idle' }] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ESTOP');
  const env = keyed ? { EDGE_HUB_TOKEN_FILE: path.join(dir, 'made-up'), PAPERCLIP_API_KEY: 'made-up', PAPERCLIP_COMPANY_ID: 'company' } : {};
  if (keyed) writeFileSync(env.EDGE_HUB_TOKEN_FILE, 'made-up');
  const r = { dir, file, name, roster, edit: (body) => body };
  const answer = (body) => ({ status: 200, text: async () => JSON.stringify(body), json: async () => body });
  r.poll = () => relayOnce({ env, file, clearAfterStopMs: -Infinity, fetchImpl: async (url, init) => {
    if (String(url).endsWith('/api/estop/state')) return answer(r.edit(fresh(replies[r.name].public)));
    if (String(url).endsWith('/api/estop')) return answer(r.edit(fresh(replies[r.name].keyed)));
    if (init.method === 'POST') { r.roster[0].status = 'paused'; return answer({}); }
    return answer(r.roster);
  } });
  /** What each reader on the server says: is it stopped? */
  r.readers = () => ({
    shared: readEstop(file).active,
    runHelper: runHelperFreeze({ freezeDir: dir, env: { PAPERCLIP_ESTOP_FILE: file } }).frozen,
  });
  return r;
}
const all = (stopped) => ({ shared: stopped, runHelper: stopped });
const onServer = { skip: process.platform === 'win32' && 'the run helper reads this marker only on the server' };

for (const keyed of [false, true]) {
  const label = keyed ? 'with the agent list' : 'public reply only';
  for (const [name, stopped] of Object.entries({ clear: false, stopped: true, stopped_timed: true, timed_ended: false, damaged: true, store_unavailable: true })) {
    test(`${label}: hub "${name}" reads as ${stopped ? 'stopped' : 'running'} everywhere, then a clear lifts it`, onServer, async (t) => {
      const r = rig(t, name, { keyed });
      await r.poll();
      assert.deepEqual(r.readers(), all(stopped));
      if (!stopped) return;
      const { expires_at: end } = JSON.parse(readFileSync(r.file, 'utf8'));
      assert.equal(Boolean(end), name === 'stopped_timed', 'only a timed stop has an end');
      r.name = 'clear';
      assert.deepEqual([(await r.poll()).action, r.readers()], ['clear', all(false)]);
    });
  }
}

test('one agent stopped by name: that agent is paused, nobody else is stopped', onServer, async (t) => {
  const r = rig(t, 'agent_stopped');
  const result = await r.poll();
  assert.deepEqual([result.agents.paused, r.roster[0].status, r.readers(), existsSync(r.file)], [1, 'paused', all(false), false]);
});

test('a reply that loses or renames a field never lifts a stop', onServer, async (t) => {
  for (const field of ['stopped', 'corrupt', 'server_time']) {
    const r = rig(t, 'stopped');
    await r.poll();
    r.name = 'clear';
    r.edit = ({ [field]: value, ...rest }) => ({ ...rest, [`${field}_renamed`]: value });
    await r.poll();
    assert.deepEqual(r.readers(), all(true), field);
  }
});
