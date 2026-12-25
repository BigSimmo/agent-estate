// PC health numbers sender for the hub tile (B8 F175). Node only, no dependencies, Windows first.
//
// Gathers: disk free (system drive and D: when present; the tighter drive is reported), CPU % (two os.cpus() samples
// about a second apart), any expected drive that is missing (letter only), uptime, sleep state (from `powercfg /requests`) and helper versions (node, git, claude, codex,
// gh via `--version`, 5 s each; missing = omitted). Builds the `metrics` object accepted by the hub's POST /api/checkin
// (edge-platform src/pcMetrics.ts) and, only with --send, posts it as a normal host check-in.
//
// Default is --dry-run: prints the JSON body and sends nothing.
// The body holds numbers, one enum and short version strings. No usernames, no file paths, no powercfg process names.
// Token: env EDGE_HUB_TOKEN, else the first line of the file named by EDGE_HUB_TOKEN_FILE (keep it 0600 / owner-only). Never printed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCRIPT_VERSION = '1.1.0';
export const DEFAULT_URL = 'https://edge.joshsimpson.me/api/checkin';
export const DEFAULT_AGENT = 'pc-health-metrics';
export const DEFAULT_HOST = 'paperclip-pc'; // the hub places a check-in on the PC tile when the host text names a PC
export const INTERVAL_MIN = 15;
export const HELPERS = [['node', 'node'], ['git', 'git'], ['claude', 'claude'], ['codex', 'codex'], ['gh', 'gh']];
const VERSION_TIMEOUT_MS = 5000;
const POWERCFG_TIMEOUT_MS = 10000;

const round1 = (n) => Math.round(n * 10) / 10;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** Real command runner: argv only, no shell string building from input. Returns { ok, stdout }. */
export function realRun(cmd, args, timeoutMs) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: 'utf8', timeout: timeoutMs, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32' && cmd !== 'powercfg', // claude/codex are .cmd shims on Windows; arguments are constants
    });
    return { ok: true, stdout: String(stdout) };
  } catch (err) {
    // powercfg prints its "must be administrator" notice and exits non-zero; the text is still returned for parsing.
    return { ok: false, stdout: typeof err?.stdout === 'string' ? err.stdout : '' };
  }
}

/** `powercfg /requests` -> "sleep_blocked" | "sleep_allowed" | "unknown". Process names in the output are never kept. */
export function parsePowercfgRequests(text) {
  if (typeof text !== 'string' || !text.trim()) return 'unknown';
  const sections = {};
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const head = /^([A-Z][A-Z ]{1,20}):$/.exec(line);
    if (head) { current = head[1]; sections[current] = []; continue; }
    if (current) sections[current].push(line);
  }
  if (!('SYSTEM' in sections) || !('EXECUTION' in sections)) return 'unknown'; // error text, truncated or localised output
  const active = (name) => sections[name].some((l) => !/^none\.?$/i.test(l));
  return active('SYSTEM') || active('EXECUTION') ? 'sleep_blocked' : 'sleep_allowed';
}

/** Busy percentage between two os.cpus() snapshots; null when no time passed or the shape is unusable. */
export function cpuPercent(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after) || !before.length || before.length !== after.length) return null;
  let total = 0; let idle = 0;
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i]?.times; const b = after[i]?.times;
    if (!a || !b) return null;
    const sum = (t) => Object.values(t).reduce((s, v) => s + (Number.isFinite(v) ? v : 0), 0);
    total += sum(b) - sum(a);
    idle += b.idle - a.idle;
  }
  if (!(total > 0) || !Number.isFinite(idle)) return null;
  return round1(clamp(100 * (1 - idle / total), 0, 100));
}

/** First version-looking token in `--version` output, cut to the hub's 40-char limit; null when none. */
export function parseVersion(text) {
  const m = /\d+(?:\.\d+)+[A-Za-z0-9.+-]*/.exec(String(text ?? '').split(/\r?\n/)[0] ?? '');
  return m ? m[0].slice(0, 40) : null;
}

/** statfs result -> { pct, gb }. Uses bavail (space available to the user). */
export function diskFromStatfs(s) {
  if (!s || !(s.blocks > 0) || !(s.bsize > 0)) return null;
  return { pct: round1(clamp((100 * s.bavail) / s.blocks, 0, 100)), gb: round1(Math.max(0, (s.bavail * s.bsize) / 1024 ** 3)) };
}

/** Worst (lowest free percentage) of the given drives, or null. */
export function worstDisk(disks) {
  const ok = disks.filter(Boolean);
  return ok.length ? ok.reduce((w, d) => (d.pct < w.pct ? d : w)) : null;
}

/** Drive roots to check: the system drive, plus D: when it exists and is a different drive. */
export function driveRoots(env = process.env, exists = existsSync, platform = process.platform) {
  if (platform !== 'win32') return ['/'];
  const sys = /^[A-Za-z]:$/.test(env.SystemDrive ?? '') ? env.SystemDrive.toUpperCase() : 'C:';
  const roots = [`${sys}\\`];
  if (sys !== 'D:' && exists('D:\\')) roots.push('D:\\');
  return roots;
}

/** Drives this PC should always have. Only the letter is ever sent. */
export const EXPECTED_DRIVES = ['D'];

const seenDrive = (letter) => existsSync(`${letter}:\\`);

/** The expected drives that can't be seen: absent, offline or locked. Null off Windows. */
export function missingDrives(exists = seenDrive, platform = process.platform, expected = EXPECTED_DRIVES) {
  return platform === 'win32' ? expected.filter((d) => !exists(d)) : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Collects the metrics object. All side effects come in through `deps`, so tests run no real commands. */
export async function gatherMetrics(deps = {}) {
  const {
    run = realRun, cpus = () => os.cpus(), uptime = () => os.uptime(), statfs = (p) => statfsSync(p),
    roots = driveRoots(), wait = sleep, sampleMs = 1000, platform = process.platform, driveSeen = seenDrive,
  } = deps;
  const metrics = {};

  const disk = worstDisk(roots.map((r) => { try { return diskFromStatfs(statfs(r)); } catch { return null; } }));
  if (disk) { metrics.disk_free_pct = disk.pct; metrics.disk_free_gb = disk.gb; }

  const missingFirst = missingDrives(driveSeen, platform);
  const first = cpus();
  await wait(sampleMs);
  const cpu = cpuPercent(first, cpus());
  if (cpu !== null) metrics.cpu_pct = cpu;

  // Missing at both looks, a second apart, so one slow moment isn't a missing drive.
  const missingNow = missingDrives(driveSeen, platform);
  if (missingNow) metrics.missing_drives = missingNow.filter((d) => missingFirst.includes(d));

  const up = uptime();
  if (Number.isFinite(up) && up >= 0) metrics.uptime_hours = round1(up / 3600);

  if (platform === 'win32') {
    const r = run('powercfg', ['/requests'], POWERCFG_TIMEOUT_MS);
    metrics.sleep_state = parsePowercfgRequests(r.stdout);
  } else metrics.sleep_state = 'unknown';

  const helpers = {};
  for (const [name, cmd] of HELPERS) {
    const r = run(cmd, ['--version'], VERSION_TIMEOUT_MS);
    const v = r.ok ? parseVersion(r.stdout) : null;
    if (v) helpers[name] = v;
  }
  if (Object.keys(helpers).length) metrics.helpers = helpers;
  return metrics;
}

/** The check-in body. Same conventions as the other host/service check-ins: kind, status, lane, interval_min, host, version. */
export function buildBody(metrics, { agent = DEFAULT_AGENT, host = DEFAULT_HOST } = {}) {
  return { agent, kind: 'host', status: 'ok', lane: 'system', interval_min: INTERVAL_MIN, host, version: SCRIPT_VERSION, metrics };
}

function readTokenFile(path, read = readFileSync) {
  try { return String(read(path, 'utf8')).split(/\r?\n/)[0].trim(); } catch { return ''; }
}

/** Token from env, else the owner-only file named by EDGE_HUB_TOKEN_FILE. Returned only to the caller, never logged. */
export function readToken(env = process.env, read = readFileSync) {
  return String(env.EDGE_HUB_TOKEN ?? '').trim() || (env.EDGE_HUB_TOKEN_FILE ? readTokenFile(env.EDGE_HUB_TOKEN_FILE, read) : '');
}

export const isSendUrl = (u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);

/** POSTs the body. Returns { ok, status, error? }; the token and response body are never returned. */
export async function sendBody(url, body, token, fetchImpl = fetch) {
  if (!token) return { ok: false, status: 0, error: 'token not set' };
  if (!isSendUrl(url)) return { ok: false, status: 0, error: 'url must be https' };
  try {
    const r = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', authorization: ['Bearer', token].join(' ') }, body: JSON.stringify(body),
    });
    await r.body?.cancel?.();
    return { ok: r.ok, status: r.status };
  } catch (err) { return { ok: false, status: 0, error: err?.name ?? 'error' }; }
}

export function parseArgs(argv) {
  const o = { send: false, url: null, agent: null, host: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.send = false;
    else if (a === '--send') o.send = true;
    else if (a === '--url' || a === '--agent' || a === '--host') { o[a.slice(2)] = argv[++i]; if (!o[a.slice(2)]) throw new Error(`${a} needs a value`); }
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

/** CLI body. Returns an exit code; `io` is injectable for tests. */
export async function main(argv, { env = process.env, deps = {}, fetchImpl = fetch, out = (s) => console.log(s), err = (s) => console.error(s), read = readFileSync } = {}) {
  let o;
  try { o = parseArgs(argv); } catch (e) { err(`pc-health-metrics: ${e.message}\nUsage: node pc-health-metrics.mjs [--dry-run | --send] [--url https://...] [--agent id] [--host name]`); return 2; }
  const metrics = await gatherMetrics(deps);
  const body = buildBody(metrics, { agent: o.agent ?? env.PC_HEALTH_AGENT ?? DEFAULT_AGENT, host: o.host ?? env.PC_HEALTH_HOST ?? DEFAULT_HOST });
  if (!o.send) { out(JSON.stringify(body, null, 2)); err('pc-health-metrics: dry run, nothing sent (use --send to post)'); return 0; }
  const res = await sendBody(o.url ?? env.EDGE_HUB_CHECKIN_URL ?? DEFAULT_URL, body, readToken(env, read), fetchImpl);
  err(`pc-health-metrics: send ${res.ok ? 'stored' : 'FAILED'} (status ${res.status}${res.error ? `, ${res.error}` : ''})`);
  return res.ok ? 0 : 3;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
