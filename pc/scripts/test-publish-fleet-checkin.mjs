import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAutomationCheck, loadRegister } from '../../vm/services/paperclip-automation-checker.mjs';
import { fileURLToPath } from 'node:url';
import { publishFleetCheckin } from './publish-fleet-checkin.mjs';

const stamp = '2026-12-20 09:35';
const nowMs = Date.parse('2026-12-20T09:40:00+08:00');
const thread = 'synthetic-native-run';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const overview = `# Automation Hub\n**${stamp} Perth** · 1 tracked records · JOSA-770`;
const receiptName = `publication-${hash(thread).slice(0, 16)}.json`;
const jobId = 'codex-fleet-automation-register';
const agents = '| id | last |\n|---|---|\n| synthetic-job | 2026-12-20T01:35:00.000Z |';

function fixture(t, { holdAt, changeStage = false, verified = 12 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-checkin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = ['agents', 'projects', 'windows-a-l', 'windows-m-z', 'review-agents', 'review-pc',
    'review-services', 'exceptions', 'fleet', 'coverage', 'reconciliation', 'overview'];
  const docs = Object.fromEntries(keys.map((key) => [key, '# ' + key]));
  docs.agents = agents;
  docs.overview = overview;
  const stagePath = join(dir, 'documents.json');
  const staged = JSON.stringify(docs);
  const digest = hash(staged);
  const live = {};
  writeFileSync(stagePath, staged);
  writeFileSync(join(dir, 'published.json'), '{}');
  const steps = [];
  const run = (command, args, cwd) => {
    assert.equal(cwd, dir);
    const step = command === 'node' ? args[1] : args[2];
    steps.push(step);
    if (step === holdAt) throw new Error('synthetic hold');
    if (step === '--check') return JSON.stringify({ accessChecks: 4, digest, stamp });
    if (step === 'preflight') {
      if (changeStage) writeFileSync(stagePath, '{}');
      return '';
    }
    if (step === '--publish') {
      assert.equal(args[2], digest);
      Object.assign(live, docs);
      return JSON.stringify({ digest }) + '\n' +
        JSON.stringify({ verified, reference: hash(live.overview).slice(0, 12), snapshot: `${stamp} Perth` });
    }
    assert.equal(step, 'confirm');
    writeFileSync(join(dir, receiptName), JSON.stringify({
      run: thread, verified: Object.keys(live).length, reference: hash(live.overview).slice(0, 12),
    }), { flag: 'wx' });
    return '';
  };
  return { dir, run, steps, live };
}

test('the check-in publishes the screened edition and the actual checker sees fresh evidence offline', async (t) => {
  const { dir, run, steps, live } = fixture(t);
  const register = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  const check = () => runAutomationCheck({
    register: { ...register, jobs: [
      ...register.jobs.filter((job) => job.id === jobId),
      { id: 'synthetic-job', status: 'active', maxGapMinutes: 60 },
    ] },
    call: async (_method, route) => {
      const key = route.split('/documents/')[1];
      return key === 'overview' && !live.overview
        ? { statusCode: 404 }
        : { statusCode: 200, json: { body: live[key] ?? (key === 'agents' ? agents : '') } };
    },
    companyPath: '/api/companies/test', hubIssueId: 'JOSA-770',
    issues: [{ id: 'synthetic-alert', title: `Automation stale: ${jobId}`, status: 'in_progress' }],
    nowMs, agentsById: new Map(), dryRun: true,
  });
  const before = await check();
  assert.equal(before.results[0].state, 'stale');
  assert.deepEqual(before.closed, []);
  const result = publishFleetCheckin(dir, run, thread);
  assert.deepEqual(steps, ['--check', 'preflight', '--publish', 'confirm']);
  assert.deepEqual(result, {
    snapshot: `${stamp} Perth`, reference: hash(overview).slice(0, 12), verified: 12, receipt: receiptName,
  });
  const after = await check();
  const [row] = after.results;
  assert.equal(row.id, jobId);
  assert.equal(row.state, 'fresh');
  assert.equal(row.lastEvidenceAt, '2026-12-20T01:35:00.000Z');
  assert.deepEqual(after.closed, [jobId]);
  assert.equal(readFileSync(join(dir, 'published.json'), 'utf8'), '{}');
  assert.throws(() => publishFleetCheckin(dir, run, thread), /already has a receipt/);
  assert.equal(steps.length, 4);
});

test('a privacy hold blocks publication before native preflight', (t) => {
  const { dir, run, steps } = fixture(t, { holdAt: '--check' });
  assert.throws(() => publishFleetCheckin(dir, run, thread), /failed \(--check\)/);
  assert.deepEqual(steps, ['--check']);
});

test('native preflight and staged-edition changes fail closed before publication', (t) => {
  for (const scenario of [{ holdAt: 'preflight' }, { changeStage: true }]) {
    const { dir, run, steps } = fixture(t, scenario);
    assert.throws(() => publishFleetCheckin(dir, run, thread), /preflight|changed after screening/);
    assert.deepEqual(steps, ['--check', 'preflight']);
  }
});

test('an uncertain publish or incomplete readback stops before confirmation', (t) => {
  for (const scenario of [{ holdAt: '--publish' }, { verified: 11 }]) {
    const { dir, run, steps } = fixture(t, scenario);
    assert.throws(() => publishFleetCheckin(dir, run, thread), /failed \(--publish\)|failed readback/);
    assert.deepEqual(steps, ['--check', 'preflight', '--publish']);
  }
});
