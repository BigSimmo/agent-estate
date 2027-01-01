#!/usr/bin/env node
// Daily copy of the newest encrypted Paperclip and Hermes Cloud backups from R2 to josh's private Google Drive, with no
// PC involved.
// This server reads the backup's bytes to check them, then hands Hermes Cloud a one-hour download link. Google Drive
// fetches the file through the Composio connection Hermes Cloud already holds. Nothing in Drive is replaced or deleted.
// The link and keys are never printed, logged, put on a command line or written to disk.
//
//   node paperclip-drive-copy.mjs [--dry-run] [--backfill NAME]
//
// Exit codes: 0 copied (or already there) and checked; 1 failed; 2 wrong arguments; 3 copied and checked but the Hub
// check-in did not arrive (with no check-in key on this server it is skipped, and says so); 75 another copy is running.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MINUTE = 60_000;
const MAX_AGE_MS = 24 * 60 * MINUTE;
// What each set looks like in R2. `head` is the text every encrypted file of that kind holds at `at`.
const SETS = {
  paperclip: { dir: 'daily', zone: '+08:00', at: 0, head: 'age-encryption.org/v1', wrong: 'not_age',
    name: /^paperclip-cloud-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.tar\.gz\.age$/ },
  hermes: { dir: 'hermes', zone: 'Z', at: 512, head: 'format: HERMES-BACKUP-V1\n', wrong: 'not_hermes',
    name: /^hermes-daily-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.enc$/ },
};
const setOf = (name) => Object.keys(SETS).find((set) => SETS[set].name.test(name ?? ''));
// Hermes Cloud ends the run itself, even if this connection drops.
export const HERMES_COMMAND = 'exec timeout -k 5 840 /opt/hermes/.venv/bin/python -I -B -X utf8 -';

// The only failure texts that leave this script.
const REASONS = {
  list_failed: 'could not list backups in R2',
  no_backup: 'no backup found in R2',
  bad_name: 'not a backup file name',
  not_found: 'that backup is not in R2',
  too_old: 'newest backup is over 24 hours old',
  future_date: 'newest backup is dated in the future',
  read_failed: 'could not read the backup from R2',
  not_age: 'backup is not age-encrypted',
  not_hermes: 'backup is not an encrypted Hermes Cloud backup',
  link_failed: 'could not make the download link',
  hermes_failed: 'Hermes Cloud did not finish the copy',
  composio_not_configured: 'Composio program not found on Hermes Cloud',
  composio_failed: 'Composio did not answer properly',
  lookup_failed: 'could not check the Drive folder',
  conflict: 'Drive has a different file with the same name',
  upload_failed: 'the file did not arrive in Drive',
  mismatch: 'Drive copy does not match the backup',
  unexpected: 'unexpected error',
};
class Failure extends Error {
  constructor(code) { super(Object.hasOwn(REASONS, code) ? code : 'unexpected'); }
}
const reasonOf = (error) => REASONS[error instanceof Failure ? error.message : 'unexpected'];

export function parseArgs(argv) {
  const options = { dryRun: false, backfill: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') options.dryRun = true;
    else if (argv[i] === '--backfill' && setOf(argv[i + 1])) options.backfill = argv[i += 1];
    else throw new Error('usage: paperclip-drive-copy.mjs [--dry-run] [--backfill BACKUP-FILE-NAME]');
  }
  return options;
}

/** The time in a backup's name: Perth time for Paperclip (backup-to-r2.sh), UTC for Hermes Cloud. */
export function backupTime(name) {
  const kind = SETS[setOf(name)];
  const m = kind?.name.exec(name);
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${kind.zone}`) : NaN;
}

export function chooseBackup(listing, { set = 'paperclip', backfill = null, nowMs = Date.now() } = {}) {
  const names = listing.split('\n').map((line) => line.trim()).filter((name) => SETS[set].name.test(name)).sort();
  if (backfill) {
    if (!names.includes(backfill)) throw new Failure('not_found');
    return backfill;
  }
  const newest = names.at(-1);
  if (!newest) throw new Failure('no_backup');
  const age = nowMs - backupTime(newest);
  if (!Number.isFinite(age)) throw new Failure('bad_name');
  if (age < -5 * MINUTE) throw new Failure('future_date');
  if (age > MAX_AGE_MS) throw new Failure('too_old');
  return newest;
}

/** Run a command and hand its output to `onData`. Its error text is dropped, because it could hold a link. */
function run(command, args, { env, input = '', timeoutMs, onData }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    const finish = (ok) => { clearTimeout(timer); resolve(ok); };
    child.stdout.on('data', onData);
    child.stdin.on('error', () => {});
    child.once('error', () => finish(false));
    child.once('close', (code) => finish(code === 0));
    child.stdin.end(input);
  });
}

async function output(command, args, options) {
  const chunks = [];
  const ok = await run(command, args, { ...options, onData: (chunk) => chunks.push(chunk) });
  return ok ? Buffer.concat(chunks).toString('utf8') : null;
}

/** Read the whole object once: its size, md5 and first bytes all come from what R2 really holds. */
async function fingerprint(object, kind, env) {
  const md5 = createHash('md5');
  let size = 0;
  let head = Buffer.alloc(0);
  const need = kind.at + kind.head.length;
  const ok = await run('rclone', ['cat', object], { env, timeoutMs: 15 * MINUTE, onData: (chunk) => {
    if (head.length < need) head = Buffer.concat([head, chunk]).subarray(0, need);
    md5.update(chunk);
    size += chunk.length;
  } });
  if (!ok) throw new Failure('read_failed');
  if (head.toString('latin1', kind.at) !== kind.head) throw new Failure(kind.wrong);
  return { size, md5: md5.digest('hex') };
}

/** The request travels on stdin behind the script. A JSON string is also a Python string. */
export function hermesInput(request) {
  const script = readFileSync(fileURLToPath(new URL('./paperclip_drive_copy_hermes.py', import.meta.url)), 'utf8');
  return `${script}\nmain(${JSON.stringify(JSON.stringify(request))})\n`;
}

/** The cloud worker's own SSH settings, written out here because this job runs as root and must not load files another
 * user can change. */
export function hermesSshArgs(env) {
  const get = (name) => String(env[`HERMES_CLOUD_SSH_${name}`] || '').trim();
  const host = get('HOST') || 'hermes-cloud';
  const args = ['BatchMode=yes', 'ConnectTimeout=10', 'Compression=no', 'GSSAPIAuthentication=no', 'LogLevel=ERROR',
    'ServerAliveInterval=20', 'ServerAliveCountMax=3', 'IdentityAgent=none', 'IdentitiesOnly=yes',
    ...(get('KEY_FILE') ? [] : ['PubkeyAuthentication=no']),
    ...(get('KNOWN_HOSTS') ? [`UserKnownHostsFile=${get('KNOWN_HOSTS')}`, 'StrictHostKeyChecking=yes'] : []),
  ].flatMap((option) => ['-o', option]);
  if (get('KEY_FILE')) args.push('-i', get('KEY_FILE'));
  return [...args, get('USER') ? `${get('USER')}@${host}` : host, HERMES_COMMAND];
}

async function askHermes(request, env) {
  const text = await output(env.HERMES_CLOUD_SSH_EXE || 'ssh', hermesSshArgs(env),
    { env, input: hermesInput(request), timeoutMs: 15 * MINUTE });
  let answer;
  // Login banners may come first; the answer is the last line.
  try { answer = JSON.parse(text.trim().split('\n').pop()); } catch { throw new Failure('hermes_failed'); }
  if (answer?.ok !== true) throw new Failure(answer?.code);
  return answer;
}

export async function copyBackup({ set = 'paperclip', dryRun = false, backfill = null, env = process.env, nowMs = Date.now() } = {}) {
  const folder = `${env.R2_REMOTE || 'r2'}:${env.R2_BUCKET || 'paperclip-backups'}/${SETS[set].dir}`;
  const listing = await output('rclone', ['lsf', '--files-only', folder], { env, timeoutMs: 2 * MINUTE });
  if (listing === null) throw new Failure('list_failed');
  const name = chooseBackup(listing, { set, backfill, nowMs });
  const object = `${folder}/${name}`;
  const expected = await fingerprint(object, SETS[set], env);
  const request = { set, name, ...expected };
  if (!dryRun) {
    const link = (await output('rclone', ['link', '--expire', '1h', object], { env, timeoutMs: MINUTE }))?.trim();
    if (!/^https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[\x21-\x7e]+$/i.test(link ?? '')) throw new Failure('link_failed');
    request.link = link;
  }
  const answer = await askHermes(request, env);
  if (dryRun && answer.result === 'absent') return { name, result: 'absent' };
  if (!['present', 'uploaded'].includes(answer.result)) throw new Failure('hermes_failed');
  if (answer.md5 !== expected.md5 || answer.size !== expected.size) throw new Failure('mismatch');
  return { name, result: answer.result };
}

export async function checkIn(status, note, { env = process.env, fetchFn = fetch, waitMs = 5000 } = {}) {
  let key = env.EDGE_HUB_CHECKIN_KEY?.trim();
  try { key ||= readFileSync(env.EDGE_HUB_CHECKIN_KEY_FILE || '/run/paperclip-secrets/edge-hub-checkin.key', 'utf8').trim(); } catch { /* no key */ }
  if (!key) return null; // No key on this server: nothing to report with, and not a failure of the copy.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt) await sleep(waitMs);
    try {
      const response = await fetchFn(env.EDGE_HUB_CHECKIN_URL || 'https://edge.joshsimpson.me/api/checkin', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ agent: 'backup-paperclip-drive', kind: 'service', host: 'paperclip-cloud', status,
          interval_min: 1440, note }),
      });
      await response.body?.cancel();
      if (response.ok) return true;
    } catch { /* try again */ }
  }
  return false;
}

/** One set. Prints what happened, and returns the reason when it failed. */
async function copySet(set, options, env) {
  try {
    const { name, result } = await copyBackup({ ...options, set, env });
    console.log(`${options.dryRun ? 'dry run: ' : ''}${name}: ${{ present: 'already in Drive, checked',
      uploaded: 'copied to Drive, checked', absent: 'readable and not in Drive yet' }[result]}`);
    return null;
  } catch (error) {
    console.error(`FAILED (${set}): ${reasonOf(error)}`);
    return reasonOf(error);
  }
}

export async function main(options, { env = process.env, ...rest } = {}) {
  if (options.backfill) return await copySet(setOf(options.backfill), options, env) ? 1 : 0;
  const failed = await copySet('paperclip', options, env);
  // A dry run says nothing about today's copy, so only the daily run reports to the Hub.
  const arrived = options.dryRun ? true : await checkIn(failed ? 'fail' : 'ok', failed ?? 'Drive copy checked', { env, ...rest });
  if (arrived === null) console.log('no Hub key on this server, so the Hub was not told');
  if (arrived === false) console.error('Hub check-in did not arrive');
  // The Hub row above is Paperclip's. A failed Hermes Cloud copy fails this run, which raises the server's own alert.
  const hermesFailed = await copySet('hermes', options, env);
  if (failed || hermesFailed) return 1;
  return arrived === false ? 3 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(2); }
  const env = { ...process.env };
  if (env.DRIVE_COPY_LOCKED === '1') {
    process.exitCode = await main(options, { env });
  } else {
    const lock = env.DRIVE_COPY_LOCK || '/var/lib/paperclip-drive-copy/lock';
    const { status } = spawnSync('flock', ['-n', '-E', '75', lock, process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { env: { ...env, DRIVE_COPY_LOCKED: '1' }, stdio: ['ignore', 'inherit', 'inherit'] });
    if (status === 75) console.error('another copy is running');
    process.exitCode = [0, 1, 2, 3, 75].includes(status) ? status : 1;
  }
}
