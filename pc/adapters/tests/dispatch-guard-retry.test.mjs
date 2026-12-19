import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchGuardRetry } from '../dispatch-guard-retry.mjs';

const issue = { companyId: 'company', id: 'issue', identifier: 'TEST-1' };

test('three definitive dispatch refusals across wakes create one task, then stay quiet', async t => {
  const root = mkdtempSync(join(tmpdir(), 'guard-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let attempts = 0;
  let posts = 0;
  const tasks = new Map();
  const fetch = async (path, { body }) => {
    assert.equal(path, '/companies/company/issues');
    assert.equal(body.parentId, issue.id);
    assert.equal(body.status, 'backlog');
    assert.equal(attempts, 3);
    posts += 1;
    if (!tasks.has(body.idempotencyKey)) tasks.set(body.idempotencyKey, { id: 'follow-up' });
    // Simulate commit followed by lost response. Replaying the same key returns the original task.
    return posts === 1 ? { ok: false } : { ok: true, body: tasks.get(body.idempotencyKey) };
  };
  for (let version = 1; version <= 14; version++) {
    const budget = dispatchGuardRetry({ ...issue, statusVersion: version }, false, root);
    if (!budget.capped()) {
      attempts += 1;
      budget.recordRefusal();
    }
    if (budget.capped()) await budget.escalate(fetch);
  }
  assert.equal(attempts, 3);
  assert.equal(tasks.size, 1);
  assert.equal(posts, 2);
  assert.equal(dispatchGuardRetry(issue, true, root).capped(), false);
  assert.equal(dispatchGuardRetry({ ...issue, id: 'other' }, false, root).capped(), false);
});
