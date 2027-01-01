import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateManifest } from './drift-check.mjs';

function runAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CAPTURE_SH = path.join(HERE, 'capture-live-config.sh');
const DRIFT_MJS = path.join(HERE, 'drift-check.mjs');
const DEPLOY_SH = path.join(HERE, 'deploy-and-record.sh');

const SECRET_NAME_RE =
  /(TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|URL|DSN|WEBHOOK|CLIENT_ID)/i;
const SYNTHETIC_SECRET = [
  'SYNTHETIC',
  'DO',
  'NOT',
  'LEAK',
  ['9f8e', '7d6c', '5b4a'].join(''),
].join('_');
const SYNTHETIC_JWT = [
  Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub: 'synthetic' })).toString('base64url'),
  ['synthetic', 'Sig', 'Value', '12345'].join(''),
].join('.');
const FULL_SHA = '0123456789abcdef0123456789abcdef01234567';

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
}

function parseSystemdIni(text, fileName) {
  const sections = new Set();
  let current = null;
  for (const [idx, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[([A-Za-z]+)\]$/);
    if (secMatch) {
      current = secMatch[1];
      sections.add(current);
      continue;
    }
    assert.ok(current, `${fileName}:${idx + 1} directive outside INI section: ${line}`);
    assert.match(line, /^[A-Za-z][A-Za-z0-9]*=.*$/, `${fileName}:${idx + 1} invalid directive: ${line}`);
    assert.ok(!line.includes(' # NEEDS-LIVE-CONFIRMATION'), `${fileName}:${idx + 1} inline comment inside directive value`);
  }
  return sections;
}

test('F6: vm/systemd units have valid INI sections, no secrets, and safe dependency direction', () => {
  const dir = path.join(REPO_ROOT, 'vm', 'systemd');
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, [
    'paperclip-drift-check.service',
    'paperclip-drift-check.timer',
    'paperclip-guard-proxy.service',
    'paperclip-lease-sidecar.service',
    'paperclip-sweeper.service',
    'paperclip-sweeper.timer',
    'paperclip-watchdog.service',
    'paperclip-watchdog.timer',
    'paperclip.service',
  ]);

  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const sections = parseSystemdIni(text, file);
    assert.ok(sections.has('Unit'), `${file} missing [Unit]`);
    if (file.endsWith('.service')) {
      assert.ok(sections.has('Service'), `${file} missing [Service]`);
    } else {
      assert.ok(sections.has('Timer'), `${file} missing [Timer]`);
      assert.ok(sections.has('Install'), `${file} missing [Install]`);
    }
    assert.ok(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text), `${file} contains JWT-like token`);
    assert.ok(!/\b(?:ghp_|sk-|xoxb-)/i.test(text), `${file} contains secret prefix`);
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*Environment=([^=]+)=(.*)$/);
      if (m && SECRET_NAME_RE.test(m[1])) {
        assert.equal(m[2].trim(), '', `${file} populates secret env ${m[1]}`);
      }
    }
  }

  const paperclipUnit = fs.readFileSync(path.join(dir, 'paperclip.service'), 'utf8');
  assert.ok(!paperclipUnit.includes('paperclip-lease-sidecar'), 'paperclip.service must not depend on lease sidecar');
  assert.match(paperclipUnit, /ExecStartPre=/, 'paperclip.service should include ExecStartPre patch chain');
});

test('F6: vm/env templates contain zero secret values and document live WIP=4 overrides', () => {
  const dir = path.join(REPO_ROOT, 'vm', 'env');
  const NON_SECRET_FLAGS = new Set(['PAPERCLIP_WORKER_TOKEN_DISABLED', 'PAPERCLIP_KEY_WARNING']);
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, [
    'paperclip-guard-proxy.env.example',
    'paperclip-lease-sidecar.env.example',
    'paperclip-sweeper.env.example',
    'paperclip.env.example',
  ]);

  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [idx, raw] of text.split(/\r?\n/).entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      assert.ok(m, `${file}:${idx + 1} invalid env line: ${line}`);
      if (SECRET_NAME_RE.test(m[1]) && !NON_SECRET_FLAGS.has(m[1])) {
        assert.equal(m[2], '', `${file}:${idx + 1} secret var ${m[1]} must be empty`);
      }
    }
  }

  const sidecarEnv = fs.readFileSync(path.join(dir, 'paperclip-lease-sidecar.env.example'), 'utf8');
  assert.match(sidecarEnv, /^PAPERCLIP_PC_GLOBAL_WIP=4$/m);
  assert.match(sidecarEnv, /^PAPERCLIP_PROJECT_WIP=4$/m);
  assert.match(sidecarEnv, /code default.*2/i);
});

test('F6: vm/cloudflared template is non-secret and routes paperclip.joshsimpson.me to loopback', () => {
  const file = path.join(REPO_ROOT, 'vm', 'cloudflared', 'config.yml.example');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /hostname:\s*paperclip\.joshsimpson\.me/);
  assert.match(text, /service:\s*http:\/\/127\.0\.0\.1:\d+/);
  assert.match(text, /# NEEDS-LIVE-CONFIRMATION/);
  assert.ok(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(text));
  assert.ok(!/tunnel-token\s*:/i.test(text));
});

test('F7: capture-live-config.sh defaults to dry-run and redacts secrets while keeping numeric WIP vars', () => {
  const tmp = mkTmp('m3-capture-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const outDry = path.join(tmp, 'out-dry');
    const outApply = path.join(tmp, 'out-apply');

    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip-lease-sidecar.service'),
      '[Unit]\nDescription=Sidecar\n[Service]\nExecStart=/usr/bin/node /opt/paperclip/services/paperclip-lease-sidecar.mjs\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip-sweeper.timer'),
      '[Unit]\nDescription=Sweeper timer\n[Timer]\nOnUnitActiveSec=30min\n[Install]\nWantedBy=timers.target\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/cloudflared.service'),
      `[Unit]\nDescription=cloudflared\n[Service]\nEnvironment="TUNNEL_TOKEN=${SYNTHETIC_JWT}"\nExecStart=/usr/bin/cloudflared tunnel run --token ${SYNTHETIC_JWT}\n`,
    );
    writeFile(path.join(liveRoot, 'etc/systemd/system/sshd.service'), '[Unit]\nDescription=SSH\n');
    writeFile(
      path.join(liveRoot, 'etc/paperclip/paperclip-lease-sidecar.env'),
      [
        '# sensitive comment with ' + SYNTHETIC_SECRET,
        'PAPERCLIP_SIDECAR_PORT=3102',
        'PAPERCLIP_PC_GLOBAL_WIP=4',
        'PAPERCLIP_PROJECT_WIP=4',
        'PAPERCLIP_SIDECAR_STATE_FILE=/var/lib/paperclip-lease-sidecar/state.json',
        `PAPERCLIP_AUTOMATION_KEY=${SYNTHETIC_SECRET}`,
        `PAPERCLIP_WORKER_TOKEN="${SYNTHETIC_SECRET}"`,
        `CUSTOM_SECRET="${SYNTHETIC_SECRET}_line1\nline2_${SYNTHETIC_SECRET}"`,
        `MY_PASSWORD=${SYNTHETIC_SECRET}`,
        `DB_PASS=${SYNTHETIC_SECRET}`,
        `OAUTH_AUTH=${SYNTHETIC_SECRET}`,
        `API_CREDENTIAL=${SYNTHETIC_SECRET}`,
        `HEALTHCHECKS_URL=https://hc-ping.com/${SYNTHETIC_SECRET}`,
        `DATABASE_DSN=postgres://u:${SYNTHETIC_SECRET}@127.0.0.1/db`,
        `ALERT_WEBHOOK=https://example.invalid/${SYNTHETIC_SECRET}`,
        `GOOGLE_CLIENT_ID=${SYNTHETIC_SECRET}`,
        `UNLISTED_OPAQUE=${SYNTHETIC_SECRET}`,
      ].join('\n') + '\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/cloudflared/config.yml'),
      [
        `tunnel: ${SYNTHETIC_JWT}`,
        'credentials-file: /etc/cloudflared/11111111-2222-3333-4444-555555555555.json',
        `tunnel-token: ${SYNTHETIC_SECRET}`,
        'ingress:',
        '  - hostname: paperclip.joshsimpson.me',
        '    service: http://127.0.0.1:3101',
        '  - service: http_status:404',
      ].join('\n') + '\n',
    );
    writeFile(path.join(liveRoot, 'etc/cloudflared/11111111-2222-3333-4444-555555555555.json'), `{"TunnelSecret":"${SYNTHETIC_SECRET}"}\n`);

    // Default dry-run creates nothing and never prints secrets.
    const dry = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outDry], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(fs.existsSync(outDry), false);
    assert.ok(!dry.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!dry.stdout.includes(SYNTHETIC_JWT));

    // Safe flag wins when both --apply and --dry-run are supplied.
    const both = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outDry, '--apply', '--dry-run'], { encoding: 'utf8' });
    assert.equal(both.status, 0, both.stderr);
    assert.equal(fs.existsSync(outDry), false);

    // Apply captures units and redacts secrets.
    const run = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outApply, '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!run.stdout.includes(SYNTHETIC_JWT));
    assert.ok(!run.stderr.includes(SYNTHETIC_SECRET));

    assert.ok(fs.existsSync(path.join(outApply, 'systemd/paperclip-lease-sidecar.service')));
    assert.ok(fs.existsSync(path.join(outApply, 'systemd/paperclip-sweeper.timer')));
    assert.ok(!fs.existsSync(path.join(outApply, 'systemd/sshd.service')));
    assert.ok(!fs.existsSync(path.join(outApply, 'cloudflared/11111111-2222-3333-4444-555555555555.json')));

    const capturedEnv = fs.readFileSync(path.join(outApply, 'env/paperclip-lease-sidecar.env.example'), 'utf8');
    assert.match(capturedEnv, /^PAPERCLIP_SIDECAR_PORT=3102$/m);
    assert.match(capturedEnv, /^PAPERCLIP_PC_GLOBAL_WIP=4$/m);
    assert.match(capturedEnv, /^PAPERCLIP_PROJECT_WIP=4$/m);
    assert.ok(!capturedEnv.includes(SYNTHETIC_SECRET));
    assert.ok(!capturedEnv.includes('line2_'));
    assert.match(capturedEnv, /^PAPERCLIP_AUTOMATION_KEY=$/m);
    assert.match(capturedEnv, /^GOOGLE_CLIENT_ID=$/m);
    assert.match(capturedEnv, /^UNLISTED_OPAQUE=$/m);

    const capturedCf = fs.readFileSync(path.join(outApply, 'cloudflared/config.yml.example'), 'utf8');
    assert.match(capturedCf, /^credentials-file: \/etc\/cloudflared\/11111111-2222-3333-4444-555555555555\.json$/m);
    assert.ok(!capturedCf.includes(SYNTHETIC_JWT));
    assert.ok(!capturedCf.includes(SYNTHETIC_SECRET));

    const capturedCfUnit = fs.readFileSync(path.join(outApply, 'systemd/cloudflared.service'), 'utf8');
    assert.ok(!capturedCfUnit.includes(SYNTHETIC_JWT));
    assert.match(capturedCfUnit, /--token <REDACTED>/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7: drift-check.mjs generates deterministic manifests, classifies drift states, and posts Edge Hub check-in', async () => {
  const tmp = mkTmp('m3-drift-');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const repoDir = path.join(tmp, 'repo');
    const liveRoot = path.join(tmp, 'live');
    const manifestPath = path.join(tmp, 'manifest.json');

    writeFile(path.join(repoDir, 'vm/services/same.mjs'), 'export const same = 1;\n');
    writeFile(path.join(repoDir, 'vm/services/drifted.mjs'), 'export const v = 1;\n');
    writeFile(path.join(repoDir, 'vm/services/ignored.test.mjs'), '// test\n');
    writeFile(path.join(repoDir, 'vm/worker/worker.mjs'), 'export const w = 1;\n');
    writeFile(path.join(repoDir, 'vm/systemd/paperclip.service'), '[Unit]\nDescription=p\n');

    // Deterministic across runs & excludes *.test.mjs.
    const m1 = JSON.stringify(generateManifest(repoDir), null, 2);
    const m2 = execFileSync(process.execPath, [DRIFT_MJS, '--generate-manifest', '--root', repoDir], { encoding: 'utf8' }).trim();
    assert.equal(m1, m2);
    assert.ok(!m1.includes('ignored.test.mjs'));
    execFileSync(process.execPath, [DRIFT_MJS, '--generate-manifest', '--root', repoDir, '--out', manifestPath], { encoding: 'utf8' });

    // Clean live root -> ok, exit 0, Hub check-in ok.
    writeFile(path.join(liveRoot, 'opt/paperclip/services/same.mjs'), 'export const same = 1;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/drifted.mjs'), 'export const v = 1;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/worker/worker.mjs'), 'export const w = 1;\n');
    writeFile(path.join(liveRoot, 'etc/systemd/system/paperclip.service'), '[Unit]\nDescription=p\n');

    const cleanRun = await runAsync(
      process.execPath,
      [
        DRIFT_MJS,
        '--check',
        '--manifest', manifestPath,
        '--live-root', liveRoot,
        '--fail-on-drift',
        '--json',
        '--report-hub',
        '--hub-url', `http://127.0.0.1:${port}/api/checkin`,
      ],
      { env: { ...process.env, EDGE_HUB_CHECKIN_KEY: SYNTHETIC_SECRET } },
    );
    assert.equal(cleanRun.status, 0, cleanRun.stderr);
    const cleanJson = JSON.parse(cleanRun.stdout);
    assert.equal(cleanJson.ok, true);
    assert.deepEqual(cleanJson.counts, { identical: 4, drifted: 0, live_only: 0, missing_live: 0 });
    assert.equal(cleanJson.hubReport.sent, true);
    assert.ok(!cleanRun.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!cleanRun.stderr.includes(SYNTHETIC_SECRET));

    // Mutate live root: drift one file, remove one file, add live-only service and unit.
    writeFile(path.join(liveRoot, 'opt/paperclip/services/drifted.mjs'), 'export const v = 2;\n');
    fs.rmSync(path.join(liveRoot, 'opt/paperclip/worker/worker.mjs'));
    writeFile(path.join(liveRoot, 'opt/paperclip/services/extra.mjs'), 'export const x = 1;\n');
    writeFile(path.join(liveRoot, 'etc/systemd/system/paperclip-extra.service'), '[Unit]\nDescription=extra\n');
    writeFile(path.join(liveRoot, 'etc/systemd/system/sshd.service'), '[Unit]\nDescription=os-unit\n');

    const driftRun = await runAsync(
      process.execPath,
      [
        DRIFT_MJS,
        '--check',
        '--manifest', manifestPath,
        '--live-root', liveRoot,
        '--fail-on-drift',
        '--json',
        '--report-hub',
        '--hub-url', `http://127.0.0.1:${port}/api/checkin`,
      ],
      { env: { ...process.env, EDGE_HUB_CHECKIN_KEY: SYNTHETIC_SECRET } },
    );
    assert.equal(driftRun.status, 1);
    const driftJson = JSON.parse(driftRun.stdout);
    assert.equal(driftJson.ok, false);
    assert.deepEqual(driftJson.counts, { identical: 2, drifted: 1, live_only: 2, missing_live: 1 });
    assert.ok(!driftRun.stdout.includes(SYNTHETIC_SECRET));

    // Verify Edge Hub POST payload shape and secret hygiene.
    assert.equal(received.length, 2);
    for (const [idx, req] of received.entries()) {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/checkin');
      assert.equal(req.auth, `Bearer ${SYNTHETIC_SECRET}`);
      assert.equal(req.body.agent, 'paperclip-vm-drift');
      assert.equal(req.body.kind, 'service');
      assert.equal(req.body.status, idx === 0 ? 'ok' : 'warn');
      assert.equal(req.body.lane, 'system');
      assert.equal(typeof req.body.interval_min, 'number');
      assert.ok(req.body.interval_min >= 1 && req.body.interval_min <= 1440);
      assert.equal(typeof req.body.host, 'string');
      assert.ok(req.body.note.length <= 200);
      assert.ok(!JSON.stringify(req.body).includes(SYNTHETIC_SECRET));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8: deploy-and-record.sh dry-run, guard gate, backup+verify+gh record, rollback, and undo', () => {
  const tmp = mkTmp('m3-deploy-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const ghLog = path.join(tmp, 'gh-calls.jsonl');
    const fakeGh = path.join(tmp, 'fake-gh.sh');

    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/added.mjs'), 'export const added = true;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-guard-proxy.mjs'), 'export const guard = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-phi.mjs'), 'export const phi = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-upload-scan.mjs'), 'export const scan = 2;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'export const version = 1;\n');

    writeFile(
      fakeGh,
      `#!/usr/bin/env bash
set -euo pipefail
GH_STDIN=""
if [[ "$*" == *"--input -"* ]]; then
  GH_STDIN="$(cat)"
fi
GH_STDIN="$GH_STDIN" node -e 'const fs=require("fs"); fs.appendFileSync(process.argv[1], JSON.stringify({args:process.argv.slice(2), stdin:process.env.GH_STDIN||""})+"\\n");' "${ghLog}" "$@"
if [[ "$*" == *"/statuses"* ]]; then
  echo '{}'
else
  echo '424242'
fi
`,
      0o755,
    );

    // 1. Dry-run makes zero changes and never calls gh.
    const dry = spawnSync('bash', [
      DEPLOY_SH,
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/added.mjs',
      '--commit', FULL_SHA,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
    assert.equal(fs.existsSync(ghLog), false);

    // 2. Guard/safety files are refused without --confirm-guard-approval.
    for (const guardFile of ['paperclip-guard-proxy.mjs', 'paperclip-phi.mjs', 'paperclip-upload-scan.mjs']) {
      const refused = spawnSync('bash', [
        DEPLOY_SH,
        '--apply',
        '--src-root', srcRoot,
        '--live-root', liveRoot,
        '--files', `vm/services/${guardFile}`,
      ], { encoding: 'utf8' });
      assert.notEqual(refused.status, 0, `${guardFile} must be refused`);
      assert.match(refused.stderr, /--confirm-guard-approval/);
      assert.equal(fs.existsSync(path.join(liveRoot, `opt/paperclip/services/${guardFile}`)), false);
    }

    // 3. Failing --verify-cmd triggers automatic rollback and does NOT call gh.
    const failVerify = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/added.mjs',
      '--commit', FULL_SHA,
      '--verify-cmd', 'exit 1',
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.notEqual(failVerify.status, 0);
    assert.match(failVerify.stderr, /ROLLED BACK/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
    assert.equal(fs.existsSync(ghLog), false);

    // 4. Passing --apply + --verify-cmd + --signin-check-cmd + --record-github backs up, installs, prints undo, and records deployment verbatim.
    const okDeploy = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/added.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--verify-cmd', 'test -f "$DEPLOY_LIVE_ROOT/opt/paperclip/services/added.mjs"',
      '--signin-check-cmd', 'test -f "$DEPLOY_LIVE_ROOT/opt/paperclip/services/paperclip-guard-proxy.mjs"',
      '--gh-bin', fakeGh,
      '--confirm-guard-approval',
      '--activate-cmd', 'true',
      '--record-github',
      '--description', 'installed on vm: m3 test',
    ], { encoding: 'utf8' });
    assert.equal(okDeploy.status, 0, okDeploy.stderr);
    assert.match(okDeploy.stdout, /SIGN-IN CHECK OK/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 2;\n');
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs'), 'utf8'), 'export const added = true;\n');
    assert.match(okDeploy.stdout, /Undo in one step: .*--undo /);

    const backupMatch = okDeploy.stdout.match(/^BACKUP (.+)$/m);
    assert.ok(backupMatch, 'expected BACKUP path output');
    const bkDir = backupMatch[1].trim();

    const calls = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args[0], 'api');
    assert.equal(calls[0].args[1], 'repos/BigSimmo/agent-estate/deployments');
    const createBody = JSON.parse(calls[0].stdin);
    assert.deepEqual(createBody, {
      ref: FULL_SHA,
      environment: 'production',
      auto_merge: false,
      required_contexts: [],
      description: 'installed on vm: m3 test',
    });
    assert.deepEqual(calls[1].args, [
      'api',
      'repos/BigSimmo/agent-estate/deployments/424242/statuses',
      '-f', 'state=success',
      '-f', 'environment=production',
    ]);

    // 5a. Explicit --dry-run with --undo previews actions and leaves all files untouched.
    const undoDry = spawnSync('bash', [
      DEPLOY_SH,
      '--live-root', liveRoot,
      '--dry-run',
      '--undo', bkDir,
    ], { encoding: 'utf8' });
    assert.equal(undoDry.status, 0, undoDry.stderr);
    assert.match(undoDry.stdout, /WOULD RESTORE opt\/paperclip\/services\/app\.mjs/);
    assert.match(undoDry.stdout, /WOULD REMOVE opt\/paperclip\/services\/added\.mjs/);
    assert.match(undoDry.stdout, /WOULD REMOVE opt\/paperclip\/services\/paperclip-guard-proxy\.mjs/);
    assert.match(undoDry.stdout, /DRY RUN: nothing was changed/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 2;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), true);
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs')), true);

    // 5b. One-step undo restores previous file and removes newly added files.
    const undo = spawnSync('bash', [DEPLOY_SH, '--live-root', liveRoot, '--undo', bkDir], { encoding: 'utf8' });
    assert.equal(undo.status, 0, undo.stderr);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7 regression: capture-live-config.sh redacts every assignment in multi-assignment and continued systemd Environment= directives', () => {
  const tmp = mkTmp('m3-capture-env-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const outApply = path.join(tmp, 'out');
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip.service'),
      [
        '[Unit]',
        'Description=Paperclip',
        '[Service]',
        `Environment=PORT=3100 "API_KEY=${SYNTHETIC_SECRET}"`,
        `Environment="A=1" "TOKEN=${SYNTHETIC_SECRET}"`,
        `Environment=HOST=127.0.0.1 PASS=${SYNTHETIC_SECRET} 'AUTH=${SYNTHETIC_SECRET}'`,
        `Environment=LOG=info SECRET_VAL="space ${SYNTHETIC_SECRET}"`,
        `Environment="CUSTOM_HEADER=${SYNTHETIC_JWT}"`,
        `Environment="TUNNEL_TOKEN=${SYNTHETIC_JWT}"`,
        'Environment=KEEP=ok \\',
        `  "CLIENT_SECRET=${SYNTHETIC_SECRET}"`,
        'Environment="API_KEY=part1 \\',
        `  ${SYNTHETIC_SECRET}" "KEEP_Q=ok"`,
        'Environment=TOKEN="part1 \\',
        `  ${SYNTHETIC_SECRET}"`,
        'Environment="AUTH_KEY=part1 \\',
        '# inline continuation comment',
        `  ${SYNTHETIC_SECRET}"`,
        'Environment=SECRET_VAL=part1\\',
        `${SYNTHETIC_SECRET} KEEP_U=ok`,
        'ExecStart=/usr/bin/node /opt/paperclip/server.mjs',
      ].join('\n') + '\n',
    );

    const run = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outApply, '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(SYNTHETIC_SECRET));
    assert.ok(!run.stdout.includes(SYNTHETIC_JWT));

    const unit = fs.readFileSync(path.join(outApply, 'systemd/paperclip.service'), 'utf8');
    assert.ok(!unit.includes(SYNTHETIC_SECRET), 'secret leaked in captured systemd unit');
    assert.ok(!unit.includes(SYNTHETIC_JWT), 'JWT leaked in captured systemd unit');
    assert.ok(!unit.includes('part1'), 'secret continuation prefix leaked in captured systemd unit');
    assert.match(unit, /^Environment=PORT=3100 "API_KEY="$/m);
    assert.match(unit, /^Environment="A=1" "TOKEN="$/m);
    assert.match(unit, /^Environment=HOST=127\.0\.0\.1 PASS= 'AUTH='$/m);
    assert.match(unit, /^Environment=LOG=info SECRET_VAL=$/m);
    assert.match(unit, /^Environment="CUSTOM_HEADER=<REDACTED>"$/m);
    assert.match(unit, /^Environment="TUNNEL_TOKEN="$/m);
    assert.match(unit, /^Environment=KEEP=ok "CLIENT_SECRET="$/m);
    assert.match(unit, /^Environment="API_KEY=" "KEEP_Q=ok"$/m);
    assert.match(unit, /^Environment=TOKEN=$/m);
    assert.match(unit, /^Environment="AUTH_KEY="$/m);
    assert.match(unit, /^Environment=SECRET_VAL= KEEP_U=ok$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 regression: deploy-and-record.sh propagates manifest parser failures before installing any files', () => {
  const tmp = mkTmp('m3-manifest-fail-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const badJson = path.join(tmp, 'bad.json');
    const partialManifest = path.join(tmp, 'partial.json');

    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/added.mjs'), 'export const added = true;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'export const version = 1;\n');

    writeFile(badJson, '{not valid json\n');
    const resBad = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--manifest', badJson,
    ], { encoding: 'utf8' });
    assert.notEqual(resBad.status, 0);
    assert.match(resBad.stderr, /invalid manifest/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);

    writeFile(
      partialManifest,
      JSON.stringify({
        entries: [
          { repoPath: 'vm/services/app.mjs', livePath: 'opt/paperclip/services/app.mjs' },
          { repoPath: 'vm/services/added.mjs' },
        ],
      }),
    );
    const resPartial = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--manifest', partialManifest,
    ], { encoding: 'utf8' });
    assert.notEqual(resPartial.status, 0);
    assert.match(resPartial.stderr, /invalid manifest/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.existsSync(path.join(liveRoot, 'opt/paperclip/services/added.mjs')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 regression: deploy-and-record.sh requires activation and sign-in check for guard-proxy deploys and reactivates on rollback', () => {
  const tmp = mkTmp('m3-guard-signin-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const ghLog = path.join(tmp, 'gh-calls.jsonl');
    const phaseLog = path.join(tmp, 'phases.log');
    const runningFile = path.join(tmp, 'running.mjs');
    const fakeGh = path.join(tmp, 'fake-gh.sh');
    const activateCmd = `echo "$DEPLOY_PHASE" >> "${phaseLog}" && cp "$DEPLOY_LIVE_ROOT/opt/paperclip/services/paperclip-guard-proxy.mjs" "${runningFile}"`;

    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(path.join(srcRoot, 'vm/services/paperclip-guard-proxy.mjs'), 'export const guard = 2;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'export const version = 1;\n');
    writeFile(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'export const guard = 1;\n');
    writeFile(runningFile, 'export const guard = 1;\n');
    writeFile(
      fakeGh,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"--input -"* ]]; then
  cat >/dev/null
fi
echo "$@" >> "${ghLog}"
echo '424242'
`,
      0o755,
    );

    // 0. Missing --activate-cmd is refused in both dry-run and apply without touching files.
    for (const modeArgs of [['--dry-run'], ['--apply']]) {
      const noActivate = spawnSync('bash', [
        DEPLOY_SH,
        ...modeArgs,
        '--src-root', srcRoot,
        '--live-root', liveRoot,
        '--files', 'vm/services/paperclip-guard-proxy.mjs',
        '--confirm-guard-approval',
      ], { encoding: 'utf8' });
      assert.notEqual(noActivate.status, 0);
      assert.match(noActivate.stderr, /--activate-cmd/);
      assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'utf8'), 'export const guard = 1;\n');
    }

    // 1. Failing --signin-check-cmd rolls back, reactivates v1 with DEPLOY_PHASE=rollback, and does NOT record a GitHub deployment.
    const failCheck = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--confirm-guard-approval',
      '--activate-cmd', activateCmd,
      '--signin-check-cmd', `grep -q "guard = 2" "${runningFile}" && exit 1`,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.notEqual(failCheck.status, 0);
    assert.match(failCheck.stderr, /sign-in check failed/);
    assert.match(failCheck.stderr, /ROLLED BACK: previous files restored and reactivated/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'utf8'), 'export const guard = 1;\n');
    assert.equal(fs.readFileSync(runningFile, 'utf8'), 'export const guard = 1;\n');
    assert.deepEqual(fs.readFileSync(phaseLog, 'utf8').trim().split('\n'), ['activate', 'rollback']);
    assert.equal(fs.existsSync(ghLog), false);

    // 2. Failing reactivation on rollback reports ROLLBACK INCOMPLETE.
    const failRollbackActivate = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/paperclip-guard-proxy.mjs',
      '--confirm-guard-approval',
      '--activate-cmd', 'test "$DEPLOY_PHASE" = "activate"',
      '--signin-check-cmd', 'exit 1',
    ], { encoding: 'utf8' });
    assert.notEqual(failRollbackActivate.status, 0);
    assert.match(failRollbackActivate.stderr, /ROLLBACK INCOMPLETE/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs'), 'utf8'), 'export const guard = 1;\n');

    // 3. Missing vm/scripts/check-signin-passes.mjs (with no override) rolls back and does NOT record a GitHub deployment.
    const missingCheck = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--confirm-guard-approval',
      '--activate-cmd', activateCmd,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.notEqual(missingCheck.status, 0);
    assert.match(missingCheck.stderr, /missing required sign-in check script/);
    assert.match(missingCheck.stderr, /ROLLED BACK: previous files restored and reactivated/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 1;\n');
    assert.equal(fs.readFileSync(runningFile, 'utf8'), 'export const guard = 1;\n');
    assert.equal(fs.existsSync(ghLog), false);

    // 4. Passing activation + sign-in check verifies the newly activated version 2 and records GitHub deployment.
    const passCheck = spawnSync('bash', [
      DEPLOY_SH,
      '--apply',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/services/app.mjs,vm/services/paperclip-guard-proxy.mjs',
      '--commit', FULL_SHA,
      '--confirm-guard-approval',
      '--activate-cmd', activateCmd,
      '--signin-check-cmd', `grep -q "guard = 2" "${runningFile}"`,
      '--gh-bin', fakeGh,
      '--record-github',
    ], { encoding: 'utf8' });
    assert.equal(passCheck.status, 0, passCheck.stderr);
    assert.match(passCheck.stdout, /ACTIVATE OK/);
    assert.match(passCheck.stdout, /SIGN-IN CHECK OK/);
    assert.match(passCheck.stdout, /--activate-cmd/);
    assert.equal(fs.readFileSync(path.join(liveRoot, 'opt/paperclip/services/app.mjs'), 'utf8'), 'export const version = 2;\n');
    assert.equal(fs.readFileSync(runningFile, 'utf8'), 'export const guard = 2;\n');
    assert.equal(fs.existsSync(ghLog), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 regression: deploy-and-record.sh maps existing systemd unit and drop-in sources to etc/systemd/system and rejects invalid unit paths', () => {
  const tmp = mkTmp('m3-unit-map-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const unitFiles = [
      'vm/services/paperclip-cloud-schedule-list.service',
      'vm/services/paperclip-cloud-schedule-list.timer',
      'vm/services/paperclip-hub-estop-relay.service.d/agent-socket.conf',
      'vm/worker/systemd/paperclip-cloud-worker.service',
    ];
    for (const rel of unitFiles) {
      writeFile(path.join(srcRoot, rel), '[Unit]\nDescription=unit\n');
    }
    writeFile(path.join(srcRoot, 'vm/worker/systemd/cloud-worker.env.example'), 'FOO=bar\n');

    const dry = spawnSync('bash', [
      DEPLOY_SH,
      '--dry-run',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', unitFiles.join(','),
      // One of them is an emergency-stop drop-in.
      '--confirm-guard-approval',
      '--activate-cmd', 'true',
    ], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /vm\/services\/paperclip-cloud-schedule-list\.service -> etc\/systemd\/system\/paperclip-cloud-schedule-list\.service/);
    assert.match(dry.stdout, /vm\/services\/paperclip-cloud-schedule-list\.timer -> etc\/systemd\/system\/paperclip-cloud-schedule-list\.timer/);
    assert.match(dry.stdout, /vm\/services\/paperclip-hub-estop-relay\.service\.d\/agent-socket\.conf -> etc\/systemd\/system\/paperclip-hub-estop-relay\.service\.d\/agent-socket\.conf/);
    assert.match(dry.stdout, /vm\/worker\/systemd\/paperclip-cloud-worker\.service -> etc\/systemd\/system\/paperclip-cloud-worker\.service/);

    const badEnv = spawnSync('bash', [
      DEPLOY_SH,
      '--dry-run',
      '--src-root', srcRoot,
      '--live-root', liveRoot,
      '--files', 'vm/worker/systemd/cloud-worker.env.example',
    ], { encoding: 'utf8' });
    assert.notEqual(badEnv.status, 0);
    assert.match(badEnv.stderr, /unsupported file under vm\/worker\/systemd\//);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7 fault A: capture-live-config.sh leaves no secret behind in unit files', () => {
  const tmp = mkTmp('m3-capture-units-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const outApply = path.join(tmp, 'out');
    const S = SYNTHETIC_SECRET;
    const pat = ['gh', 'p_', 'a1B2c3D4'.repeat(4)].join('');
    const pingId = [['0a1b', '2c3d'].join(''), '1111', '2222', '3333', '444455556666'].join('-');
    const short = ['hun', 'ter', '2'].join('');
    const shortWord = ['swor', 'dfish'].join('');
    const digits = String(9e4 + 210);
    const wrapped = `${Buffer.from(shortWord).toString('base64')}==`;
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip.service'),
      [
        `# Environment=API_KEY=${S}`,
        `; ExecStart=/usr/bin/old --token ${short}`,
        '[Unit]',
        'Description=Paperclip Server (127.0.0.1:3100)',
        `Documentation=https://u:${short}@example.invalid/`,
        'After=network-online.target postgresql@16-main.service',
        '[Service]',
        'User=paperclip',
        'WorkingDirectory=/opt/paperclip/services',
        'EnvironmentFile=-/etc/paperclip/paperclip.env',
        `Environment=DB=postgres://u:${short}@127.0.0.1/db`,
        `Environment=GH_PAT=${pat}`,
        `Environment="NOTE=${short} ${S}" PAPERCLIP_PORT=3101 PLAIN=${shortWord}`,
        `Environment=DB_PWD=${digits}`,
        `Environment=TOKEN=part ${wrapped}`,
        `ExecStartPost=/usr/bin/tool -token /opt/${shortWord} ${wrapped}`,
        `SetCredential=db:${short}`,
        `SetCredentialEncrypted=db: \\`,
        `  ${S}`,
        `ExecStartPre=/usr/bin/env API_KEY=${short} MODE=${shortWord} /usr/bin/node /opt/paperclip/pre.mjs`,
        `ExecStartPre=/usr/bin/curl -H "Authorization: Bearer ${short}" https://hc-ping.com/${pingId}`,
        `ExecStartPre=/usr/bin/curl -H Authorization: Bearer ${shortWord} http://u:${short}@127.0.0.1:3100/`,
        `ExecStartPre=/usr/bin/mysql -p${shortWord} -u root`,
        'ExecStart=/usr/bin/flock -n -E 0 /var/lib/paperclip-control/x.lock /usr/bin/node /opt/paperclip/server.mjs --apply --port 3100 \\',
        `  --api-key ${short} --password=${short} \\`,
        '  # comment inside a continued line',
        `  --token \\`,
        `  ${short} --passphrase /${shortWord}`,
        `ExecStopPost=/bin/bash -c 'curl -fsS https://hc-ping.com/${pingId}'`,
        `stray ${short}`,
        'Restart=always',
      ].join('\n') + '\n',
    );
    writeFile(
      path.join(liveRoot, 'etc/systemd/system/paperclip.service.d/override.conf'),
      `[Service]\n#Environment=TOKEN=${short}\nExecStart=\nExecStart=/usr/bin/node /opt/paperclip/server.mjs --secret ${short}\n`,
    );

    const run = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outApply, '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const unit = fs.readFileSync(path.join(outApply, 'systemd/paperclip.service'), 'utf8');
    const dropin = fs.readFileSync(path.join(outApply, 'systemd/paperclip.service.d/override.conf'), 'utf8');
    for (const [label, value] of Object.entries({ S, pat, pingId, short, shortWord, wrapped: wrapped.slice(0, 8), digits })) {
      assert.ok(!`${unit}${dropin}${run.stdout}${run.stderr}`.includes(value), `${label} leaked:\n${unit}${dropin}`);
    }
    // What is needed to compare with the templates survives.
    assert.match(unit, /^After=network-online\.target postgresql@16-main\.service$/m);
    assert.match(unit, /^User=paperclip$/m);
    assert.match(unit, /^WorkingDirectory=\/opt\/paperclip\/services$/m);
    assert.match(unit, /^EnvironmentFile=-\/etc\/paperclip\/paperclip\.env$/m);
    assert.match(unit, /PAPERCLIP_PORT=3101/);
    assert.match(unit, /^Restart=always$/m);
    assert.match(unit, /^ExecStart=\/usr\/bin\/flock -n -E 0 \/var\/lib\/paperclip-control\/x\.lock \/usr\/bin\/node \/opt\/paperclip\/server\.mjs --apply --port 3100 --api-key <REDACTED> --password=<REDACTED> --token <REDACTED> --passphrase <REDACTED>$/m);
    assert.match(dropin, /^ExecStart=\nExecStart=\/usr\/bin\/node \/opt\/paperclip\/server\.mjs --secret <REDACTED>$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7 fault A: capture-live-config.sh keeps only known-safe cloudflared keys', () => {
  const tmp = mkTmp('m3-capture-cf-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const outApply = path.join(tmp, 'out');
    const S = ['hun', 'ter', '2'].join('');
    writeFile(
      path.join(liveRoot, 'etc/cloudflared/config.yml'),
      [
        'tunnel: paperclip-vm',
        'credentials-file: /etc/cloudflared/paperclip-vm.json',
        'token: |',
        `  ${S}`,
        `  key: ${S}`,
        `"token": ${S}`,
        `extra: {token: ${S}}`,
        `key: ${S}`,
        `tunnelsecret: ${S}`,
        `access-token: ${S}`,
        `proxy: http://u:${S}@127.0.0.1:3101`,
        `loglevel: ${S}`,
        'protocol: quic',
        'ingress:',
        '  - hostname: paperclip.joshsimpson.me',
        '    service: http://127.0.0.1:3101 # guard',
        `  - hostname: other.example.invalid`,
        `    service: http://u:${S}@127.0.0.1:3101`,
        '    originRequest:',
        '      connectTimeout: 30s',
        `      ? ${S}`,
        '  - service: http_status:404',
      ].join('\n') + '\n',
    );
    const run = spawnSync('bash', [CAPTURE_SH, '--root', liveRoot, '--out', outApply, '--apply'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const cf = fs.readFileSync(path.join(outApply, 'cloudflared/config.yml.example'), 'utf8');
    assert.ok(!`${cf}${run.stdout}${run.stderr}`.includes(S), `secret leaked:\n${cf}`);
    assert.match(cf, /^tunnel: paperclip-vm$/m);
    assert.match(cf, /^credentials-file: \/etc\/cloudflared\/paperclip-vm\.json$/m);
    assert.match(cf, /^protocol: quic$/m);
    assert.match(cf, /^ingress:\n {2}- hostname: paperclip\.joshsimpson\.me\n {4}service: http:\/\/127\.0\.0\.1:3101$/m);
    assert.match(cf, /^ {6}connectTimeout: 30s$/m);
    assert.match(cf, /^ {2}- service: http_status:404$/m);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** Copy the repository onto an empty live root the way the installers lay it out. */
function installRepo(liveRoot) {
  const put = (src, dst) => {
    const target = path.join(liveRoot, dst);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, src), target);
  };
  const units = 'etc/systemd/system';
  for (const [dir, live] of [['vm/services', 'opt/paperclip/services'], ['vm/worker', 'opt/paperclip/worker'], ['vm/worker/systemd', null], ['vm/scripts', null], ['vm/systemd', null]]) {
    for (const name of fs.readdirSync(path.join(REPO_ROOT, dir))) {
      if (/\.(service|timer|socket)$/.test(name)) put(`${dir}/${name}`, `${units}/${name}`);
      else if (/\.(service|timer|socket)\.d$/.test(name)) {
        for (const conf of fs.readdirSync(path.join(REPO_ROOT, dir, name))) put(`${dir}/${name}/${conf}`, `${units}/${name}/${conf}`);
      } else if (live && name.endsWith('.mjs') && !name.endsWith('.test.mjs')) put(`${dir}/${name}`, `${live}/${name}`);
    }
  }
  // vm/worker/install-worker.sh also places these.
  put('vm/services/paperclip-lease-client.mjs', 'opt/paperclip/worker/paperclip-lease-client.mjs');
  for (const name of ['patient-filter.mjs', 'sensitive-patterns.json']) put(`pc/worker/vendor/${name}`, `opt/paperclip/services/vendor/${name}`);
}

test('F7 fault B: drift-check.mjs passes a byte-exact install and catches added drop-ins and an altered patient filter', () => {
  const tmp = mkTmp('m3-drift-exact-');
  try {
    const liveRoot = path.join(tmp, 'live');
    const manifestPath = path.join(tmp, 'manifest.json');
    installRepo(liveRoot);
    execFileSync(process.execPath, [DRIFT_MJS, '--generate-manifest', '--root', REPO_ROOT, '--out', manifestPath]);
    const check = () => {
      const run = spawnSync(process.execPath, [DRIFT_MJS, '--check', '--manifest', manifestPath, '--live-root', liveRoot, '--fail-on-drift', '--json'], { encoding: 'utf8' });
      const res = JSON.parse(run.stdout);
      return { status: run.status, found: res.items.filter((i) => i.status !== 'identical').map((i) => `${i.status} ${i.livePath}`) };
    };
    assert.deepEqual(check(), { status: 0, found: [] });

    const units = path.join(liveRoot, 'etc/systemd/system');
    writeFile(path.join(units, 'paperclip-guard-proxy.service.d/zz.conf'), '[Service]\nExecStart=\nExecStart=/bin/true\n');
    writeFile(path.join(units, 'service.d/all.conf'), '[Service]\nExecStart=\n');
    writeFile(path.join(tmp, 'elsewhere.conf'), '[Service]\nExecStart=\n');
    fs.mkdirSync(path.join(units, 'paperclip.service.d'));
    fs.symlinkSync(path.join(tmp, 'elsewhere.conf'), path.join(units, 'paperclip.service.d/link.conf'));
    writeFile(path.join(units, 'sshd.service.d/os.conf'), '[Service]\n');
    fs.appendFileSync(path.join(units, 'paperclip-hub-estop-relay.service.d/agent-socket.conf'), 'User=root\n');
    fs.appendFileSync(path.join(liveRoot, 'opt/paperclip/services/vendor/patient-filter.mjs'), '// altered\n');
    assert.deepEqual(check(), {
      status: 1,
      found: [
        'live_only etc/systemd/system/paperclip-guard-proxy.service.d/zz.conf',
        'drifted etc/systemd/system/paperclip-hub-estop-relay.service.d/agent-socket.conf',
        'live_only etc/systemd/system/paperclip.service.d/link.conf',
        'live_only etc/systemd/system/service.d/all.conf',
        'drifted opt/paperclip/services/vendor/patient-filter.mjs',
      ],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F7 fault B: drift-check.mjs refuses an empty manifest', () => {
  const tmp = mkTmp('m3-drift-empty-');
  try {
    const manifestPath = path.join(tmp, 'manifest.json');
    writeFile(manifestPath, JSON.stringify({ schema: 'agent-estate-drift-manifest/v1', entries: [] }));
    const check = spawnSync(process.execPath, [DRIFT_MJS, '--check', '--manifest', manifestPath, '--live-root', path.join(tmp, 'missing'), '--fail-on-drift'], { encoding: 'utf8' });
    assert.equal(check.status, 2, check.stdout);
    assert.match(check.stderr, /empty/);
    const generate = spawnSync(process.execPath, [DRIFT_MJS, '--generate-manifest', '--root', path.join(tmp, 'missing')], { encoding: 'utf8' });
    assert.equal(generate.status, 2, generate.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 fault C: deploy-and-record.sh keeps owner, group and mode through install, rollback and undo', {
  skip: process.getuid?.() === 0 ? false : 'needs root to set another owner',
}, () => {
  const tmp = mkTmp('m3-owner-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const live = path.join(liveRoot, 'opt/paperclip/services/app.mjs');
    const facts = () => {
      const st = fs.statSync(live);
      return [st.uid, st.gid, (st.mode & 0o7777).toString(8), fs.readFileSync(live, 'utf8')];
    };
    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export const version = 2;\n');
    writeFile(live, 'export const version = 1;\n');
    fs.chownSync(live, 1234, 2345);
    fs.chmodSync(live, 0o640);
    const deploy = (...extra) => spawnSync('bash', [DEPLOY_SH, '--apply', '--src-root', srcRoot, '--live-root', liveRoot, '--files', 'vm/services/app.mjs', ...extra], { encoding: 'utf8' });

    assert.notEqual(deploy('--verify-cmd', 'exit 1').status, 0);
    assert.deepEqual(facts(), [1234, 2345, '640', 'export const version = 1;\n'], 'after rollback');

    const ok = deploy();
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(facts(), [1234, 2345, '640', 'export const version = 2;\n'], 'after install');

    const undo = spawnSync('bash', [DEPLOY_SH, '--live-root', liveRoot, '--undo', ok.stdout.match(/^BACKUP (.+)$/m)[1]], { encoding: 'utf8' });
    assert.equal(undo.status, 0, undo.stderr);
    assert.deepEqual(facts(), [1234, 2345, '640', 'export const version = 1;\n'], 'after undo');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 fault D: a sign-in check that exits 2 (emergency stop on) keeps the install, records nothing and exits 3', () => {
  const tmp = mkTmp('m3-signin-estop-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const phaseLog = path.join(tmp, 'phases.log');
    const ghLog = path.join(tmp, 'gh.log');
    const fakeGh = path.join(tmp, 'gh.sh');
    const live = path.join(liveRoot, 'opt/paperclip/services/paperclip-guard-proxy.mjs');
    writeFile(fakeGh, `#!/usr/bin/env bash\necho "$@" >> "${ghLog}"\necho 1\n`, 0o755);
    writeFile(path.join(srcRoot, 'vm/services/paperclip-guard-proxy.mjs'), 'export const guard = 2;\n');
    writeFile(path.join(srcRoot, 'vm/scripts/check-signin-passes.mjs'), 'process.exitCode = 2;\n');
    for (const override of [[], ['--signin-check-cmd', 'exit 2']]) {
      writeFile(live, 'export const guard = 1;\n');
      fs.rmSync(phaseLog, { force: true });
      const run = spawnSync('bash', [
        DEPLOY_SH, '--apply', '--src-root', srcRoot, '--live-root', liveRoot,
        '--files', 'vm/services/paperclip-guard-proxy.mjs', '--confirm-guard-approval',
        '--activate-cmd', `echo "$DEPLOY_PHASE" >> "${phaseLog}"`,
        '--commit', FULL_SHA, '--record-github', '--gh-bin', fakeGh, ...override,
      ], { encoding: 'utf8' });
      assert.equal(run.status, 3, run.stderr);
      assert.match(run.stderr, /INSTALLED, NOT CHECKED/);
      assert.match(run.stderr, /[Dd]o not undo/);
      assert.doesNotMatch(run.stdout, /SIGN-IN CHECK OK|DEPLOYED|RECORDED/);
      assert.doesNotMatch(run.stderr, /ROLLED BACK/);
      assert.equal(fs.readFileSync(live, 'utf8'), 'export const guard = 2;\n');
      assert.equal(fs.readFileSync(phaseLog, 'utf8'), 'activate\n');
      assert.equal(fs.existsSync(ghLog), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** Every repo file the guard proxy loads, followed through its imports. */
function guardImports() {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const file = path.join(REPO_ROOT, 'vm/services', name);
    if (!fs.existsSync(file)) return; // vendor/ is staged at install time
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/(?:from|import\(|new URL\()\s*['"]\.\/([^'"]+)['"]/g)) visit(m[1]);
  };
  visit('paperclip-guard-proxy.mjs');
  return [...seen].map((name) => `vm/services/${name}`);
}

test('F8 fault E: every guard import and every guard, emergency-stop or patient-filter file needs guard approval', () => {
  const tmp = mkTmp('m3-gate-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const imports = guardImports();
    for (const name of ['filter-switches.mjs', 'paperclip-owner-approval-v2.mjs', 'paperclip-pdf-parser.mjs', 'vendor/patient-filter.mjs']) {
      assert.ok(imports.includes(`vm/services/${name}`), `${name} not found by the import walk`);
    }
    const gated = [
      ...imports,
      'vm/services/vendor/sensitive-patterns.json',
      'vm/services/paperclip-filter-health.mjs',
      'vm/services/paperclip-hub-estop-relay.mjs',
      'vm/services/paperclip-hub-estop-relay.service',
      'vm/services/paperclip-hub-estop-relay.timer',
      'vm/services/paperclip-hub-estop-relay.service.d/agent-socket.conf',
      'vm/services/paperclip-estop-relay.socket',
      'vm/systemd/paperclip-guard-proxy.service',
      'vm/systemd/paperclip-guard-proxy.service.d/extra.conf',
      'vm/systemd/service.d/extra.conf',
      'vm/systemd/paperclip-.service.d/extra.conf',
    ];
    for (const rel of gated) {
      writeFile(path.join(srcRoot, rel), rel.endsWith('.json') ? '{}\n' : rel.endsWith('.mjs') ? 'export {};\n' : '[Unit]\nDescription=x\n');
      const run = spawnSync('bash', [DEPLOY_SH, '--src-root', srcRoot, '--live-root', liveRoot, '--files', rel], { encoding: 'utf8' });
      assert.equal(run.status, 1, `${rel} passed without guard approval`);
      assert.match(run.stderr, /--confirm-guard-approval/, rel);
    }
    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export {};\n');
    const plain = spawnSync('bash', [DEPLOY_SH, '--src-root', srcRoot, '--live-root', liveRoot, '--files', 'vm/services/app.mjs'], { encoding: 'utf8' });
    assert.equal(plain.status, 0, plain.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 fault E: a manifest may only send a file to the place the script itself maps it to', () => {
  const tmp = mkTmp('m3-manifest-map-');
  try {
    const srcRoot = path.join(tmp, 'src');
    const liveRoot = path.join(tmp, 'live');
    const manifest = path.join(tmp, 'manifest.json');
    writeFile(path.join(srcRoot, 'vm/services/app.mjs'), 'export {};\n');
    for (const livePath of ['etc/passwd', 'opt/paperclip/services/other.mjs']) {
      writeFile(manifest, JSON.stringify({ entries: [{ repoPath: 'vm/services/app.mjs', livePath }] }));
      const run = spawnSync('bash', [DEPLOY_SH, '--apply', '--src-root', srcRoot, '--live-root', liveRoot, '--manifest', manifest], { encoding: 'utf8' });
      assert.equal(run.status, 1, run.stdout);
      assert.match(run.stderr, /maps to opt\/paperclip\/services\/app\.mjs/);
      assert.equal(fs.existsSync(path.join(liveRoot, livePath)), false);
    }

    // The generator and the deployer agree on every file that is ready to install.
    const generated = generateManifest(REPO_ROOT);
    generated.entries = generated.entries.filter((e) => !fs.readFileSync(path.join(REPO_ROOT, e.repoPath), 'utf8').includes('NEEDS-LIVE-CONFIRMATION'));
    writeFile(manifest, JSON.stringify(generated));
    const all = spawnSync('bash', [DEPLOY_SH, '--dry-run', '--live-root', liveRoot, '--manifest', manifest, '--confirm-guard-approval', '--activate-cmd', 'true'], { encoding: 'utf8' });
    assert.equal(all.status, 0, all.stderr);
    assert.equal(all.stdout.match(/^WOULD INSTALL /gm).length, generated.entries.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F8 fault F: deploy-and-record.sh refuses a file still marked NEEDS-LIVE-CONFIRMATION', () => {
  const tmp = mkTmp('m3-unconfirmed-');
  try {
    for (const mode of ['--dry-run', '--apply']) {
      const run = spawnSync('bash', [DEPLOY_SH, mode, '--live-root', path.join(tmp, 'live'), '--files', 'vm/systemd/paperclip-watchdog.service'], { encoding: 'utf8' });
      assert.equal(run.status, 1, run.stdout);
      assert.match(run.stderr, /NEEDS-LIVE-CONFIRMATION/);
      assert.equal(fs.existsSync(path.join(tmp, 'live')), false);
    }
    // The tools themselves stay deployable.
    const tools = spawnSync('bash', [DEPLOY_SH, '--live-root', path.join(tmp, 'live'), '--files', 'vm/scripts/drift-check.mjs,vm/scripts/deploy-and-record.sh'], { encoding: 'utf8' });
    assert.equal(tools.status, 0, tools.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F6 fault G: the full sweep takes the same lock as the fast sweep', () => {
  const lockOf = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').match(/^ExecStart=\/usr\/bin\/flock -n (?:-E 0 )?(\S+) \/usr\/bin\/node \/opt\/paperclip\/services\/paperclip-sweeper\.mjs /m)?.[1];
  assert.equal(lockOf('vm/systemd/paperclip-sweeper.service'), '/var/lib/paperclip-control/paperclip-sweeper.lock');
  assert.equal(lockOf('vm/services/paperclip-sweeper-fast.service'), lockOf('vm/systemd/paperclip-sweeper.service'));
});
