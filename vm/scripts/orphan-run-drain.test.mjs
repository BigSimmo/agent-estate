import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { assertLoopbackUrl, runOrphanDrain } from './orphan-run-drain.mjs';

const sha = (v) => createHash('sha256').update(v).digest('hex');

async function withMockSidecar({ activeLeases = [], orphans = [], remainDirty = false, readiness = {} }, fn) {
  const token = 'worker-token-test-canary';
  const remaining = new Set(orphans);
  const posts = [];
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
    const url = req.url;
    if (req.method === 'GET' && url === '/worker-leases/drain-readiness') {
      const unknownRuns = remainDirty ? remaining.size + 1 : remaining.size;
      const sidecarIdle = activeLeases.length === 0 && unknownRuns === 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        sidecarIdle,
        unknownRuns,
        activeLeases: activeLeases.length,
        queued: 0,
        running: activeLeases.length,
        terminalUncollected: 0,
        unadoptableRuns: 0,
        inFlightAdmissions: 0,
        bootReconciliationPending: false,
        ...readiness,
      }));
      return;
    }
    if (req.method === 'GET' && url === '/worker-leases/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, activeLeases }));
      return;
    }
    if (req.method === 'POST' && url === '/admin/settle-orphan-run') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        posts.push(body);
        if (activeLeases.some((l) => l.runId === body.runId)) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'reconciliation_required', reason: 'lease_present' }));
          return;
        }
        if (body.apply === true && remaining.has(body.runId)) {
          remaining.delete(body.runId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, runId: body.runId, eligible: true, settled: true }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'reconciliation_required', reason: 'run_not_in_ledger' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    await fn({ url, token, posts, remaining });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('refuses non-loopback sidecar URLs', () => {
  for (const bad of [
    'http://10.0.0.5:3102',
    'https://evil.example.com',
    'http://127.0.0.1.evil.com:3102',
    'ftp://127.0.0.1:3102',
    'http://user:pass@127.0.0.1:3102',
  ]) {
    assert.throws(() => assertLoopbackUrl(bad), /loopback/);
  }
  assert.equal(assertLoopbackUrl('http://127.0.0.1:3102/'), 'http://127.0.0.1:3102');
  assert.equal(assertLoopbackUrl('http://localhost:3102'), 'http://localhost:3102');
  assert.equal(assertLoopbackUrl('http://[::1]:3102'), 'http://[::1]:3102');
});

test('dry-run sends zero POST requests and reports dirty state', async () => {
  await withMockSidecar({ orphans: ['orphan-1'] }, async ({ url, token, posts }) => {
    const report = await runOrphanDrain({ sidecarUrl: url, token, runIds: ['orphan-1'], apply: false });
    assert.equal(report.ok, false);
    assert.equal(report.mode, 'dry-run');
    assert.equal(posts.length, 0);
    assert.deepEqual(report.candidates, ['orphan-1']);
    assert.equal(report.after.unknownRuns, 1);
  });
});

test('apply settles only non-active orphan runs, protects active leases, and re-verifies idle', async () => {
  const activeLeases = [{ leaseId: 'lease-active', runId: 'run-active' }];
  await withMockSidecar({ activeLeases, orphans: ['orphan-1', 'orphan-2'] }, async ({ url, token, posts }) => {
    const report = await runOrphanDrain({
      sidecarUrl: url,
      token,
      runIds: ['run-active', 'orphan-1', 'orphan-2'],
      apply: true,
    });
    assert.deepEqual(posts, [
      { runId: 'orphan-1', apply: true },
      { runId: 'orphan-2', apply: true },
    ]);
    assert.equal(report.skippedActive.length, 1);
    assert.equal(report.skippedActive[0].id, 'run-active');
    // Active lease still makes sidecarIdle false so drain refuses to declare clean.
    assert.equal(report.ok, false);
    assert.equal(report.after.unknownRuns, 0);
    assert.equal(report.after.activeLeases, 1);
  });

  await withMockSidecar({ orphans: ['orphan-a'] }, async ({ url, token, posts }) => {
    const report = await runOrphanDrain({ sidecarUrl: url, token, runIds: ['orphan-a'], apply: true });
    assert.equal(report.ok, true);
    assert.deepEqual(posts, [{ runId: 'orphan-a', apply: true }]);
    assert.equal(report.after.sidecarIdle, true);
    assert.equal(report.after.unknownRuns, 0);
  });
});

test('apply exits dirty when unknownRuns remains nonzero after settlement', async () => {
  await withMockSidecar({ orphans: ['orphan-1'], remainDirty: true }, async ({ url, token }) => {
    const report = await runOrphanDrain({ sidecarUrl: url, token, runIds: ['orphan-1'], apply: true });
    assert.equal(report.ok, false);
    assert.equal(report.after.sidecarIdle, false);
    assert.equal(report.after.unknownRuns, 1);
  });
});

test('inspects SQLite ledger read-only, skipping active and adoptable rows and flagging sha256 hashed rows', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orphan-drain-sqlite-'));
  const dbPath = path.join(dir, 'state.runs.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, tokenHash TEXT, status TEXT, exitCode INTEGER, outcomeKind TEXT);');
    db.exec('CREATE TABLE adoptable_runs (id TEXT PRIMARY KEY, leaseId TEXT NOT NULL);');
    db.prepare('INSERT INTO runs VALUES (?, NULL, NULL, NULL, NULL)').run(sha('active-run'));
    db.prepare('INSERT INTO runs VALUES (?, NULL, NULL, NULL, NULL)').run(sha('adopt-run'));
    db.prepare('INSERT INTO runs VALUES (?, NULL, NULL, NULL, NULL)').run(sha('hashed-orphan'));
    db.prepare('INSERT INTO runs VALUES (?, NULL, NULL, NULL, NULL)').run('raw-orphan');
    db.prepare('INSERT INTO runs VALUES (?, NULL, ?, 0, ?)').run('settled-run', 'succeeded', 'ok');
    db.prepare('INSERT INTO adoptable_runs VALUES (?, ?)').run(sha('adopt-run'), 'lease-2');
    db.close();

    await withMockSidecar({
      activeLeases: [{ leaseId: 'lease-1', runId: 'active-run' }],
      orphans: ['raw-orphan'],
    }, async ({ url, token, posts }) => {
      const report = await runOrphanDrain({ sidecarUrl: url, token, ledgerPath: dbPath, apply: true });
      assert.deepEqual(posts, [{ runId: 'raw-orphan', apply: true }]);
      assert.equal(report.ledger.inspected, true);
      assert.equal(report.ledger.nullStatusCount, 4);
      assert.equal(report.ledger.hashedLedgerCount, 1);
      assert.deepEqual(report.ledger.hashedLedgerIds, [sha('hashed-orphan')]);
      assert.deepEqual(report.skippedActive.map((s) => s.id), [sha('active-run')]);
      assert.deepEqual(report.skippedAdoptable.map((s) => s.id), [sha('adopt-run')]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uncollected results explain a blocked restart without settling anything', async () => {
  await withMockSidecar({ readiness: { sidecarIdle: false, terminalUncollected: 1 } }, async ({ url, token, posts }) => {
    const report = await runOrphanDrain({ sidecarUrl: url, token });
    assert.equal(report.ok, false);
    assert.equal(report.before.terminalUncollected, 1);
    assert.equal(report.after.terminalUncollected, 1);
    assert.match(report.nextStep, /preview the exact run/);
    assert.deepEqual(posts, []);
  });
});

test('incomplete or contradictory idle reports stop apply before any write', async () => {
  for (const readiness of [{ terminalUncollected: 1 }, { terminalUncollected: undefined },
    { inFlightAdmissions: 1 }, { bootReconciliationPending: true }, { unadoptableRuns: 1 },
    { running: '0' }, { queued: -1 }, { activeLeases: 1 }]) {
    await withMockSidecar({ readiness }, async ({ url, token, posts }) => {
      const report = await runOrphanDrain({ sidecarUrl: url, token, apply: true, runIds: ['example'] });
      assert.equal(report.ok, false);
      assert.equal(report.error, 'inconsistent_drain_readiness');
      assert.deepEqual(posts, []);
    });
  }
});
