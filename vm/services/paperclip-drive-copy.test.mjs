// Fakes stand in for rclone, ssh, Composio, Drive and the Hub. The real server script, lock and Hermes script run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { backupTime, chooseBackup, hermesInput, parseArgs } from './paperclip-drive-copy.mjs';

const SCRIPT = fileURLToPath(new URL('./paperclip-drive-copy.mjs', import.meta.url));
const FOLDER = '1Xf_aSrSOS-QY5TmUm7BQPm9JJen3AudT';
const HERMES_FOLDER = '1Yq6hgldnl4KyOYUUFeL-aBOC_tYDIRDS';
const LINK = 'https://acct.r2.cloudflarestorage.com/b/o?X-Amz-Signature=LINKSECRET&a=%22';
const BODY = 'age-encryption.org/v1\nsynthetic';
const stamp = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
const named = (ms) => `paperclip-cloud-${stamp(ms)}.tar.gz.age`;
const FRESH = named(Date.now() - 3600_000);
const hermesNamed = (ms) => `hermes-daily-${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z.enc`;
const HERMES = hermesNamed(Date.now() - 2 * 3600_000);
const HERMES_BODY = `${'manifest.txt'.padEnd(512, '.')}format: HERMES-BACKUP-V1\nmode: daily\n`;
const OLD = named(Date.now() - 27 * 3600_000);
const drive = (name, body = BODY, more = {}) => ({ id: 'x', name, size: String(body.length), parents: [FOLDER],
  md5Checksum: createHash('md5').update(body).digest('hex'), ...more });

const inDrive = (name) => (name.startsWith('hermes-') ? drive(name, HERMES_BODY, { parents: [HERMES_FOLDER] }) : drive(name));

async function setup(t, { names = [FRESH], body = BODY, files = [], hermes = HERMES, hermesBody = HERMES_BODY, hermesFiles = [inDrive(HERMES)], upload, find, hub = 200, composio = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-copy-'));
  const state = { files: [...files], hermesFiles: [...hermesFiles], calls: [], checkins: [], auth: [] };
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const json = JSON.parse(text);
    if (req.url === '/checkin') {
      state.checkins.push(json);
      state.auth.push(req.headers.authorization);
      return res.writeHead(hub).end('{}');
    }
    const slug = req.url.slice(1);
    state.calls.push({ slug, args: json });
    let data = {};
    let error = null;
    if (slug === 'GOOGLEDRIVE_LIST_FILES' && json.q.includes(HERMES_FOLDER)) data = { files: state.hermesFiles };
    else if (slug === 'GOOGLEDRIVE_LIST_FILES') data = find ? find(state) : { files: state.files };
    else if (json.parent_folder_id === HERMES_FOLDER) state.hermesFiles.push(inDrive(json.name));
    else if (upload) error = upload(state, json) ?? null;
    else state.files.push(drive(json.name));
    return res.end(JSON.stringify({ successful: !error, data, error }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true }); });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const file = (name, text, mode) => fs.writeFileSync(path.join(dir, name), text, { mode });
  file('list', `${names.join('\n')}\n${names[0]}.sha256\n`);
  file('body', body);
  file('hermes-list', `${hermes}\n${hermes}.sha256\n`);
  file('hermes-body', hermesBody);
  file('hub.key', 'HUBSECRET\n');
  if (composio) file('composio', `#!/bin/sh
echo "composio $*" >> ${dir}/argv
exec curl -s --data-binary @- "${base}$2"
`, 0o755);
  file('rclone', `#!/bin/sh\necho "rclone $*" >> ${dir}/argv\np=; case "$*" in *:paperclip-backups/hermes*) p=hermes-;; esac\ncase $1 in lsf) cat ${dir}/$p"list";; cat) cat ${dir}/$p"body";; link) echo '${LINK}';; esac\n`, 0o755);
  file('ssh', `#!/bin/sh\necho "ssh $*" >> ${dir}/argv\necho banner\nsed -e "s#^HOME = .*#HOME = '${dir}'#" -e "s#^COMPOSIO = .*#COMPOSIO = '${dir}/composio'#" -e 's/^LOOKS, WAIT = .*/LOOKS, WAIT = 2, 0/' | python3 -I -B -\n`, 0o755);
  const env = { PATH: `${dir}:${process.env.PATH}`, DRIVE_COPY_LOCK: path.join(dir, 'lock'), EDGE_HUB_CHECKIN_URL: `${base}checkin`,
    EDGE_HUB_CHECKIN_KEY_FILE: path.join(dir, 'hub.key') };
  const go = (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      const argv = fs.existsSync(path.join(dir, 'argv')) ? fs.readFileSync(path.join(dir, 'argv'), 'utf8') : '';
      assert.doesNotMatch(out + argv + JSON.stringify(state.checkins), /SECRET/, 'nothing secret is printed or on a command line');
      resolve({ code, out, argv });
    });
  });
  return { state, go, env, dir };
}
const uploads = (state) => state.calls.filter((c) => c.slug === 'GOOGLEDRIVE_UPLOAD_FROM_URL');

test('copies the newest backup, checks it and reports ok', async (t) => {
  const { state, go } = await setup(t, { names: [OLD, FRESH] });
  const { code, out, argv } = await go();
  assert.equal(code, 0, out);
  assert.deepEqual(uploads(state).map((c) => c.args), [{ name: FRESH, source_url: LINK, parent_folder_id: FOLDER, mime_type: 'application/octet-stream' }]);
  assert.deepEqual(state.checkins, [{ agent: 'backup-paperclip-drive', kind: 'service', host: 'paperclip-cloud', status: 'ok', interval_min: 1440, note: 'Drive copy checked' }]);
  assert.equal(state.auth[0], 'Bearer HUBSECRET');
  assert.match(argv, /composio execute GOOGLEDRIVE_UPLOAD_FROM_URL --account \S+ --data - /);
  assert.match(argv, /rclone link --expire 1h r2:paperclip-backups\/daily\//);
});

test('the same file already in Drive is a success with no upload', async (t) => {
  const { state, go } = await setup(t, { files: [drive(FRESH)] });
  assert.equal((await go()).code, 0);
  assert.equal(uploads(state).length, 0);
  assert.equal(state.checkins[0].status, 'ok');
});

const failures = {
  'a different file with the same name': [{ files: [drive(FRESH, 'other')] }, 'Drive has a different file with the same name', 0],
  'one matching and one different file': [{ files: [drive(FRESH), drive(FRESH, 'other')] }, 'Drive has a different file with the same name', 0],
  'an unfiltered lookup': [{ files: [drive('something else')] }, 'could not check the Drive folder', 0],
  'a file in another folder': [{ files: [drive(FRESH, BODY, { parents: ['y'] })] }, 'could not check the Drive folder', 0],
  'a file with no md5': [{ files: [drive(FRESH, BODY, { md5Checksum: undefined })] }, 'could not check the Drive folder', 0],
  'more pages': [{ find: () => ({ files: [], nextPageToken: 'n' }) }, 'could not check the Drive folder', 0],
  'an answer with no list': [{ find: () => ({}) }, 'could not check the Drive folder', 0],
  'an upload that never lands': [{ upload: () => 'refused LINKSECRET' }, 'the file did not arrive in Drive', 1],
  'an upload that lands damaged': [{ upload: (s, a) => { s.files.push(drive(a.name, 'short')); } }, 'Drive copy does not match the backup', 1],
  'an unencrypted file': [{ body: 'plain text backup contents' }, 'backup is not age-encrypted', 0],
  'an empty file': [{ body: '' }, 'backup is not age-encrypted', 0],
  'an old backup': [{ names: [OLD] }, 'newest backup is over 24 hours old', 0],
  'no backup': [{ names: ['notes.txt'] }, 'no backup found in R2', 0],
  'no Composio program': [{ composio: false }, 'Composio program not found on Hermes Cloud', 0],
};
for (const [title, [options, note, sent]] of Object.entries(failures)) {
  test(`${title} fails and says so`, async (t) => {
    const { state, go } = await setup(t, options);
    const { code, out } = await go();
    assert.equal(code, 1, out);
    assert.equal(uploads(state).length, sent);
    assert.deepEqual(state.checkins.map((c) => [c.status, c.note]), [['fail', note]]);
  });
}

test('an upload that reports an error but lands is accepted, and never sent twice', async (t) => {
  const { state, go } = await setup(t, { upload: (s, a) => { s.files.push(drive(a.name)); return 'timed out'; } });
  assert.equal((await go()).code, 0);
  assert.equal(uploads(state).length, 1);
});

test('dry run makes no link, uploads nothing and reports nothing', async (t) => {
  const { state, go } = await setup(t);
  const { code, out, argv } = await go('--dry-run');
  assert.equal(code, 0, out);
  assert.match(out, /not in Drive yet/);
  assert.doesNotMatch(argv, /rclone link/);
  assert.deepEqual([uploads(state).length, state.checkins.length], [0, 0]);
});

test('backfill takes an older file and leaves the daily report alone', async (t) => {
  const { state, go } = await setup(t, { names: [OLD, FRESH] });
  assert.equal((await go('--backfill', OLD)).code, 0);
  assert.equal(uploads(state)[0].args.name, OLD);
  assert.equal(state.checkins.length, 0);
  assert.equal((await go('--backfill', '../x')).code, 2);
  assert.equal((await go('--backfill', named(0))).code, 1);
});

test('only one copy runs at a time, and an unreachable Hub is exit 3', async (t) => {
  const { go, env, dir, state } = await setup(t, { hub: 500 });
  const holder = spawn('flock', [env.DRIVE_COPY_LOCK, 'sh', '-c', `touch ${dir}/held; cat`], { stdio: ['pipe', 'ignore', 'ignore'] });
  while (!fs.existsSync(path.join(dir, 'held'))) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await go()).code, 75);
  assert.equal(state.calls.length, 0);
  holder.stdin.end();
  await new Promise((r) => holder.on('close', r));
  assert.equal((await go()).code, 3);
  assert.equal(state.checkins.length, 3);
});

test('names, dates and arguments', () => {
  assert.equal(backupTime('paperclip-cloud-20261231-030200.tar.gz.age'), Date.parse('2026-12-30T19:02:00Z'));
  const nowMs = Date.parse('2026-12-30T19:45:00Z');
  assert.throws(() => chooseBackup('paperclip-cloud-20270101-030200.tar.gz.age\n', { nowMs }), /future_date/);
  assert.throws(() => chooseBackup('paperclip-cloud-20269999-030200.tar.gz.age\n', { nowMs }), /bad_name/);
  assert.throws(() => parseArgs(['--backfill']), /usage/);
  assert.throws(() => parseArgs(['--force']), /usage/);
  assert.match(hermesInput({ link: LINK }), /\nmain\("\{\\"link\\"/);
});

test('units: 05:15 Perth, catch-up, locked down, alert on failure', () => {
  const read = (end) => fs.readFileSync(new URL(`./paperclip-drive-copy.${end}`, import.meta.url), 'utf8');
  assert.match(read('timer'), /^OnCalendar=\*-\*-\* 05:15:00 Australia\/Perth\nPersistent=true$/m);
  for (const line of ['OnFailure=paperclip-alert@%n.service', 'Environment=RCLONE_CONFIG=/root/.config/rclone/rclone.conf', 'TimeoutStartSec=45min', 'NoNewPrivileges=true',
    'ProtectSystem=strict', 'StateDirectory=paperclip-drive-copy']) assert.ok(read('service').split('\n').includes(line), line);
});

test('with no Hub key the copy still succeeds and says the Hub was not told', async (t) => {
  const { state, go, env } = await setup(t);
  fs.rmSync(env.EDGE_HUB_CHECKIN_KEY_FILE);
  const { code, out } = await go();
  assert.equal(code, 0, out);
  assert.match(out, /the Hub was not told/);
  assert.deepEqual([uploads(state).length, state.checkins.length], [1, 0]);
});

test('the Hermes Cloud backup is copied to its own folder, and only the Paperclip row is reported', async (t) => {
  const { state, go } = await setup(t, { files: [drive(FRESH)], hermesFiles: [] });
  const { code, out, argv } = await go();
  assert.equal(code, 0, out);
  assert.deepEqual(uploads(state).map((c) => [c.args.name, c.args.parent_folder_id]), [[HERMES, HERMES_FOLDER]]);
  assert.match(argv, /rclone link --expire 1h r2:paperclip-backups\/hermes\//);
  assert.deepEqual(state.checkins.map((c) => [c.agent, c.status]), [['backup-paperclip-drive', 'ok']]);
});

const hermesFailures = {
  'an old one': [{ hermes: hermesNamed(Date.now() - 27 * 3600_000), hermesFiles: [] }, /FAILED \(hermes\): newest backup is over 24 hours old/],
  'one that is not encrypted': [{ hermesBody: 'plain text', hermesFiles: [] }, /FAILED \(hermes\): backup is not an encrypted Hermes/],
  'a different file with its name': [{ hermesFiles: [drive(HERMES, 'other', { parents: [HERMES_FOLDER] })] }, /FAILED \(hermes\): Drive has a different file/],
};
for (const [title, [options, line]] of Object.entries(hermesFailures)) {
  test(`a Hermes Cloud backup problem fails the run: ${title}`, async (t) => {
    const { state, go } = await setup(t, options);
    const { code, out } = await go();
    assert.equal(code, 1, out);
    assert.match(out, line);
    assert.equal(uploads(state).length, 1, 'the Paperclip copy still goes');
    assert.equal(state.checkins[0].status, 'ok');
  });
}

test('a Paperclip problem does not stop the Hermes Cloud copy', async (t) => {
  const { state, go } = await setup(t, { names: [OLD], hermesFiles: [] });
  assert.equal((await go()).code, 1);
  assert.deepEqual(uploads(state).map((c) => c.args.name), [HERMES]);
});

test('Hermes Cloud names are in UTC, and backfill finds the right set', async (t) => {
  assert.equal(backupTime('hermes-daily-20261231T192501Z.enc'), Date.parse('2026-12-31T19:25:01Z'));
  const { state, go } = await setup(t, { hermesFiles: [] });
  assert.equal((await go('--backfill', HERMES)).code, 0);
  assert.deepEqual(uploads(state).map((c) => c.args.parent_folder_id), [HERMES_FOLDER]);
});
