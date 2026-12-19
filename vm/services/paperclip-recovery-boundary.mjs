import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { checkRollbackEvidence } from './paperclip-rollback-preflight.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const hold = reason => ({ decision: 'hold', reason });
const label = v => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 160;
const fixtureLimit = 1024 * 1024;
const exact = (observed, expected) => Array.isArray(observed) && new Set(observed).size === expected.length &&
  observed.length === expected.length && expected.every(value => observed.includes(value));
const under = (root, target) => {
  const rel = relative(root, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};

async function measure(dir, files) {
  if (!exact(await readdir(dir), files)) throw new Error('file set mismatch');
  const rows = [];
  for (const name of files) {
    // The test boundary only accepts flat, small, regular fixture files.
    const fd = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await fd.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(fixtureLimit)) throw new Error('unsupported fixture');
      const bytes = Buffer.alloc(Number(before.size) + 1);
      let used = 0;
      while (used < bytes.length) {
        const { bytesRead } = await fd.read(bytes, used, bytes.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const after = await fd.stat({ bigint: true });
      if (BigInt(used) !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
        throw new Error('fixture drift');
      }
      rows.push({ name, size: used, sha256: hash(bytes.subarray(0, used)) });
    } finally { await fd.close(); }
  }
  if (!exact(await readdir(dir), files)) throw new Error('fixture drift');
  return hash(JSON.stringify(rows));
}

function matchesHold(current, trust, epoch) {
  return current?.target === trust.target && current.holdId === trust.holdId &&
    Number.isSafeInteger(current.epoch) && current.epoch >= 0 && (epoch === undefined || current.epoch === epoch) &&
    exact(current.heldSeats, trust.seats);
}

function reportAccountsForAttempts(bytes, trust, epoch, digest) {
  if (!Buffer.isBuffer(bytes) || bytes.length > fixtureLimit || hash(bytes) !== digest) return false;
  const r = JSON.parse(bytes.toString('utf8'));
  if (r?.target !== trust.target || r.holdId !== trust.holdId || r.challenge !== trust.challenge ||
      r.holdEpoch !== epoch || r.complete !== true || !exact(r.seats, trust.seats) || !Array.isArray(r.attempts)) return false;
  const ids = new Set(), receipts = new Set();
  for (const a of r.attempts) {
    if (!label(a?.id) || ids.has(a.id) || !trust.seats.includes(a.seat) || a.state !== 'terminal' ||
        a.fenceInCandidate !== true || !label(a.receiptId) || receipts.has(a.receiptId) ||
        a.ownershipReleased !== true || a.claimHeld !== false) return false;
    ids.add(a.id);
    receipts.add(a.receiptId);
  }
  return true;
}

async function consume(nonceDir, trust) {
  // The trusted external directory is not copied from, nor located under, the recovery set.
  // Burn before the last checks. Do not unlink the marker after any failure or success.
  const nonce = await open(join(nonceDir, trust.challenge), 'wx', 0o600);
  try { await nonce.sync(); } finally { await nonce.close(); }
  const parent = await open(nonceDir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await parent.sync(); } finally { await parent.close(); }
}

// Disposable offline integration only. readReport/readHold, nonceDir, key and time must be independently
// provisioned; this module cannot prove those sources are authoritative or lease a real hold.
// No restore callback, execution, state replacement or permission is exposed.
export async function reviewRecoveryBoundary({ candidateDir, trust, witness, readReport, readHold, now = Date.now } = {}) {
  if (process.platform !== 'linux' || typeof readReport !== 'function' || typeof readHold !== 'function' ||
      typeof now !== 'function' || !Array.isArray(trust?.files) || !trust.files.length ||
      new Set(trust.files).size !== trust.files.length ||
      !trust.files.every(name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(name)) ||
      !Array.isArray(trust.seats) || !trust.seats.length || new Set(trust.seats).size !== trust.seats.length ||
      !trust.seats.every(label)) return hold('independent_boundary_unavailable');
  try {
    const [dir, nonces] = await Promise.all([realpath(candidateDir), realpath(trust.nonceDir)]);
    if (under(dir, nonces) || under(nonces, dir)) return hold('challenge_store_not_independent');
    const first = await readHold();
    if (!matchesHold(first, trust)) return hold('intake_not_held');
    const epoch = first.epoch;
    const manifestSha256 = await measure(dir, trust.files);
    const policy = checkRollbackEvidence({ manifestSha256, witness, trust, now: now() });
    if (policy.decision !== 'eligible_for_review') return policy;
    const reportMatches = async () => reportAccountsForAttempts(await readReport(), trust, epoch, policy.reconciliationSha256);
    if (!await reportMatches()) return hold('reconciliation_report_unverified');
    try { await consume(nonces, trust); } catch { return hold('challenge_used_or_unavailable'); }
    if (!matchesHold(await readHold(), trust, epoch) || (await measure(dir, trust.files)) !== manifestSha256 ||
        !await reportMatches() || !matchesHold(await readHold(), trust, epoch) ||
        checkRollbackEvidence({ manifestSha256, witness, trust, now: now() }).decision !== 'eligible_for_review') {
      return hold('evidence_changed_after_challenge_consumption');
    }
    return { decision: 'eligible_for_isolated_review', manifestSha256, reconciliationSha256: policy.reconciliationSha256 };
  } catch {
    return hold('boundary_evidence_unreadable');
  }
}
