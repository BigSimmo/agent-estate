// Tests for F118 with a stub runner: no network, no real CLIs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { cmpVersion, parseVersion, selfUpdate, validateConfig } from './agent-self-update.mjs';

const mk = n => ({ name: n, versionCmd: [n, 'v'], latestCmd: [n, 'latest'], updateCmd: [n, 'up'], rollbackCmd: [n, 'rb', '{prev}'], healthCmd: [n, 'noop'] });
const cfg = (extra = {}) => ({ canary: 'codex', agents: ['claude', 'codex', 'grok'].map(mk), ...extra });

function stub({ installed, latest, failUpdate = [], failHealth = [], noInstallAfter = [] }) {
  const calls = [];
  const ver = { ...installed };
  const run = argv => {
    calls.push(argv.join(' '));
    const [n, cmd, arg] = argv;
    if (cmd === 'v') return ver[n] ? { code: 0, stdout: `${n} ${ver[n]}\n` } : { code: 127, stdout: '' };
    if (cmd === 'latest') return { code: 0, stdout: latest[n] + '\n' };
    if (cmd === 'up') { if (failUpdate.includes(n)) return { code: 1, stdout: '' }; ver[n] = noInstallAfter.includes(n) ? ver[n] : latest[n]; return { code: 0, stdout: '' }; }
    if (cmd === 'noop') return { code: failHealth.includes(n) ? 1 : 0, stdout: '' };
    if (cmd === 'rb') { ver[n] = arg; return { code: 0, stdout: '' }; }
    return { code: 1, stdout: '' };
  };
  return { run, calls, ver };
}
const L = { claude: '2.0.0', codex: '1.5.0', grok: '0.9.0' };

test('version helpers', () => {
  assert.equal(parseVersion('codex-cli 1.2.3 (build x)'), '1.2.3');
  assert.equal(cmpVersion('1.10.0', '1.9.0'), 1);
  assert.equal(cmpVersion('1.0', '1.0.0'), 0);
});

test('dry run changes nothing, lists plan with canary first and rollback command', () => {
  const s = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.9.0' }, latest: L });
  const r = selfUpdate(cfg(), { run: s.run });
  assert.equal(r.mode, 'dry-run');
  assert.ok(!s.calls.some(c => c.endsWith(' up')));
  assert.deepEqual(r.agents.filter(a => a.status === 'would-update').map(a => a.name), ['codex', 'claude']);
  assert.deepEqual(r.agents.find(a => a.name === 'claude').rollback, ['claude', 'rb', '1.0.0']);
  assert.equal(r.agents.find(a => a.name === 'grok').status, 'current');
});

test('apply updates canary first, then rest serially, records before/after', () => {
  const s = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.1.0' }, latest: L });
  const r = selfUpdate(cfg(), { apply: true, run: s.run });
  const ups = s.calls.filter(c => c.endsWith(' up')).map(c => c.split(' ')[0]);
  assert.deepEqual(ups, ['codex', 'claude', 'grok']);
  assert.ok(s.calls.indexOf('codex noop') < s.calls.indexOf('claude up'));
  const c = r.agents.find(a => a.name === 'codex');
  assert.deepEqual([c.before, c.after, c.status], ['1.0.0', '1.5.0', 'updated']);
});

test('unhealthy canary halts the rest, rolls back the canary, holds others', () => {
  const s = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.1.0' }, latest: L, failHealth: ['codex'] });
  const r = selfUpdate(cfg(), { apply: true, run: s.run });
  assert.equal(r.haltedAt, 'codex');
  assert.ok(!s.calls.includes('claude up') && !s.calls.includes('grok up'));
  const c = r.agents.find(a => a.name === 'codex');
  assert.equal(c.status, 'unhealthy'); assert.equal(c.rolledBack, true); assert.equal(s.ver.codex, '1.0.0');
  assert.deepEqual(r.agents.filter(a => a.status === 'held-canary-failed').map(a => a.name).sort(), ['claude', 'grok']);
});

test('failed update command and wrong resulting version both count as unhealthy', () => {
  let s = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.9.0' }, latest: L, failUpdate: ['codex'] });
  assert.equal(selfUpdate(cfg(), { apply: true, run: s.run }).agents.find(a => a.name === 'codex').why, 'update-command-failed');
  s = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.9.0' }, latest: L, noInstallAfter: ['codex'] });
  assert.match(selfUpdate(cfg(), { apply: true, run: s.run }).agents.find(a => a.name === 'codex').why, /version-is-1.0.0-expected-1.5.0/);
});

test('--max-agents caps the run; a non-canary failure does not stop the later ones from being recorded', () => {
  const s = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.1.0' }, latest: L });
  const r = selfUpdate(cfg(), { apply: true, run: s.run, maxAgents: 1 });
  assert.deepEqual(s.calls.filter(c => c.endsWith(' up')), ['codex up']);
  assert.equal(r.skippedByCap, 2);
  const s2 = stub({ installed: { claude: '1.0.0', codex: '1.0.0', grok: '0.1.0' }, latest: L, failHealth: ['claude'] });
  const r2 = selfUpdate(cfg(), { apply: true, run: s2.run });
  assert.equal(r2.agents.find(a => a.name === 'claude').status, 'unhealthy');
  assert.equal(r2.agents.find(a => a.name === 'grok').status, 'updated');
});

test('current canary must still pass its health check before others update; config is validated', () => {
  const s = stub({ installed: { claude: '1.0.0', codex: '1.5.0', grok: '0.9.0' }, latest: L, failHealth: ['codex'] });
  const r = selfUpdate(cfg(), { apply: true, run: s.run });
  assert.equal(r.agents.find(a => a.name === 'claude').status, 'held-canary-not-proven');
  assert.throws(() => validateConfig({ agents: [] }), /no-agents/);
  assert.throws(() => validateConfig({ canary: 'zzz', agents: [mk('a')] }), /canary-not-in-agents/);
  assert.throws(() => validateConfig({ agents: [{ ...mk('a'), updateCmd: 'npm i' }] }), /argv-array/);
});
