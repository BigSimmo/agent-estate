import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeaseStore } from './paperclip-lease-sidecar.mjs';

import { checkRollbackEvidence } from './paperclip-rollback-preflight.mjs';
const now = Date.UTC(2026, 11, 18);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const trust = { publicKey, target: 'fixture-only', challenge: 'a'.repeat(64), holdId: 'all-seats-hold-7' };
const snapshot = 'b'.repeat(64);
const pendingZero = { laterFencesMissing: 0, queued: 0, running: 0, leased: 0,
  terminalUncollected: 0, ownershipUnreleased: 0, claimHolds: 0, unknown: 0 };
const proof = (manifestSha256, pending = pendingZero, overrides = {}, key = privateKey) => {
  const payload = JSON.stringify({ protocol: 'paperclip-rollback-evidence/v1', target: trust.target,
    challenge: trust.challenge, holdId: trust.holdId, manifestSha256, observedAt: now - 1000,
    allSeatsHeld: true, inventoryComplete: true, reconciliationSha256: 'c'.repeat(64),
    pending, ...overrides });
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64url') };
};
const check = (manifestSha256, witness, trusted = trust) =>
  checkRollbackEvidence({ manifestSha256, witness, trust: trusted, now });

test('matching older pair admits a later fence in scratch but cannot pass independent rollback preflight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-proof-'));
  try {
    const current = new LeaseStore(join(dir, 'current.json'));
    const first = '1'.repeat(64), later = '2'.repeat(64);
    assert.equal(current.admitRemoteRun(first), 'admitted');
    current.runLedger.db.close();
    const oldPath = join(dir, 'old.json');
    const oldBytes = [readFileSync(current.stateFile), readFileSync(current.runLedgerFile)];
    writeFileSync(oldPath, oldBytes[0]);
    writeFileSync(`${oldPath}.runs.sqlite`, oldBytes[1]);
    const currentAgain = new LeaseStore(current.stateFile);
    assert.equal(currentAgain.admitRemoteRun(later), 'admitted');
    assert.equal(currentAgain.admitRemoteRun(later), 'fenced');
    currentAgain.runLedger.db.close();
    const manifest = files => digest(JSON.stringify(files.map(digest)));
    const oldManifest = manifest(oldBytes);
    const freshManifest = manifest([readFileSync(current.stateFile), readFileSync(current.runLedgerFile)]);
    assert.notEqual(oldManifest, freshManifest);
    assert.equal(check(oldManifest, null).decision, 'hold');
    assert.equal(check(oldManifest, proof(freshManifest)).decision, 'hold');
    assert.equal(check(oldManifest, proof(oldManifest, { ...pendingZero, laterFencesMissing: 1 })).decision, 'hold');
    assert.deepEqual(readFileSync(oldPath), oldBytes[0]);
    assert.deepEqual(readFileSync(`${oldPath}.runs.sqlite`), oldBytes[1]);
    const old = new LeaseStore(oldPath); // Only the sacrificial fixture, not a preflight effect.
    assert.equal(old.admitRemoteRun(first), 'fenced');
    assert.equal(old.admitRemoteRun(later), 'admitted');
    old.runLedger.db.close();
    assert.equal(check(freshManifest, proof(freshManifest)).decision, 'eligible_for_review');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only a fresh exact signed witness bound outside the snapshot can make it eligible for review', () => {
  const wrong = generateKeyPairSync('ed25519').privateKey;
  const good = proof(snapshot);
  for (const witness of [proof(snapshot, pendingZero, {}, wrong), { ...good, payload: good.payload + ' ' },
    proof(snapshot, pendingZero, { challenge: 'd'.repeat(64) }), proof(snapshot, pendingZero, { holdId: 'former' }),
    proof(snapshot, pendingZero, { target: 'other' }), proof(snapshot, pendingZero, { observedAt: now - 300_001 }),
    proof(snapshot, pendingZero, { observedAt: now + 1 }), proof(snapshot, pendingZero, { allSeatsHeld: false }),
    proof(snapshot, pendingZero, { inventoryComplete: false }), proof(snapshot, pendingZero, { reconciliationSha256: '' })]) {
    assert.equal(check(snapshot, witness).decision, 'hold');
  }
  assert.equal(check(snapshot, good, {}).decision, 'hold');
  assert.equal(check(snapshot, good).decision, 'eligible_for_review');
});

test('missing, malformed or nonzero reconciliation fields hold, including uncollected results', () => {
  assert.equal(checkRollbackEvidence(null).decision, 'hold');
  for (const key of Object.keys(pendingZero)) {
    for (const bad of [undefined, 1, -1, '0', null]) {
      assert.equal(check(snapshot, proof(snapshot, { ...pendingZero, [key]: bad })).decision, 'hold', key);
    }
  }
  assert.equal(check(snapshot, proof(snapshot, { ...pendingZero, anotherUnknown: 0 })).decision, 'hold');
});
