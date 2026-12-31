import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import {
  AGENT_RE, FORBIDDEN_IDS, MAX_CHECKIN_IDS, NOTE_MAX, PAPERCLIP_WATCHDOG_URL, SHORT_RE, VALID_KINDS, VALID_LANES, VALID_STATUSES,
  buildCheckin, evaluateStdioWorker, gatherEstateCheckins, main, parseAntigravityAuthWatch, parseDriveDoctor,
  parseEstateHealLog, parseMcpAuthWatch, parsePaperclipWatchdog, parsePaperclipWatchState, parsePcHealthLastRun,
  sanitizeNote, sendCheckins,
} from './pc-estate-checkins.mjs';
import { runAll } from './pc-health-metrics-runner.mjs';

const NOW = Date.parse('2026-12-27T14:50:00Z');
const RECENT_ISO = '2026-12-27T14:40:00Z';
const RECENT_AWST = '2026-12-27T22:40:00+08:00';
const RECENT_LOCAL = '2026-12-27T22:40:00';

const HEALTHY_HUB = {
  ok: true,
  httpRoutes: ['/cloudflare', '/context7', '/supermemory', '/openclaw-tray', '/edge-hub'],
  stdioWorkers: {
    '/hermes': { running: true, requests: 10, consecutiveTimeouts: 0 },
    '/local-chats': { running: false, requests: 5, consecutiveTimeouts: 0 }, // idle on-demand
    '/browser-use': { running: true, requests: 3, consecutiveTimeouts: 0 },
    '/agentvault': { running: true, requests: 7, consecutiveTimeouts: 0 },
  },
  estateHeal: { loaded: true, connectors: 31 },
};

const HEALTHY_HEAL_LOG = [
  `--- estate-heal start ${RECENT_AWST} pid=1`,
  '  codex-hub            OK',
  '  agent-browser-state  OK',
  '--- estate-heal end rc=0 wall_s=12.0',
].join('\n');

const HEALTHY_AUTH_WATCH = [
  '  - antigravity (CredMan login): OAUTH (valid, 48h left, refresh=True)',
  '  - sentry: OAUTH (valid, 113.2h left, refresh=True, HTTP 200)',
].join('\n');

const HEALTHY_PAPERCLIP_STATE = JSON.stringify({
  level: 'OK',
  stop: false,
  checkedAt: RECENT_ISO,
  kinds: ['secret-like-task-title-JOSA-9999'],
  key: 'RED|sensitive task title should never leak',
});

const HEALTHY_DRIVE_DOCTOR = JSON.stringify({
  ok: true,
  account: 'owner@example.com',
  errors: [],
  warnings: [],
  checks: {
    drivefs: { process_running: true, root_path: 'G:\\My Drive\\PrivateFolder', root_reachable: true },
    folders: [{ name: 'ConfidentialFolderName', drive_id: 'abc123' }],
  },
});

function makeStubDeps(over = {}) {
  const files = {
    'last-run.txt': `${RECENT_LOCAL} exit 0 ok`,
    'estate-heal-periodic.log': HEALTHY_HEAL_LOG,
    'paperclip-cloud-watch-state.json': HEALTHY_PAPERCLIP_STATE,
    'mcp-auth-watch-latest.txt': HEALTHY_AUTH_WATCH,
    'tray_supervisor.pid': '12345',
    ...(over.files ?? {}),
  };
  const paths = {
    pcHealthLastRun: 'last-run.txt',
    estateHealLog: 'estate-heal-periodic.log',
    paperclipWatchState: 'paperclip-cloud-watch-state.json',
    mcpAuthWatch: 'mcp-auth-watch-latest.txt',
    traySupervisorPid: 'tray_supervisor.pid',
    traySupervisorDisabled: 'tray_supervisor.disabled',
    browserUseWrapper: 'bu_mcp_wrapper.py',
    driveStorePy: 'drive_store.py',
    openClawGatewayIdentity: 'gateway_identity.mjs',
  };
  const responses = {
    'http://127.0.0.1:8746/health': { ok: true, status: 200, json: HEALTHY_HUB },
    'http://127.0.0.1:8742/health': { ok: true, status: 200, json: { ok: true } },
    'http://127.0.0.1:8748/health': { ok: true, status: 200, json: { ok: true } },
    'http://127.0.0.1:8743/health': { ok: true, status: 200, json: { ok: true } },
    'http://127.0.0.1:8744/health': { ok: true, status: 200, json: { ok: true } },
    'http://127.0.0.1:8749/health': { ok: true, status: 200, json: { ok: true, windows_oauth_ready: true, wsl2_sidecar_alive: true, active_leases: 1, estop_active: false } },
    'http://127.0.0.1:8752/health': { ok: true, status: 200, json: { ok: true } },
    'http://127.0.0.1:8765/health': { ok: false, status: 401 },
    'http://127.0.0.1:8746/search': { ok: false, status: 405 },
    'https://edge.joshsimpson.me/health': { ok: true, status: 200 },
    'https://mcp.deepwiki.com/mcp': { ok: false, status: 405 },
    'https://mcp.context7.com/mcp': { ok: false, status: 405 },
    [PAPERCLIP_WATCHDOG_URL]: { ok: true, status: 200, json: { host: 'paperclip-cloud', status: 'ok', problems: [], warnings: [], generatedAt: RECENT_ISO } },
    ...(over.responses ?? {}),
  };

  return {
    nowMs: NOW,
    platform: 'win32',
    paths,
    env: {},
    exists: (p) => {
      if (over.exists) return over.exists(p);
      return p === paths.browserUseWrapper || p === paths.driveStorePy || p === paths.openClawGatewayIdentity;
    },
    read: (p) => {
      if (!(p in files)) throw new Error('ENOENT');
      return files[p];
    },
    stat: () => ({ mtimeMs: NOW - 600_000 }),
    pidAlive: over.pidAlive ?? ((pid) => pid === 12345),
    exec: over.exec ?? (async (file, args) => {
      if (file === process.execPath) return { ok: true, stdout: 'unknown' };
      if (file === 'op') return { ok: true, code: 0, timedOut: false, stdout: '2.30.0', stderr: '' };
      if (args.includes('doctor')) return { ok: true, code: 0, timedOut: false, stdout: HEALTHY_DRIVE_DOCTOR, stderr: '' };
      return { ok: false, code: 1, timedOut: false, stdout: '', stderr: '' };
    }),
    fetchImpl: over.fetchImpl ?? (async (url) => {
      const r = responses[url];
      if (!r) throw Object.assign(new Error('unmocked'), { name: 'TypeError' });
      if (r.throw) throw Object.assign(new Error('boom'), { name: r.throw });
      return {
        ok: r.ok,
        status: r.status,
        body: { cancel: async () => {} },
        text: async () => JSON.stringify(r.json ?? {}),
      };
    }),
    ...over.extra,
  };
}

test('schema validity, zero Category D IDs, idle local-chats honestly skipped, distinct IDs < 100', async () => {
  const { checkins, skipped } = await gatherEstateCheckins(makeStubDeps());
  assert.ok(checkins.length >= 20 && checkins.length < MAX_CHECKIN_IDS);
  assert.equal(new Set(checkins.map((c) => c.agent)).size, checkins.length);

  for (const c of checkins) {
    assert.match(c.agent, AGENT_RE);
    assert.ok(!FORBIDDEN_IDS.has(c.agent), `Category D id leaked: ${c.agent}`);
    assert.ok(VALID_KINDS.has(c.kind));
    assert.ok(VALID_STATUSES.has(c.status));
    assert.ok(VALID_LANES.has(c.lane));
    assert.match(c.host, SHORT_RE);
    assert.match(c.version, SHORT_RE);
    assert.equal(c.interval_min, c.agent === 'openclaw-gateway' ? 15 : 720);
    if (c.note) assert.ok(c.note.length <= NOTE_MAX);
  }

  // agentvault runs on Josh's PC, not cloud
  assert.equal(checkins.find((c) => c.agent === 'agentvault')?.host, 'windows-pc');

  // local-chats is running:false -> MUST NOT be sent as fake "ok" or alarm as "fail"!
  assert.equal(checkins.find((c) => c.agent === 'local-chats'), undefined);
  assert.ok(skipped.some((s) => s.id === 'local-chats'));

  // Zero private folder names / emails / task titles in any note
  const allText = JSON.stringify(checkins);
  assert.ok(!/ConfidentialFolderName|PrivateFolder|owner@example\.com|JOSA-9999|sensitive task/i.test(allText));

  // Authenticated SaaS APIs MUST NOT emit false green "ok" from unauthenticated 400/401/403 checks
  for (const id of ['supermemory', 'railway', 'figma', 'todoist', 'cloudflare']) {
    assert.equal(checkins.find((c) => c.agent === id), undefined, `unexpected unauth SaaS check-in: ${id}`);
  }
  // Public unauth MCP endpoints remain checked
  assert.equal(checkins.find((c) => c.agent === 'deepwiki')?.status, 'ok');
  assert.equal(checkins.find((c) => c.agent === 'context7')?.status, 'ok');
});

test('hosted OpenClaw Gateway check-in accepts only projected signed results and isolates the Hub credential', async () => {
  const env = { APPDATA: 'example-appdata', EDGE_HUB_TOKEN: 'test-token', EDGE_HUB_TOKEN_FILE: 'test-token-file' };
  for (const [result, status, note] of [
    [{ ok: true, stdout: 'ok\n' }, 'ok', 'Signed hosted OpenClaw Gateway health RPC passed.'],
    [{ ok: true, stdout: 'fail\n' }, 'fail', 'Signed hosted OpenClaw Gateway health RPC reported failure.'],
    [{ ok: false, timedOut: true, stdout: 'ok\n' }, 'warn', 'Signed hosted OpenClaw Gateway health could not be verified.'],
    [{ ok: true, stdout: '{"ok":true,"secret":"hidden"}' }, 'warn', 'Signed hosted OpenClaw Gateway health could not be verified.'],
  ]) {
    const fallbackExec = makeStubDeps().exec;
    const deps = makeStubDeps({
      extra: { env },
      exec: async (file, args, timeoutMs, options) => {
        if (file !== process.execPath) return fallbackExec(file, args);
        assert.ok(timeoutMs > 0 && timeoutMs < 20000);
        assert.deepEqual(options.env, { APPDATA: 'example-appdata' });
        assert.match(args.at(-1), /gateway_identity\.mjs$/);
        return result;
      },
    });
    const { checkins } = await gatherEstateCheckins(deps);
    const checkin = checkins.find((item) => item.agent === 'openclaw-gateway');
    assert.deepEqual(checkin, {
      agent: 'openclaw-gateway',
      kind: 'connection',
      host: 'windows-pc',
      interval_min: 15,
      lane: 'system',
      version: '1.0.0',
      status,
      note,
    });
    assert.equal(checkins.find((item) => item.agent === 'openclaw-tray')?.status, 'ok');
  }
});

test('honesty on failures: zotero down, colab estop/unready, agentvault >5s timeout, paperclip watchdog problems vs warn', async () => {
  const deps = makeStubDeps({
    responses: {
      'http://127.0.0.1:8744/health': { throw: 'TimeoutError' },
      'http://127.0.0.1:8749/health': { ok: true, status: 200, json: { ok: true, windows_oauth_ready: false, wsl2_sidecar_alive: true, active_leases: 0, estop_active: true } },
      [PAPERCLIP_WATCHDOG_URL]: { ok: true, status: 200, json: { host: 'paperclip-cloud', status: 'fail', problems: ['sensitive detail'], warnings: [], generatedAt: RECENT_ISO } },
    },
    exec: async (file, args) => {
      if (file === 'op') return { ok: false, code: 1, timedOut: true, stdout: '', stderr: '' };
      if (args.includes('doctor')) return { ok: false, code: 1, timedOut: true, stdout: '', stderr: '' };
      return { ok: false, code: 1, timedOut: false, stdout: '', stderr: '' };
    },
  });
  const { checkins } = await gatherEstateCheckins(deps);
  const byId = new Map(checkins.map((c) => [c.agent, c]));
  assert.equal(byId.get('zotero').status, 'fail');
  assert.equal(byId.get('colab-headless').status, 'warn');
  assert.equal(byId.get('colab-headless-mcp').status, 'warn');
  assert.equal(byId.get('paperclip-cloud').status, 'fail');
  assert.ok(!/sensitive detail/i.test(byId.get('paperclip-cloud').note));
  assert.equal(byId.get('agentvault').status, 'warn');
  assert.match(byId.get('agentvault').note, /timed out/i);
  assert.equal(byId.get('google-drive').status, 'warn');
  assert.match(byId.get('google-drive').note, /timed out/i);

  // Task/run alerts warning on _watchdog must stay warn (NOT fail / server outage)
  assert.equal(parsePaperclipWatchdog({ ok: true, data: { status: 'warn', problems: [], warnings: ['1 worker key expires'], generatedAt: RECENT_ISO } }, NOW).status, 'warn');
  assert.equal(parsePaperclipWatchdog({ ok: true, data: { status: 'ok', problems: [], warnings: [], generatedAt: RECENT_ISO } }, NOW).status, 'ok');
  assert.equal(parsePaperclipWatchdog({ ok: false, status: 500, data: null }, NOW), null);
  // Fallback state JSON with task-level RED MUST NOT emit fail (only ESTOP does)
  assert.equal(parsePaperclipWatchState(JSON.stringify({ level: 'RED', stop: false, checkedAt: RECENT_ISO }), NOW).status, 'warn');
});

test('joshmail strict metadata-only guard strips WA Health/mail keywords', () => {
  assert.equal(sanitizeNote('WA Health inbox subject patient UMRN 123', 'joshmail'), 'process metadata only');
  assert.equal(sanitizeNote('gateway supervisor alive (metadata only)', 'joshmail'), 'gateway supervisor alive (metadata only)');
  assert.equal(sanitizeNote('Bearer super-secret-token-value ok', 'windows-pc'), '[redacted] ok');
  assert.throws(() => buildCheckin({ agent: 'onepassword', kind: 'connection', host: 'cloud', status: 'ok' }));
});

test('helper parsers handle stale/malformed inputs safely', () => {
  assert.equal(parseEstateHealLog(''), null);
  assert.equal(parsePcHealthLastRun('garbage'), null);
  assert.deepEqual(parseMcpAuthWatch(''), { antigravity: null, sentry: null });
  assert.equal(parsePaperclipWatchState('', NOW).status, 'warn');
  assert.equal(parsePaperclipWatchState(JSON.stringify({ level: 'OK', checkedAt: '2026-12-27T10:00:00Z' }), NOW).status, 'warn');
  assert.equal(parsePaperclipWatchState(JSON.stringify({ stop: true, checkedAt: RECENT_ISO }), NOW).status, 'fail');
  assert.equal(evaluateStdioWorker({ running: false, consecutiveTimeouts: 0 }, 'w'), null);
  assert.equal(evaluateStdioWorker({ running: false, consecutiveTimeouts: 2 }, 'w').status, 'warn');
  assert.equal(evaluateStdioWorker({ running: false, consecutiveTimeouts: 3 }, 'w').status, 'fail');
  assert.equal(parseDriveDoctor({ ok: false, timedOut: false, code: 1, stdout: 'not json' }).status, 'warn');
});

test('dry-run sends nothing; --send posts with bearer and never prints token', async () => {
  const secret = 'synthetic-secret-token-xyz';
  let fetches = 0;
  const out = [];
  const errs = [];
  const deps = makeStubDeps({
    fetchImpl: async (url, init) => {
      if (init?.method === 'POST') fetches += 1;
      return { ok: true, status: 200, body: { cancel: async () => {} }, text: async () => JSON.stringify(HEALTHY_HUB) };
    },
  });
  const dryCode = await main(['--dry-run'], {
    env: { EDGE_HUB_TOKEN: secret },
    deps,
    fetchImpl: deps.fetchImpl,
    out: (s) => out.push(s),
    err: (s) => errs.push(s),
  });
  assert.equal(dryCode, 0);
  assert.equal(fetches, 0);
  assert.ok(![...out, ...errs].join('\n').includes(secret));

  const seenAuth = [];
  const sendCode = await main(['--send'], {
    env: { EDGE_HUB_TOKEN: secret },
    deps,
    fetchImpl: async (url, init) => {
      if (init?.method === 'POST') {
        seenAuth.push(init.headers.authorization);
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      }
      return { ok: true, status: 200, body: { cancel: async () => {} }, text: async () => JSON.stringify(HEALTHY_HUB) };
    },
    out: () => {},
    err: (s) => errs.push(s),
  });
  assert.equal(sendCode, 0);
  assert.ok(seenAuth.length >= 20);
  assert.ok(seenAuth.every((a) => a === `Bearer ${secret}`));
  assert.ok(!errs.join('\n').includes(secret));

  const noTok = await sendCheckins('https://edge.joshsimpson.me/api/checkin', [{ agent: 'zotero' }], '');
  assert.equal(noTok.error, 'token not set');
  const badUrl = await sendCheckins('http://example.com/api/checkin', [{ agent: 'zotero' }], 't');
  assert.equal(badUrl.error, 'url must be https');
});

test('sendCheckins retries transient timeout once without stalling batch', async () => {
  const attempts = new Map();
  const res = await sendCheckins(
    'https://edge.joshsimpson.me/api/checkin',
    [{ agent: 'zotero' }, { agent: 'pc-monitor' }],
    't',
    async (_url, init) => {
      const id = JSON.parse(init.body).agent;
      const n = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, n);
      if (id === 'zotero' && n === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    { backoffMs: 0, retries: 1 },
  );
  assert.equal(res.sent, 2);
  assert.equal(res.failed, 0);
  assert.equal(attempts.get('zotero'), 2);
  assert.equal(attempts.get('pc-monitor'), 1);
});

test('sendCheckins enforces overallBudgetMs and reports partial results cleanly', async () => {
  let clock = 1000;
  const res = await sendCheckins(
    'https://edge.joshsimpson.me/api/checkin',
    [{ agent: 'zotero' }, { agent: 'pc-monitor' }, { agent: 'estate-heal' }],
    't',
    async () => {
      clock += 600;
      return { ok: true, status: 200, body: { cancel: async () => {} } };
    },
    { concurrency: 1, overallBudgetMs: 500, now: () => clock, retries: 0 },
  );
  assert.equal(res.sent, 1);
  assert.equal(res.failed, 2);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[1].error, 'budget_exceeded');
  assert.equal(res.results[2].error, 'budget_exceeded');
});

test('zero-PowerShell runner runs both scripts in-process, writes both logs, and never leaks token', async () => {
  const secret = 'runner-synthetic-secret-999';
  const written = {};
  const logged = [];
  const baseDir = join('tmp', 'fake');
  const code = await runAll(['--send'], {
    baseDir,
    tokenReader: async () => secret,
    writeFile: (p, data) => { written[p] = data; },
    out: (s) => logged.push(s),
    err: (s) => logged.push(s),
    runMetrics: async (args, io) => {
      assert.deepEqual(args, ['--send']);
      assert.equal(io.env.EDGE_HUB_TOKEN, secret);
      io.err(`pc-health-metrics: send stored (status 200) ${secret}`);
      return 0;
    },
    runEstate: async (args, io) => {
      assert.deepEqual(args, ['--send']);
      assert.equal(await io.tokenReader(), secret);
      io.err('pc-estate-checkins: sent=24/24 failed=0 skipped=0');
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.match(written[join(baseDir, 'last-run.txt')], /exit 0 pc-health-metrics: send stored \(status 200\)/);
  assert.match(written[join(baseDir, 'last-estate-run.txt')], /exit 0 pc-estate-checkins: sent=24\/24/);
  assert.ok(!Object.values(written).join('\n').includes(secret));
  assert.ok(!logged.join('\n').includes(secret));

  const missingTok = await runAll(['--send'], {
    baseDir,
    tokenReader: async () => '',
    writeFile: (p, data) => { written[p] = data; },
    out: () => {},
    err: () => {},
    runMetrics: async () => { throw new Error('must not run'); },
    runEstate: async () => { throw new Error('must not run'); },
  });
  assert.equal(missingTok, 4);
});

const CURRENT_AUTH_WATCH_AMBER = [
  '=== Antigravity (~/.gemini/config/mcp_config.json) ===',
  '  - hermes: STATIC (Codex Local MCP Hub / CredMan) [http://127.0.0.1:8746/hermes]',
  '',
  '=== Hermes Local (%LOCALAPPDATA%/hermes/config.yaml) ===',
  '  - sentry: OAUTH (valid, 89.2h left, refresh=True, HTTP 200) [https://mcp.sentry.dev/mcp]',
  '',
  '=== STATIC DRIFT CHECK ===',
  'STATIC DRIFT CHECK: PASS',
  '',
  '=== OAUTH HEALTH & EXPIRY ===',
  "  - [AMBER] Claude Code / mcp-needs-auth-cache: 1 cached auth prompt(s): plugin:playwright:playwright | Reconnect: In Claude Code run '/mcp'",
  '  - [AMBER] Antigravity Plugin / gcalendar,gdocs,gdrive,gmail,gsheets,gslides: 1 Google Workspace OAuth2 token slot(s) missing refresh_token | Reconnect: Antigravity -> Plugins Manager -> Reconnect Google Workspace account',
  'OAUTH HEALTH CHECK: AMBER',
].join('\n');

const CURRENT_AUTH_WATCH_CLEAN = [
  '=== Antigravity (~/.gemini/config/mcp_config.json) ===',
  '  - hermes: STATIC (Codex Local MCP Hub / CredMan) [http://127.0.0.1:8746/hermes]',
  '',
  '=== Hermes Local (%LOCALAPPDATA%/hermes/config.yaml) ===',
  '  - sentry: OAUTH (valid, 89.2h left, refresh=True, HTTP 200) [https://mcp.sentry.dev/mcp]',
  '',
  '=== STATIC DRIFT CHECK ===',
  'STATIC DRIFT CHECK: PASS',
  '',
  '=== OAUTH HEALTH & EXPIRY ===',
  "  - [AMBER] Claude Code / mcp-needs-auth-cache: 1 cached auth prompt(s): plugin:playwright:playwright | Reconnect: In Claude Code run '/mcp'",
  'OAUTH HEALTH CHECK: AMBER',
].join('\n');

const CURRENT_AUTH_WATCH_DRIFT_FAIL = [
  '=== Antigravity (~/.gemini/config/mcp_config.json) ===',
  '  - hermes: STATIC (Codex Local MCP Hub / CredMan) [http://127.0.0.1:8746/hermes]',
  '',
  '=== STATIC DRIFT CHECK ===',
  'STATIC DRIFT CHECK: FAIL',
  '',
  '=== OAUTH HEALTH & EXPIRY ===',
  'OAUTH HEALTH CHECK: PASS',
].join('\n');

const CURRENT_AUTH_WATCH_RED = [
  '=== Antigravity (~/.gemini/config/mcp_config.json) ===',
  '  - hermes: STATIC (Codex Local MCP Hub / CredMan) [http://127.0.0.1:8746/hermes]',
  '',
  '=== STATIC DRIFT CHECK ===',
  'STATIC DRIFT CHECK: PASS',
  '',
  '=== OAUTH HEALTH & EXPIRY ===',
  '  - [RED] Antigravity Plugin / gdrive: OAuth token expired and cannot refresh | Reconnect: Antigravity -> Plugins Manager',
  'OAUTH HEALTH CHECK: RED',
].join('\n');

test('mcp-auth-watch current format: PASS + [AMBER] Antigravity Plugin emits warn, clean PASS emits ok, drift FAIL / [RED] emits fail', async () => {
  // 1. Current format with STATIC DRIFT CHECK: PASS + [AMBER] Antigravity Plugin -> honest warn
  const amberParsed = parseMcpAuthWatch(CURRENT_AUTH_WATCH_AMBER);
  assert.equal(amberParsed.antigravity, 'oauth amber: Antigravity Plugin missing refresh_token');
  assert.equal(amberParsed.sentry, 'valid, 89.2h left, refresh=True, HTTP 200');

  const amberRes = await gatherEstateCheckins(makeStubDeps({
    files: { 'mcp-auth-watch-latest.txt': CURRENT_AUTH_WATCH_AMBER },
  }));
  const amberAgy = amberRes.checkins.find((c) => c.agent === 'antigravity');
  assert.equal(amberAgy?.status, 'warn');
  assert.equal(amberAgy?.note, 'oauth amber: Antigravity Plugin missing refresh_token (watch 0h ago)');
  assert.equal(amberRes.checkins.find((c) => c.agent === 'sentry')?.status, 'ok');

  // 2. Clean PASS (Claude Code amber does NOT taint Antigravity) -> ok when fresh, warn when stale
  const cleanRes = await gatherEstateCheckins(makeStubDeps({
    files: { 'mcp-auth-watch-latest.txt': CURRENT_AUTH_WATCH_CLEAN },
  }));
  const cleanAgy = cleanRes.checkins.find((c) => c.agent === 'antigravity');
  assert.equal(cleanAgy?.status, 'ok');
  assert.match(cleanAgy?.note ?? '', /^oauth & static drift ok \(watch 0h ago\)$/);

  const staleRes = await gatherEstateCheckins(makeStubDeps({
    files: { 'mcp-auth-watch-latest.txt': CURRENT_AUTH_WATCH_CLEAN },
    extra: { stat: () => ({ mtimeMs: NOW - 40 * 3600_000 }) },
  }));
  assert.equal(staleRes.checkins.find((c) => c.agent === 'antigravity')?.status, 'warn');
  assert.match(staleRes.checkins.find((c) => c.agent === 'antigravity')?.note ?? '', /^auth-watch stale \(40h old\)$/);

  // 3. STATIC DRIFT CHECK: FAIL -> fail (even if watch is stale)
  const driftFailRes = await gatherEstateCheckins(makeStubDeps({
    files: { 'mcp-auth-watch-latest.txt': CURRENT_AUTH_WATCH_DRIFT_FAIL },
    extra: { stat: () => ({ mtimeMs: NOW - 40 * 3600_000 }) },
  }));
  const driftFailAgy = driftFailRes.checkins.find((c) => c.agent === 'antigravity');
  assert.equal(driftFailAgy?.status, 'fail');
  assert.match(driftFailAgy?.note ?? '', /static drift check fail/i);

  // 4. [RED] Antigravity OAuth issue -> fail
  const redRes = await gatherEstateCheckins(makeStubDeps({
    files: { 'mcp-auth-watch-latest.txt': CURRENT_AUTH_WATCH_RED },
  }));
  const redAgy = redRes.checkins.find((c) => c.agent === 'antigravity');
  assert.equal(redAgy?.status, 'fail');
  assert.match(redAgy?.note ?? '', /oauth red: Antigravity Plugin/i);
  assert.equal(parseAntigravityAuthWatch('') , null);
});
