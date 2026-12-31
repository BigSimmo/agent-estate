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
const LINK = 'https://acct.r2.cloudflarestorage.com/b/o?X-Amz-Signature=LINKSECRET&a=%22';
const BODY = 'age-encryption.org/v1\nsynthetic';
const stamp = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
const named = (ms) => `paperclip-cloud-${stamp(ms)}.tar.gz.age`;
const FRESH = named(Date.now() - 3600_000);
const OLD = named(Date.now() - 27 * 3600_000);
const drive = (name, body = BODY, more = {}) => ({ id: 'x', name, size: String(body.length), parents: [FOLDER],
  md5Checksum: createHash('md5').update(body).digest('hex'), ...more });

async function setup(t, { names = [FRESH], body = BODY, files = [], upload, find, hub = 200, sse = false, config } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-copy-'));
  const state = { files: [...files], calls: [], checkins: [], auth: [] };
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const json = JSON.parse(text);
    if (req.url === '/checkin') {
      state.checkins.push(json);
      state.auth.push(req.headers.authorization);
      return res.writeHead(hub).end('{}');
    }
    state.key = req.headers['x-consumer-api-key'];
    if (json.method === 'notifications/initialized') return res.writeHead(202).end();
    let result = {};
    if (json.method === 'tools/call') {
      const [{ tool_slug: slug, arguments: args }] = json.params.arguments.tools;
      state.calls.push({ slug, args });
      let data;
      let error;
      if (slug === 'GOOGLEDRIVE_FIND_FILE') data = find ? find(state) : { files: state.files };
      else if (upload) error = upload(state, args);
      else state.files.push(drive(args.name));
      result = { content: [{ type: 'text', text: JSON.stringify({ data: { results: [error ? { error } : { response: { successful: true, data: data ?? {} } }] } }) }] };
    }
    const reply = JSON.stringify({ jsonrpc: '2.0', id: json.id, result });
    res.writeHead(200, { 'content-type': sse ? 'text/event-stream' : 'application/json', 'mcp-session-id': 's1' });
    return res.end(sse ? `event: message\ndata: ${reply}\n\n` : reply);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true }); });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const file = (name, text, mode) => fs.writeFileSync(path.join(dir, name), text, { mode });
  file('list', `${names.join('\n')}\n${names[0]}.sha256\n`);
  file('body', body);
  file('config.yaml', config ?? JSON.stringify({ mcp_servers: { other: { command: 'x' },
    composio: { url: `${base}mcp`, headers: { 'x-consumer-api-key': '${COMPOSIO_KEY}' } } } }));
  file('.env', 'COMPOSIO_KEY="KEYSECRET"\n');
  file('hub.key', 'HUBSECRET\n');
  // CI's Python has no PyYAML. The test configs are JSON, which is also YAML, so json can stand in for it.
  file('yaml-shim', 'import json, sys, types\nsys.modules["yaml"] = types.SimpleNamespace(safe_load=json.load)\n');
  file('rclone', `#!/bin/sh\necho "rclone $*" >> ${dir}/argv\ncase $1 in lsf) cat ${dir}/list;; cat) cat ${dir}/body;; link) echo '${LINK}';; esac\n`, 0o755);
  file('ssh', `#!/bin/sh\necho "ssh $*" >> ${dir}/argv\necho banner\n{ cat ${dir}/yaml-shim; sed -e "s#^HOME = .*#HOME = '${dir}'#" -e "s#^COMPOSIO = .*#COMPOSIO = '${base}'#" -e 's/^LOOKS, WAIT = .*/LOOKS, WAIT = 2, 0/'; } | python3 -I -B -\n`, 0o755);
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

for (const sse of [false, true]) {
  test(`copies the newest backup, checks it and reports ok (${sse ? 'event stream' : 'json'})`, async (t) => {
    const { state, go } = await setup(t, { names: [OLD, FRESH], sse });
    const { code, out, argv } = await go();
    assert.equal(code, 0, out);
    assert.deepEqual(uploads(state).map((c) => c.args), [{ name: FRESH, source_url: LINK, parent_folder_id: FOLDER, mime_type: 'application/octet-stream' }]);
    assert.deepEqual(state.checkins, [{ agent: 'backup-paperclip-drive', kind: 'service', host: 'paperclip-cloud', status: 'ok', interval_min: 1440, note: 'Drive copy checked' }]);
    assert.deepEqual([state.auth[0], state.key], ['Bearer HUBSECRET', 'KEYSECRET']);
    assert.match(argv, /rclone link --expire 1h r2:paperclip-backups\/daily\//);
  });
}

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
  'no Composio setup': [{ config: '{"mcp_servers": {}}' }, 'Composio connection not found on Hermes Cloud', 0],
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

test('units: 03:45 Perth, catch-up, locked down, alert on failure', () => {
  const read = (end) => fs.readFileSync(new URL(`./paperclip-drive-copy.${end}`, import.meta.url), 'utf8');
  assert.match(read('timer'), /^OnCalendar=\*-\*-\* 03:45:00 Australia\/Perth\nPersistent=true$/m);
  for (const line of ['OnFailure=paperclip-alert@%n.service', 'Environment=RCLONE_CONFIG=/root/.config/rclone/rclone.conf', 'TimeoutStartSec=45min', 'NoNewPrivileges=true',
    'ProtectSystem=strict', 'StateDirectory=paperclip-drive-copy']) assert.ok(read('service').split('\n').includes(line), line);
});
