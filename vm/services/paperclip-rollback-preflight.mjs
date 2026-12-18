import { verify } from 'node:crypto';

const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 160 && value.trim() === value;
const pendingFields = ['laterFencesMissing', 'queued', 'running', 'leased', 'terminalUncollected',
  'ownershipUnreleased', 'claimHolds', 'unknown'];
const hold = reason => ({ decision: 'hold', reason });

// Offline gate only. Trust and the fresh hold/challenge must come from outside the recovery set.
// The digest is measured from the selected recovery manifest, never copied from the witness.
export function checkRollbackEvidence(input) {
  const { manifestSha256, witness, trust, now = Date.now() } = input ?? {};
  if (!sha256(manifestSha256) || !Number.isSafeInteger(now) || now < 0) return hold('invalid_input');
  if (!label(trust?.target) || !label(trust?.holdId) || !sha256(trust?.challenge) ||
      trust?.publicKey?.type !== 'public' || trust.publicKey.asymmetricKeyType !== 'ed25519') {
    return hold('independent_authority_not_configured');
  }
  if (typeof witness?.payload !== 'string' || witness.payload.length > 8192 ||
      typeof witness.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(witness.signature)) {
    return hold('independent_witness_missing_or_malformed');
  }
  let statement;
  try {
    const signature = Buffer.from(witness.signature, 'base64url');
    if (signature.toString('base64url') !== witness.signature ||
        !verify(null, Buffer.from(witness.payload, 'utf8'), trust.publicKey, signature)) return hold('invalid_witness_signature');
    statement = JSON.parse(witness.payload);
  } catch {
    return hold('invalid_witness');
  }
  if (statement?.protocol !== 'paperclip-rollback-evidence/v1' || statement.target !== trust.target ||
      statement.holdId !== trust.holdId || statement.challenge !== trust.challenge ||
      statement.manifestSha256 !== manifestSha256) return hold('witness_target_or_snapshot_mismatch');
  if (!Number.isSafeInteger(statement.observedAt) || statement.observedAt < 0 ||
      statement.observedAt > now || now - statement.observedAt > 300_000) return hold('witness_not_fresh');
  if (statement.allSeatsHeld !== true || statement.inventoryComplete !== true || !sha256(statement.reconciliationSha256)) {
    return hold('hold_or_inventory_unverified');
  }
  const pending = statement.pending;
  if (!pending || typeof pending !== 'object' || Array.isArray(pending) ||
      Object.keys(pending).length !== pendingFields.length ||
      pendingFields.some(key => !Object.hasOwn(pending, key) || pending[key] !== 0)) return hold('work_not_reconciled');
  return { decision: 'eligible_for_review', reconciliationSha256: statement.reconciliationSha256 };
}
