import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { reviewRecoveryBoundary } from './paperclip-recovery-boundary.mjs';
import { preflightWorkerRollback, readLocalDrain } from './paperclip-worker-rollback.mjs';
import { createLeaseSidecarServer } from './paperclip-lease-sidecar.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';

test('rollback checks the real authenticated loopback observer and refuses redirects', async t => {
  const token = 'synthetic-only';
  const app = createLeaseSidecarServer({ host: '127.0.0.1', remoteRunsOnly: true, workerToken: token,
    stateFile: null, estopFile: join(tmpdir(), 'absent-fixture-stop'), workerKeys: { match: () => ({ ok: false, reason: 'unknown_key' }) } });
  let redirects = 0;
  const redirect = createServer((req, res) => {
    redirects++;
    res.writeHead(302, { Location: `http://127.0.0.1:${app.address().port}/worker-leases/drain-readiness` });
    res.end();
  });
  for (const server of [app, redirect]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
  }
  await fixture(async ({ input }) => {
    const check = (port, auth) => preflightWorkerRollback({ ...input, readDrain: () => readLocalDrain(auth, port) });
    assert.equal((await check(app.address().port, 'wrong')).decision, 'hold');
    assert.equal((await check(redirect.address().port, token)).decision, 'hold');
    assert.equal(redirects, 1);
    assert.equal((await check(app.address().port, token)).decision, 'eligible_for_isolated_review');
  });
});

const idle = { status: 200, json: { ok: true, sidecarIdle: true, bootReconciliationPending: false,
  inFlightAdmissions: 0, queued: 0, running: 0, terminalUncollected: 0, activeLeases: 0, unknownRuns: 0 } };

test('rollback entry point denies empty lease lists and incomplete or non-idle readiness', () => fixture(async ({ input }) => {
  assert.equal((await preflightWorkerRollback(input)).decision, 'hold');
  for (const snapshot of [{ status: 200, json: { activeLeases: [] } }, { ...idle, status: 503 },
    ...[{ terminalUncollected: 1 }, { queued: 1 }, { unknownRuns: 1 }, { activeLeases: '0' },
      { bootReconciliationPending: true }, { sidecarIdle: false }].map(change => ({ ...idle, json: { ...idle.json, ...change } }))]) {
    assert.equal((await preflightWorkerRollback({ ...input, readDrain: async () => snapshot })).decision, 'hold');
  }
  assert.equal((await preflightWorkerRollback({ ...input, readDrain: async () => idle })).decision, 'eligible_for_isolated_review');
  assert.equal((await preflightWorkerRollback({ ...input, readDrain: async () => idle })).decision, 'hold');
}));

test('rollback entry point requires current artifacts, later completions and continuous intake evidence', () => fixture(async ({ input, report, hold, encode, witnessFor }) => {
  const entry = { ...input, readDrain: async () => idle };
  const noReceipt = { ...report, attempts: [{ ...report.attempts[0], receiptId: '' }] };
  assert.equal((await preflightWorkerRollback({ ...entry, witness: witnessFor(noReceipt), readReport: async () => encode(noReceipt) })).decision, 'hold');
  await writeFile(join(input.candidateDir, 'leases.json'), 'older matched JSON fixture');
  await writeFile(join(input.candidateDir, 'leases.json.runs.sqlite'), 'older matched SQLite fixture');
  assert.equal((await preflightWorkerRollback(entry)).decision, 'hold');
  await writeFile(join(input.candidateDir, 'leases.json'), 'disposable:leases.json');
  await writeFile(join(input.candidateDir, 'leases.json.runs.sqlite'), 'disposable:leases.json.runs.sqlite');
  let reads = 0;
  assert.equal((await preflightWorkerRollback({ ...entry, readHold: async () =>
    ++reads === 3 ? { ...hold, epoch: hold.epoch + 1 } : hold })).decision, 'hold');
  assert.equal(reads, 3);
  assert.equal((await preflightWorkerRollback(entry)).decision, 'hold');
}));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const now = Date.UTC(2026, 11, 18);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const zero = { laterFencesMissing: 0, queued: 0, running: 0, leased: 0,
  terminalUncollected: 0, ownershipUnreleased: 0, claimHolds: 0, unknown: 0 };

async function fixture(fn) {
  const root = await mkdtemp(join(tmpdir(), 'paperclip-boundary-'));
  try {
    const candidateDir = join(root, 'candidate'), nonceDir = join(root, 'outside');
    await mkdir(candidateDir); await mkdir(nonceDir);
    const files = ['leases.json', 'leases.json.runs.sqlite', 'leases.json.runs.sqlite-journal', 'sidecar.mjs'];
    const parts = [];
    for (const name of files) {
      const bytes = Buffer.from(`disposable:${name}`);
      await writeFile(join(candidateDir, name), bytes);
      parts.push({ name, size: bytes.length, sha256: hash(bytes) });
    }
    const manifestSha256 = hash(JSON.stringify(parts));
    const trust = { publicKey, target: 'fixture', challenge: 'a'.repeat(64), holdId: 'hold-77', seats: ['pc', 'vm'],
      files, nonceDir };
    const hold = { target: trust.target, holdId: trust.holdId, epoch: 7, heldSeats: ['vm', 'pc'] };
    const scope = { target: trust.target, holdId: trust.holdId, challenge: trust.challenge };
    const report = { ...scope, holdEpoch: hold.epoch, complete: true, seats: ['pc', 'vm'], attempts: [
      { id: 'run-after-original-checkpoint', seat: 'vm', state: 'terminal', fenceInCandidate: true,
        receiptId: 'board-receipt-77', ownershipReleased: true, claimHeld: false },
    ] };
    const encode = value => Buffer.from(JSON.stringify(value));
    const witnessFor = (r = report) => {
      const payload = JSON.stringify({ protocol: 'paperclip-rollback-evidence/v1', ...scope, manifestSha256,
        observedAt: now - 1000, allSeatsHeld: true, inventoryComplete: true,
        reconciliationSha256: hash(encode(r)), pending: zero });
      return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') };
    };
    const input = { candidateDir, trust, witness: witnessFor(), readReport: async () => encode(report),
      readHold: async () => hold, now: () => now };
    await fn({ input, report, hold, encode, witnessFor });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('measures actual file bytes and exact file set, not the signed manifest claim', () => fixture(async ({ input }) => {
  await writeFile(join(input.candidateDir, 'sidecar.mjs'), 'different code');
  assert.equal((await reviewRecoveryBoundary(input)).decision, 'hold');
  await writeFile(join(input.candidateDir, 'sidecar.mjs'), 'disposable:sidecar.mjs');
  await writeFile(join(input.candidateDir, 'unexpected.sqlite-wal'), 'not in the trusted set');
  assert.equal((await reviewRecoveryBoundary(input)).decision, 'hold');
}));

test('retrieves real report bytes and refuses inconsistent signed zero counts', () => fixture(async ({ input, report, encode, witnessFor }) => {
  assert.equal((await reviewRecoveryBoundary({ ...input, readReport: async () => Buffer.from('{}') })).decision, 'hold');
  for (const extra of [{ fenceInCandidate: false }, { receiptId: '' }, { ownershipReleased: false },
    { claimHeld: true }, { state: 'running' }, { state: 'unknown' }]) {
    const bad = { ...report, attempts: [{ ...report.attempts[0], ...extra }] };
    assert.equal((await reviewRecoveryBoundary({ ...input, witness: witnessFor(bad), readReport: async () => encode(bad) })).decision, 'hold');
  }
  assert.equal((await reviewRecoveryBoundary({ ...input, readReport: undefined })).decision, 'hold');
}));

test('consumes one challenge across concurrent and subsequent calls', () => fixture(async ({ input }) => {
  const decisions = await Promise.all(Array.from({ length: 5 }, () => reviewRecoveryBoundary(input)));
  assert.equal(decisions.filter(x => x.decision === 'eligible_for_isolated_review').length, 1);
  assert.equal((await reviewRecoveryBoundary(input)).decision, 'hold');
}));

test('hold interruption, byte drift and untrusted challenge storage each deny recovery review', async () => {
  await fixture(async ({ input, hold }) => {
    let reads = 0;
    const run = await reviewRecoveryBoundary({ ...input, readHold: async () =>
      ++reads === 1 ? hold : { ...hold, epoch: 8 } });
    assert.equal(run.decision, 'hold');
    assert.equal((await reviewRecoveryBoundary(input)).decision, 'hold'); // Failed final check burns the chance.
  });
  await fixture(async ({ input, hold }) => {
    let reads = 0;
    const run = await reviewRecoveryBoundary({ ...input, readHold: async () => {
      if (++reads === 2) await writeFile(join(input.candidateDir, 'leases.json'), 'changed during recheck');
      return hold;
    } });
    assert.equal(run.decision, 'hold');
  });
  await fixture(async ({ input }) => {
    assert.equal((await reviewRecoveryBoundary({ ...input, trust: { ...input.trust, nonceDir: input.candidateDir } })).decision, 'hold');
    assert.equal((await reviewRecoveryBoundary({ ...input, readHold: undefined })).decision, 'hold');
    assert.equal((await reviewRecoveryBoundary({ ...input, readHold: async () => { throw new Error('offline'); } })).decision, 'hold');
  });
});

test('refuses symlinked artifact, changed report, or intake reopening at the final check', async () => {
  await fixture(async ({ input }) => {
    const code = join(input.candidateDir, 'sidecar.mjs');
    const outside = join(input.trust.nonceDir, 'matching-bytes');
    await writeFile(outside, 'disposable:sidecar.mjs');
    await rm(code);
    await symlink(outside, code);
    assert.equal((await reviewRecoveryBoundary(input)).decision, 'hold');
  });
  await fixture(async ({ input, report, encode }) => {
    let reads = 0;
    const result = await reviewRecoveryBoundary({ ...input, readReport: async () =>
      encode(++reads === 1 ? report : { ...report, complete: false }) });
    assert.equal(result.decision, 'hold');
    assert.equal((await reviewRecoveryBoundary(input)).decision, 'hold');
  });
  await fixture(async ({ input, hold }) => {
    let reads = 0;
    const result = await reviewRecoveryBoundary({ ...input, readHold: async () =>
      ++reads < 3 ? hold : { ...hold, heldSeats: ['vm'] } });
    assert.equal(result.decision, 'hold');
  });
});
