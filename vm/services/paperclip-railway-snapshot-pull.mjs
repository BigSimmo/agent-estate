#!/usr/bin/env node
// Copies the daily Railway billing snapshot from the Automation Hub (JOSA-770) document
// `railway-spend-snapshot` into PAPERCLIP_SPEND_RAILWAY_FILE for the spend meter.
// A scheduled Claude task with Railway connector access writes that document each morning;
// this VM timer pulls it so the sweeper's Railway reader has a fresh local file. Billing totals only.
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOC_KEY = 'railway-spend-snapshot';
const finite = value => typeof value === 'number' && Number.isFinite(value);
const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

// Returns only the fields the spend reader uses, or throws if the snapshot is malformed.
export function parseSnapshot(body) {
  if (typeof body !== 'string') throw new Error('Snapshot document has no body');
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('Snapshot document has no JSON object');
  let value;
  try {
    value = JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error('Snapshot JSON does not parse');
  }
  const { month, asOf, bill, usage } = value ?? {};
  if (!/^\d{4}-\d{2}$/.test(month ?? '') || !isoTime(asOf)) throw new Error('Snapshot needs month and asOf');
  if (!isoTime(bill?.billingPeriod?.start) || !isoTime(bill?.billingPeriod?.end) ||
      !finite(bill?.currentBill) || !finite(bill?.projectedBill)) throw new Error('Snapshot bill is incomplete');
  if (!finite(usage?.total) || usage?.unit !== 'USD' || !isoTime(usage?.range?.start)) {
    throw new Error('Snapshot usage is incomplete');
  }
  return {
    month, asOf,
    bill: { billingPeriod: { start: bill.billingPeriod.start, end: bill.billingPeriod.end },
      currentBill: bill.currentBill, projectedBill: bill.projectedBill },
    usage: { total: usage.total, unit: usage.unit, range: { start: usage.range.start, end: usage.range?.end ?? null } },
  };
}

export function writeAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw error;
  }
}

export async function pullSnapshot({ env = process.env, fetcher = fetch, write = writeAtomic } = {}) {
  const file = env.PAPERCLIP_SPEND_RAILWAY_FILE;
  const issueId = env.PAPERCLIP_SPEND_HUB_ISSUE_ID;
  const key = env.PAPERCLIP_SWEEPER_WRITER_KEY;
  if (!file || !issueId || !key) {
    return { pulled: false, reason: 'missing setting', missing: ['PAPERCLIP_SPEND_RAILWAY_FILE',
      'PAPERCLIP_SPEND_HUB_ISSUE_ID', 'PAPERCLIP_SWEEPER_WRITER_KEY'].filter(name => !env[name]) };
  }
  // Loopback only: the writer key never leaves the VM.
  const url = `http://127.0.0.1:3101/api/issues/${encodeURIComponent(issueId)}/documents/${DOC_KEY}`;
  const response = await fetcher(url, { headers: { authorization: `Bearer ${key}` },
    redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (response.status === 404) return { pulled: false, reason: 'no snapshot document yet' };
  if (!response.ok) throw new Error(`Snapshot read failed (HTTP ${response.status})`);
  const doc = await response.json();
  const snapshot = parseSnapshot(doc?.body);
  write(file, snapshot);
  return { pulled: true, month: snapshot.month, asOf: snapshot.asOf };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  pullSnapshot().then(result => {
    console.log(JSON.stringify(result));
  }).catch(error => {
    console.error(JSON.stringify({ pulled: false, error: error.message }));
    process.exitCode = 1;
  });
}
