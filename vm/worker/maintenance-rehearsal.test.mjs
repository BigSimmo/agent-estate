import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { checkSnapshots, admissionHash, prepare } from './maintenance-rehearsal.mjs';

// Rehearse a restart against a COPY of the native admission module. Never generate a live hold.
function simulation(source, window) {
  if (createHash('sha256').update(source).digest('hex') !== admissionHash) throw Error('Unexpected native admission version');
  const start = Date.parse(window.startedAt), end = Date.parse(window.expiresAt);
  if (!(end > start && end - start <= 90 * 60000)) throw Error('Invalid duration');
  return source.replace('let taskDrainState = null;',
    `let taskDrainState = { startedAt: new Date(${start}), expiresAt: new Date(${end}) };`);
}

function sample(at, start) {
  return { at, board: { draining: true, quiescent: true, activeRuns: 0, pendingWakes: 0,
    startedAt: new Date(start).toISOString(), expiresAt: new Date(start+3600000).toISOString() },
    worker: { ok: true, sidecarIdle: true, bootReconciliationPending: false, activeLeases: 0,
      running: 0, queued: 0, inFlightAdmissions: 0, terminalUncollected: 0, unknownRuns: 0, unadoptableRuns: 0 } };
}
const now = Date.now(), start = now-120000;
const snapshots = () => [sample(now-61000, start), sample(now, start)];
test('reject nonempty or missing evidence on either observation', () => {
  for (const i of [0,1]) for (const group of ['board','worker']) {
    for (const k of Object.keys(snapshots()[i][group])) {
      for (const value of [undefined, 1, '0']) {
        const pair = snapshots();
        pair[i][group][k] = value;
        assert.throws(() => checkSnapshots(...pair, now));
      }
    }
  }
});
test('no changed window, short interval, clock skew, stale state or inadequate time', () => {
  const [a,b] = snapshots();
  assert.equal(checkSnapshots(a,b,now).expiresAt, b.board.expiresAt);
  for (const n of [now-1,now+15001,NaN]) assert.throws(() => checkSnapshots(a,b,n));
  assert.throws(() => checkSnapshots(a, sample(now,start-1), now));
  assert.throws(() => checkSnapshots({...a, at:now-59999}, b, now));
  assert.throws(() => checkSnapshots(sample(now-61000,now-1801000),sample(now,now-1801000),now));
  b.board.ownerId = 'idle';
  assert.throws(() => checkSnapshots(a,b,now));
});
test('unknown server input refused', () => {
  assert.throws(() => simulation('other', {}), /Unexpected native/);
});

const dir = process.env.PAPERCLIP_REHEARSAL_INPUT;
test('two fresh Node processes see the same hold, expiry and normal release', { skip: !dir }, () => {
  const file = join(dir, 'task-admission.js');
  const window = checkSnapshots(...snapshots(), now);
  const source = simulation(readFileSync(file,'utf8'),window)
    .replace('import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";',
      'const DELIVERY_QUEUES = {taskDrainExpiry:"expiry"};');
  const script = source + `
    import assert from 'node:assert/strict';
    const before = new Date(${now});
    const deadline = new Date(${JSON.stringify(window.expiresAt)});
    assert.equal(readTaskDrain(before).expiresAt.toISOString(),deadline.toISOString());
    let expired = 0;
    registerTaskDrainExpiryWork({register(k, spec) {
      assert.equal(spec.nextRunAt(),deadline.getTime());
      return { wake(){} };
    }},()=>expired++);
    assert.equal(readTaskDrain(deadline),null);
    assert.equal(readTaskDrain(deadline),null);
    assert.equal(expired,1);
    startTaskDrain({ttlMs:60000});
    assert.equal(stopTaskDrain().wasActive,true);
    assert.equal(readTaskDrain(new Date()),null);
  `;
  for (let i=0;i<2;i++) {
    const r = spawnSync(process.execPath,['--input-type=module'],{input:script,encoding:'utf8',timeout:10000});
    assert.equal(r.status,0,r.stderr);
  }
  assert.equal(existsSync(file),true);
});
test('staging refuses overwrite and preserves exact rollback bytes', { skip: !dir }, () => {
  const out = join(mkdtempSync(join(tmpdir(),'paperclip-631-')), 'bundle');
  const route = join(dir,'instance-settings.js'), admission = join(dir,'task-admission.js');
  prepare(route,admission,out);
  assert.throws(() => prepare(route,admission,out), /EEXIST/);
  assert.deepEqual(readFileSync(join(out,'rollback/instance-settings.js')),readFileSync(route));
  assert.equal(existsSync(join(out,'candidate/task-admission.js')),false);
  const manifest = JSON.parse(readFileSync(join(out,'manifest.json')));
  assert.equal(manifest.offlineOnly,true);
  assert.equal(Object.keys(manifest.hashes).length,3);
});
