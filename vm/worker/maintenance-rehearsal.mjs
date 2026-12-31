// Offline only. No service control, credentials, configuration edits or network calls.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { render } from './stage-maintenance-grant.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
export const admissionHash = 'e72cd7ff0de0cb77a8f4299d637eabe1d1f68c138abece507ac97dbc72d9fd70';

export function checkSnapshots(first, last, now) {
  function check(s) {
    const { board, worker, at } = s;
    if (!Number.isSafeInteger(at) || board?.draining !== true || board.ownerId != null ||
        board.activeRuns !== 0 || board.pendingWakes !== 0 || board.quiescent !== true)
      throw Error('Board not quiescent');
    const start = Date.parse(board.startedAt), end = Date.parse(board.expiresAt);
    if (!(start <= at && at < end && end - start <= 90 * 60000) ||
        new Date(start).toISOString() !== board.startedAt || new Date(end).toISOString() !== board.expiresAt)
      throw Error('Expected a bounded, active board window');
    if (worker?.ok !== true || worker.sidecarIdle !== true || worker.bootReconciliationPending !== false ||
        !['activeLeases','running','queued','inFlightAdmissions','terminalUncollected','unknownRuns',
          'unadoptableRuns'].every(field => worker[field] === 0)) throw Error('Worker not drained');
  }
  check(first);
  check(last);
  if (first.board.startedAt !== last.board.startedAt || first.board.expiresAt !== last.board.expiresAt ||
      last.at - first.at < 60000 || !Number.isSafeInteger(now) || last.at > now || now - last.at > 15000)
    throw Error('Need two fresh checks one minute apart in the same hold');
  if (Date.parse(last.board.expiresAt) - now < 30 * 60000)
    throw Error('Less than 30 minutes remain');
  return { startedAt: last.board.startedAt, expiresAt: last.board.expiresAt };
}

export function prepare(route, admission, out) {
  const original = readFileSync(route);
  const native = readFileSync(admission);
  if (digest(native) !== admissionHash) throw Error('Unexpected native admission version');
  const candidate = render(original.toString('utf8'));
  const grant = readFileSync(new URL('./maintenance-grant.mjs', import.meta.url));
  const files = {
    'rollback/instance-settings.js': original,
    'candidate/instance-settings.js': candidate,
    'candidate/maintenance-grant.mjs': grant,
  };
  mkdirSync(out, { mode: 0o700 });
  for (const sub of ['rollback','candidate']) mkdirSync(join(out, sub), { mode: 0o700 });
  const hashes = {};
  for (const [name, data] of Object.entries(files)) {
    const target = join(out, name);
    writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
    hashes[name] = digest(data);
    if (digest(readFileSync(target)) !== hashes[name]) throw Error('Staging readback mismatch');
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({
    offlineOnly: true, admissionHash, hashes, requiresAbsentSibling: true,
  }, null, 2), { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, a, b, out] = process.argv.slice(2);
  if (mode === 'prepare' && a && b && out) {
    prepare(a, b, out);
  } else if (mode === 'check' && a && b && !out) {
    const read = path => JSON.parse(readFileSync(path, 'utf8'));
    const window = checkSnapshots(read(a), read(b), Date.now());
    console.log(JSON.stringify({ ...window, evidenceOnly: true, deploymentAuthorized: false }));
  } else {
    throw Error('Use prepare <route> <admission> <new directory> or check <first.json> <last.json>');
  }
}
