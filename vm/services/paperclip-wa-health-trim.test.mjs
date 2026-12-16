import test from 'node:test';
import assert from 'node:assert/strict';
import { trimText, isEligible, planTrim, applyTrim, hasWaHealthMarker, TRIM_STUB } from './paperclip-wa-health-trim.mjs';

const NOW = Date.parse('2026-12-13T00:00:00Z');
const OLD = '2026-08-01T00:00:00Z';
const NEW = '2026-12-01T00:00:00Z';

test('trims marker spans only and keeps surrounding text', () => {
  const r = trimText('see https://www.health.wa.gov.au/x and mail a.b@health.wa.gov.au ok');
  assert.equal(r.changed, true);
  assert.ok(r.text.startsWith('see ') && r.text.endsWith(' ok'));
  assert.ok(!/health\.wa\.gov\.au/.test(r.text));
});
test('keeps [PROOF] lines verbatim', () => {
  const proof = '[PROOF] command=x see health.wa.gov.au exit_code=0';
  const r = trimText(`UMRN: A1234567\n${proof}`);
  assert.equal(r.text.split('\n')[1], proof);
  assert.ok(r.text.startsWith(TRIM_STUB));
});
test('UMRN plus name block is replaced wholesale', () => {
  const r = trimText('Patient: Jane Citizen\nUMRN A1234567');
  assert.equal(r.text, TRIM_STUB);
});
test('clean text unchanged', () => {
  const r = trimText('Deploy the sweeper. JOSA-12 done.');
  assert.equal(r.changed, false);
  assert.equal(hasWaHealthMarker('nothing here'), false);
});
test('eligibility: status and 90 day cutoff', () => {
  assert.equal(isEligible({ status: 'done', updatedAt: OLD }, NOW), true);
  assert.equal(isEligible({ status: 'cancelled', updatedAt: OLD }, NOW), true);
  assert.equal(isEligible({ status: 'done', updatedAt: NEW }, NOW), false);
  assert.equal(isEligible({ status: 'in_progress', updatedAt: OLD }, NOW), false);
});
const mk = (issues, comments = {}, docs = {}) => ({
  listIssues: async () => issues,
  listComments: async (id) => comments[id] || [],
  listDocuments: async (id) => docs[id] || [],
  updateDescription: async () => { mk.calls.push('d'); },
  updateDocument: async () => { mk.calls.push('doc'); },
});
mk.calls = [];
test('dry run reports counts and ids, never text', async () => {
  const issues = [
    { id: 'a', identifier: 'JOSA-1', status: 'done', updatedAt: OLD, description: 'x@health.wa.gov.au' },
    { id: 'b', identifier: 'JOSA-2', status: 'done', updatedAt: OLD, description: 'clean' },
    { id: 'c', identifier: 'JOSA-3', status: 'done', updatedAt: NEW, description: 'UMRN A1234567' },
  ];
  const r = await planTrim(mk(issues, { b: [{ body: 'MRN: 1234567' }] }), NOW);
  assert.deepEqual({ ...r }, { scanned: 2, targets: 2, descriptions: 1, comments: 1, documents: 0, ids: ['JOSA-1', 'JOSA-2'] });
  assert.ok(!JSON.stringify(r).includes('health.wa'));
  assert.equal(mk.calls.length, 0);
});
test('zero targets today shape', async () => {
  const r = await planTrim(mk([]), NOW);
  assert.equal(r.targets, 0);
});
test('--apply is refused without Josh approval and performs no writes', async () => {
  await assert.rejects(() => applyTrim(mk([]), NOW, {}), /not approved/);
  assert.equal(mk.calls.length, 0);
});

test('the manual SQL excludes proof anywhere in a comment including quoted lines', async () => {
  const { COMMENT_TRIM_SQL } = await import('./paperclip-wa-health-trim.mjs');
  const pattern = COMMENT_TRIM_SQL.match(/AND c\.body !~ '([^']+)'/)[1];
  const excludes = new RegExp(pattern);
  for (const prefix of ['', 'note\n', 'note\r\n  > ', 'note\n- ', 'note\n* ']) {
    assert.ok(excludes.test(prefix + '[PROOF] result'));
  }
  assert.equal(excludes.test('ordinary comment'), false);
});
