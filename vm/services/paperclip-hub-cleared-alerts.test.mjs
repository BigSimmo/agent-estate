import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchChoices } from './paperclip-alert-routes.mjs';
import { completeProofList, issueReplayHold, STALE_LOCK_TERMINAL } from './paperclip-sweeper.mjs';
import { ALERT_SETTINGS_URL, CLEARED_ALERTS_URL, hubOpened, MAX_CLOSES, readList, runHubClearedAlertsPass } from './paperclip-hub-cleared-alerts.mjs';

const NOW = Date.parse('2026-12-25T02:00:00Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const KEY = 'health:silent:made-up';
const describe = (key = KEY) => `alert=${key}\nMade-up agent is quiet.\n\n_Raised by the hub._\n\nalertbridge-intent: ab_${id(99)}`;
const task = (n, extra = {}) => ({ id: id(n), status: 'blocked', description: describe(), ...extra });
const entry = (n, extra = {}) => ({ issueId: id(n), sourceKey: KEY, intentId: `ab_${id(99)}`, clearedAt: ago(30), ...extra });
const listOf = (alerts, extra = {}) => ({ version: 1, generatedAt: ago(1), alerts, ...extra });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleared-'));
const tokenFile = path.join(dir, 'token');
fs.writeFileSync(tokenFile, 'made-up-token\n');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function pass({ tasks = [task(1)], list = listOf([entry(1)]), status = 200, mode = 'on', runs = [], activity = [], again = list, leases = [], fresh = {}, patch = 200, ...over } = {}) {
  const report = {}, writes = [], asked = [];
  await runHubClearedAlertsPass({
    report, issues: tasks, nowMs: NOW, dryRun: false, writerKey: 'k', estopActive: () => false, env: {},
    options: { hubClearedAlerts: mode, hubClock: () => NOW, edgeHubTokenFile: tokenFile, hubFetch: async (url, init) => { asked.push([url, init]); if (asked.length > 1) list = again; return { status, text: async () => JSON.stringify(list) }; } },
    openStatuses: ['todo', 'in_progress', 'in_review', 'blocked'], replayHold: issueReplayHold, completeList: completeProofList, terminalRuns: STALE_LOCK_TERMINAL,
    trackingOnly: (i) => Boolean(i.tracking), ownerCloseHold: async (i) => (i.his ? 'owner_closes_only' : null), readLeases: async () => leases,
    call: async (method, route, body) => {
      if (method === 'PATCH') { writes.push([route, body]); return { statusCode: patch, json: {} }; }
      if (route.endsWith('/activity')) return { statusCode: 200, json: activity };
      if (route.endsWith('/runs')) return { statusCode: 200, json: runs };
      const found = tasks.find((t) => route.endsWith(t.id));
      return { statusCode: 200, json: { ...found, ...fresh } };
    }, ...over });
  return { out: report.hubClearedAlerts, writes, asked };
}

test('closes a cleared hub alert with a proof line, and sends the key only to the fixed address', async () => {
  const { out, writes, asked } = await pass();
  assert.deepEqual(out.closed, [id(1)]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].status, 'done');
  assert.match(writes[0][1].comment, /^\[PROOF\] command=\S+ alert=\S+ verified_at=\S+$/m);
  assert.equal(asked[0][0], CLEARED_ALERTS_URL);
  assert.equal(asked[0][1].redirect, 'manual');
  assert.doesNotMatch(JSON.stringify([out, writes]), /made-up-token/);
});

test('closes when a finished run left the task waiting on its agent, and an outage task with no alert line', async () => {
  const fresh = { unblockDescriptor: { owner: { agentId: 'a1' }, action: 'x' } };
  assert.equal((await pass({ fresh, runs: [{ status: 'succeeded' }] })).out.closed.length, 1);
  const outage = task(1, { description: `Made-up service was down.\nalertbridge-intent: ab_${id(99)}` });
  assert.equal((await pass({ tasks: [outage], list: listOf([entry(1, { sourceKey: 'monitor:made-up' })]) })).out.closed.length, 1);
});

test('report mode and dry runs list it but write nothing; off and no token file do not ask the hub', async () => {
  for (const over of [{ mode: 'report' }, { dryRun: true }]) {
    const { out, writes } = await pass(over);
    assert.deepEqual([out.candidates, out.closed, writes], [[id(1)], [], []]);
  }
  assert.equal((await pass({ mode: 'off' })).asked.length, 0);
  assert.equal((await pass({ options: {}, env: {} })).asked.length, 0);
});

test('leaves the task open whenever anything is in doubt', async () => {
  const cases = [
    [{ fresh: { description: 'alert=health:other\nx\nalertbridge-intent: ab_' + id(99) } }, 'not_this_hub_alert'],
    [{ fresh: { description: 'Someone quoting alert=' + KEY } }, 'not_this_hub_alert'],
    [{ fresh: { his: true } }, 'owner_closes_only'],
    [{ fresh: { tracking: true } }, 'tracking_only'],
    [{ fresh: { status: 'in_review' } }, 'in_review'],
    [{ fresh: { executionRunId: 'r' } }, 'issue_locked'],
    [{ fresh: { id: id(2) } }, 'issue_state_unavailable'],
    [{ runs: [{ status: 'scheduled_retry' }] }, 'run_active'],
    [{ runs: 'nonsense' }, 'runs_unavailable'],
    [{ runs: [{ status: 'pending' }] }, 'run_active'], [{ runs: [{}] }, 'run_active'], [{ runs: { runs: [], hasMore: true } }, 'runs_unavailable'],
    [{ fresh: { unblockDescriptor: { owner: 'board', action: 'josh to decide' } } }, 'execution_uncertain_or_held'],
    [{ fresh: { unblockDescriptor: { owner: { userId: 'u' }, action: 'x' } } }, 'execution_uncertain_or_held'],
    [{ fresh: { recoveryHold: true } }, 'execution_uncertain_or_held'], [{ fresh: { activeRecoveryAction: {} } }, 'execution_uncertain_or_held'],
    [{ activity: { activity: [], hasMore: true } }, 'activity_unavailable'],
    [{ activity: [{ action: 'issue.updated', actorType: 'user', createdAt: ago(5), details: { status: 'todo' } }] }, 'status_set_by_a_person'],
    [{ again: listOf([]) }, 'no_longer_listed'], [{ again: listOf([entry(1, { clearedAt: ago(25) })]) }, 'no_longer_listed'], [{ again: 'x' }, 'no_longer_listed'],
    [{ leases: null }, 'lease_state_unavailable'],
    [{ leases: [{ issueId: id(1) }] }, 'lease_present'],
    [{ writerKey: '' }, 'writer_credential_required'],
  ];
  for (const [over, reason] of cases) {
    const { out, writes } = await pass(over);
    assert.deepEqual(out.held.map((h) => h.reason), [reason], reason);
    assert.equal(writes.length, 0, reason);
  }
  assert.deepEqual((await pass({ patch: 403 })).out.held, [{ issueId: id(1), reason: 'HTTP 403' }]);
  assert.equal((await pass({ fresh: { status: 'done' } })).writes.length, 0);
  const stopped = await pass({ estopActive: () => true });
  assert.deepEqual([stopped.out.error, stopped.writes.length], ['estop_active', 0]);
});

test('does nothing with a list it cannot trust', async () => {
  const cases = [
    [{ status: 401 }, 'http_401'], [{ status: 302 }, 'http_302'], [{ list: 'x' }, 'bad_shape'], [{ list: { alerts: [] } }, 'bad_shape'],
    [{ list: listOf([entry(1)], { generatedAt: ago(16) }) }, 'stale_list'], [{ list: listOf([entry(1)], { generatedAt: ago(-5) }) }, 'stale_list'],
    [{ list: listOf([entry(1)], { generatedAt: undefined }) }, 'stale_list'],
    [{ list: listOf([], { generatedAt: { toString: 1, valueOf: 1 } }) }, 'stale_list'],
    [{ list: listOf([entry(1), entry(1)]) }, 'duplicate_entry'], [{ list: listOf(Array.from({ length: 51 }, (_, i) => entry(i + 1))) }, 'too_many_entries'],
  ];
  for (const [over, error] of cases) {
    const { out, writes } = await pass(over);
    assert.deepEqual([out.error, writes.length], [error, 0], error);
  }
});

test('skips entries that cleared too recently or are malformed', () => {
  const bad = [entry(1, { clearedAt: ago(19) }), entry(2, { clearedAt: 'soon' }), entry(3, { issueId: '../x' }), entry(4, { sourceKey: 'a b' }), null, entry(6, { issueId: [id(6)] }),
    entry(7, { sourceKey: 'cost:made-up' }), entry(8, { intentId: undefined }), entry(9, { clearedAt: { toString: 1, valueOf: 1 } })];
  assert.deepEqual(readList(listOf(bad), NOW), { alerts: [] });
  assert.equal(readList(listOf([entry(5)]), NOW).alerts.length, 1);
  assert.equal(hubOpened(task(1), entry(1)), true);
});

test('stops at the cap', async () => {
  const many = Array.from({ length: MAX_CLOSES + 2 }, (_, i) => i + 1);
  const { out } = await pass({ tasks: many.map((n) => task(n)), list: listOf(many.map((n) => entry(n))) });
  assert.equal(out.closed.length, MAX_CLOSES);
  assert.equal(out.held.filter((h) => h.reason === 'close_cap_reached').length, 2);
});

test('saves his alert choices for the alert job: no key in the file, nothing on a dry run, old copy kept on failure', { skip: process.platform === 'win32' && 'checks Linux file ownership' }, async () => {
  const file = path.join(dir, 'alert-choices.json');
  const until = NOW + 60 * 60_000;
  const settings = { version: 1, note: 'made-up-extra', alerts: { 'main-disk': { route: 'telegram', hours: 'day', silencedUntil: until, x: 'made-up-extra' }, stop: { silencedUntil: until } } };
  const run = (over = {}, reply = settings, status = 200) => {
    const asked = [];
    return pass({ env: { PAPERCLIP_ALERT_CHOICES_FILE: file }, options: { hubClearedAlerts: 'off', hubClock: () => NOW, edgeHubTokenFile: tokenFile,
      hubFetch: async (url, init) => { asked.push([url, init.redirect]); return { status, text: async () => JSON.stringify(reply) }; } }, ...over }).then((r) => ({ ...r, asked }));
  };
  assert.deepEqual((await run({ dryRun: true })).asked, []);
  assert.equal(fs.existsSync(file), false);
  const { out, asked } = await run();
  assert.deepEqual([out.alertChoices, asked], ['saved', [[ALERT_SETTINGS_URL, 'manual']]]);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /made-up|stop/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const env = { PAPERCLIP_ALERT_CHOICES_FILE: file };
  const noCall = () => assert.fail('the alert job must not call the hub');
  assert.deepEqual(await fetchChoices(env, NOW, noCall), { 'main-disk': { route: 'telegram', hours: 'day', silencedUntil: until } });
  assert.equal((await run({}, settings, 503)).out.alertChoices, 'http_503');
  assert.equal((await run({}, { version: 2 })).out.alertChoices, 'bad_shape');
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
});
