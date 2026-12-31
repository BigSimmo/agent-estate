#!/usr/bin/env bash
# Puts agent-estate PRs 622 (A), 647 (B, D), 681 (C) and 694 (D, E) on the live Paperclip server as patches on the LIVE files.
#   sudo bash install.sh check A|B|C|D|E    changes nothing
#   sudo bash install.sh apply A|B|C|D|E    checks again, backs up, then writes
#   sudo bash install.sh undo  A|B|C|D|E    puts the newest backup of that group back
# It never restarts anything. One file that doesn't fit stops the whole group before anything is written.
set -euo pipefail
umask 077
case "${1:-}" in check|apply|undo) ;; *) sed -n 2,6p "$0" >&2; exit 2 ;; esac
case "${2:-}" in A|B|C|D|E) ;; *) sed -n 2,6p "$0" >&2; exit 2 ;; esac
[ $# -eq 2 ] || { echo "one group at a time" >&2; exit 2; }
R="${ROOT:-}"   # test prefix only
[ -n "$R" ] || [ "$(id -u)" = 0 ] || { echo "STOP: run as root" >&2; exit 1; }
KIT="$(cd "$(dirname "$0")" && pwd)"
STORE="$R/root/audit-fix-backups/kit-622-647-681"
if [ "$1" != check ]; then
  mkdir -p "$STORE"; chmod 700 "$STORE"
  exec 9>"$STORE/.lock"
  flock -n 9 || { echo "STOP: another run of this kit is going" >&2; exit 1; }
fi
# Hold the sweeps' own lock while the sweeper files change, so no sweep loads half a set. A sweep that falls due meanwhile is skipped.
SWEEP_LOCK="$R/var/lib/paperclip-control/paperclip-sweeper.lock"
if [ "$1" != check ] && [ "$2" = A ] && [ -f "$SWEEP_LOCK" ] && [ ! -L "$SWEEP_LOCK" ]; then
  exec 8<"$SWEEP_LOCK"
  flock -w 180 8 || { echo "STOP: a sweep is still running after 3 minutes; try again later" >&2; exit 1; }
fi
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT
cat > "$WORK/kit.mjs" <<'JS'
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const [mode, group, R, KIT, STORE, WORK] = process.argv.slice(2);
const SVC = '/opt/paperclip/services', W = '/opt/paperclip/worker';
const svc = (n) => [`${SVC}/${n}`, [`${n}.patch`]];
// In writing order: a file comes after the ones it imports. Undo runs the other way.
const GROUPS = {
  A: [svc('paperclip-ops-common.mjs'), svc('paperclip-recovery-guards.mjs'), svc('paperclip-review-handover.mjs'),
    svc('paperclip-friction-recover.mjs'), svc('paperclip-proof-close.mjs'), svc('paperclip-blocked-sort.mjs'),
    svc('paperclip-sweeper.mjs'), svc('paperclip-guard-proxy.mjs')],
  B: [[`${W}/adapters/dispatch-cloud.mjs`, ['dispatch-cloud.mjs.patch']],
    ['/opt/paperclip/patches/mcp-operator/operator-capabilities.js', ['operator-capabilities.js.patch']],
    [`${SVC}/paperclip-guard-proxy.mjs`, ['paperclip-guard-proxy.mjs.patch', 'paperclip-guard-proxy.mjs.live-20261231.patch']]],
  C: [[`${W}/hub-checkin.mjs`, ['hub-checkin.mjs.patch']], [`${W}/paperclip-cloud-worker.mjs`, ['paperclip-cloud-worker.mjs.patch']],
    [`${W}/fetch-cloud-secrets.sh`, ['fetch-cloud-secrets.sh.patch']]],
  D: ['paperclip-run-helper.mjs', 'owner-approval.mjs', 'hermes-cloud-evidence.mjs', 'run-hermes-cloud.mjs', 'run-openclaw.mjs']
    .map((n) => [`${W}/adapters/${n}`, [`${n}.patch`]]),
  E: [svc('paperclip-owner-approval-v2.mjs')],
};
// Whole-file hashes read by hand that already hold this kit's change in different surroundings.
const HAS_CHANGE = { fa224353a36f77216439b6b05ae06d36e8ad7b1b421394094c00067665a11586: 'live copy of 31 Dec 2026 5:15 pm' };
// Live text read on 1 Jan 2027: this one is changed only from exactly that text.
const ONLY_FROM = {
  [`${W}/fetch-cloud-secrets.sh`]: '9aae45b194166156951d41af1a23ede96dd6ce8aa82742453088abb0b6eb4465',
};
const LOAD = { A: [`${SVC}/paperclip-guard-proxy.mjs`, `${SVC}/paperclip-sweeper.mjs`],
  B: [`${SVC}/paperclip-guard-proxy.mjs`, `${W}/adapters/dispatch-cloud.mjs`], C: [`${W}/paperclip-cloud-worker.mjs`],
  D: [`${W}/adapters/paperclip-run-helper.mjs`, `${W}/adapters/owner-approval.mjs`, `${W}/adapters/hermes-cloud-evidence.mjs`],
  E: [`${SVC}/paperclip-guard-proxy.mjs`] };
const RESTART = {
  A: 'systemctl restart paperclip-guard-proxy   (then the sign-in check)',
  B: 'systemctl restart paperclip-guard-proxy   (then the sign-in check). Dispatch is read by the next Hermes Cloud job.',
  C: 'systemctl restart paperclip-cloud-worker   (only with no cloud job running)',
  D: 'nothing: each cloud job reads these files when it starts',
  E: 'systemctl restart paperclip-guard-proxy   (one restart for A and E together, on josh\'s yes; then the sign-in check)',
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
const short = (h) => h.slice(0, 12);
class Stop extends Error {}
const stop = (m) => { throw new Stop(m); };

function readLive(p) {
  let st;
  try { st = fs.lstatSync(R + p); } catch { stop(`${p} is missing`); }
  if (!st.isFile()) stop(`${p} is not a plain file`);
  return { buf: fs.readFileSync(R + p), st };
}

function hunksOf(file) {
  const hunks = [];
  for (const line of fs.readFileSync(path.join(KIT, 'patches', group, file), 'utf8').split('\n')) {
    if (line.startsWith('@@')) { hunks.push({ old: [], next: [] }); continue; }
    const h = hunks.at(-1);
    if (!h || line === '') continue;
    if (line[0] === ' ') { h.old.push(line.slice(1)); h.next.push(line.slice(1)); }
    else if (line[0] === '-') h.old.push(line.slice(1));
    else if (line[0] === '+') h.next.push(line.slice(1));
    else stop(`${file}: unexpected patch line`);
  }
  if (!hunks.length) stop(`${file}: no changes in patch`);
  return hunks;
}
const places = (lines, want, from = 0) => {
  const at = [];
  for (let i = from; i + want.length <= lines.length; i += 1) if (want.every((l, k) => lines[i + k] === l)) at.push(i);
  return at;
};
// No fuzz: every hunk's old lines must be in the live file exactly once, in order.
function patched(text, hunks) {
  const lines = text.split('\n');
  let from = 0;
  for (const [n, h] of hunks.entries()) {
    const at = places(lines, h.old);
    if (at.length !== 1 || at[0] < from) return { bad: `change ${n + 1} of ${hunks.length} fits ${at.length} places, needs exactly 1` };
    lines.splice(at[0], h.old.length, ...h.next);
    from = at[0] + h.next.length;
  }
  return { text: lines.join('\n') };
}
const already = (text, hunks) => {
  const lines = text.split('\n');
  let from = 0;
  return hunks.every((h) => { const at = places(lines, h.next); const ok = at.length === 1 && at[0] >= from; if (ok) from = at[0] + h.next.length; return ok; });
};

function run(cmd, args, opt = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: WORK }, ...opt });
  return { ok: r.status === 0, why: String(r.stderr || r.error?.message || '').trim().split('\n').slice(-6).join('\n') };
}

// A code-only copy of the live folders with the new files in place, so missing imports show before anything is written.
function stage(rows) {
  const S = path.join(WORK, 'stage');
  for (const dir of [SVC, `${SVC}/vendor`, W, `${W}/adapters`]) {
    if (!fs.existsSync(R + dir)) continue;
    fs.mkdirSync(S + dir, { recursive: true });
    for (const n of fs.readdirSync(R + dir)) {
      if (!/\.(mjs|js)$/.test(n) && !(dir.endsWith('/vendor') && n.endsWith('.json'))) continue;
      if (/\.test\.|\.bak/.test(n) || !fs.statSync(path.join(R + dir, n)).isFile()) continue;
      fs.copyFileSync(path.join(R + dir, n), path.join(S + dir, n));
    }
  }
  for (const r of rows) {
    fs.mkdirSync(path.dirname(S + r.p), { recursive: true });
    fs.writeFileSync(S + r.p, r.next);
    let c = { ok: true };
    if (/\.(mjs|js)$/.test(r.p)) {
      const probe = path.join(WORK, 'syntax.mjs');   // .mjs so a .js module is read as a module
      fs.writeFileSync(probe, r.next); c = run(process.execPath, ['--check', probe]);
    } else if (r.p.endsWith('.sh')) c = run('bash', ['-n', S + r.p]);
    if (!c.ok) stop(`${r.p}: failed its syntax check\n${c.why}`);
  }
  for (const p of LOAD[group]) {
    const c = run(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify('file://' + S + p)}); process.exit(0)`], { cwd: S });
    if (!c.ok) stop(`${p}: the new set does not load together\n${c.why}`);
    console.log(`loads   ${p}`);
  }
  // The job wrappers start working when loaded, so only their imports from the changed files are compared.
  if (group === 'D') for (const p of LOAD.D) {
    const dir = path.dirname(S + p), name = path.basename(p);
    for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.mjs'))) {
      const text = fs.readFileSync(path.join(dir, n), 'utf8');
      for (const [, list] of text.matchAll(new RegExp(`^import\\s*\\{([^}]*)\\}\\s*from\\s*["']\\./${name.replaceAll('.', '\\.')}["']`, 'gm'))) {
        const names = list.split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean);
        const c = run(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify('file://' + S + p)}); const gone = ${JSON.stringify(names)}.filter((x) => !(x in m)); if (gone.length) { console.error(gone.join(', ')); process.exit(1); } process.exit(0)`], { cwd: S });
        if (!c.ok) stop(`${n} needs something ${name} does not have: ${c.why}`);
        console.log(`imports ${n} from ${name}`);
      }
    }
  }
}

function previewOffered() {
  const root = R + (process.env.PAPERCLIP_RUNTIME_DIR || '/home/paperclip/.paperclip/runtime') + '/node_modules/@paperclipai/server/dist/routes/issue-tree-control.js';
  let text = '';
  try { text = fs.readFileSync(root, 'utf8'); } catch { /* refused below */ }
  if (!text.includes('router.post("/issues/:id/tree-control/preview"')) stop('the installed Paperclip does not offer POST /tree-control/preview; without it every whole-tree cancel is refused');
  console.log('ok      Paperclip offers POST /tree-control/preview');
}

// Prints the shape of each expiry, never a value, a key or a key's name.
function keyExpiry(next) {
  const env = fs.existsSync(`${R}/etc/paperclip/cloud-worker.env`) ? fs.readFileSync(`${R}/etc/paperclip/cloud-worker.env`, 'utf8') : '';
  const file = (/^\s*HERMES_CALLER_KEY_FILE=(.*)$/m.exec(env)?.[1] || '').trim().replace(/^["']|["']$/g, '') || '/run/paperclip-secrets/hermes-caller.key';
  let ring;
  try { ring = JSON.parse(fs.readFileSync(R + file, 'utf8')); } catch { stop('the dispatch key file cannot be read as JSON, so its expiry format is not checked'); }
  ring = ring?.keys && typeof ring.keys === 'object' ? ring.keys : ring;
  const src = /function parseExpiryEpochSec\(value\) \{[\s\S]*?\n\}/.exec(next)?.[0];
  if (!src) stop('the expiry reader is not in the new dispatch file');
  const parse = new Function(`${src}; return parseExpiryEpochSec;`)();
  const now = Date.now(), before = new Set(), after = new Set();
  Object.values(ring || {}).forEach((e, i) => {
    if (!e || typeof e !== 'object' || e.active === false) return;
    const who = (Array.isArray(e.allowed_senders) ? e.allowed_senders : e.sender ? [e.sender] : []).map((s) => String(s).toLowerCase());
    const x = e.expires_at, none = x == null, sec = none ? NaN : parse(x);
    const shape = none ? 'none' : `${typeof x} ${String(x).slice(0, 40).replace(/\d/g, '9').replace(/[A-SU-Ya-z]/g, 'a')}`;
    const good = none || (Number.isFinite(sec) && now < sec * 1000);
    console.log(`key ${i + 1}   expiry ${shape}: ${none ? 'accepted (never expires)' : !Number.isFinite(sec) ? 'NOT READABLE' : good ? 'accepted' : 'EXPIRED'}`);
    for (const s of who) { if (none || !(Math.floor(now / 1000) >= Number(x))) before.add(s); if (good) after.add(s); }
  });
  if (!before.size) stop('no working dispatch key was found, so the expiry format is not proven');
  if ([...before].some((s) => !after.has(s))) stop('a sender whose dispatch key works today would have none after this change; fix the expiry first');
}

function plan() {
  const rows = [], bad = [];
  for (const [p, files] of GROUPS[group]) {
    try {
      const { buf, st } = readLive(p);
      const text = buf.toString('utf8'), old = sha(buf);
      if (!Buffer.from(text, 'utf8').equals(buf)) stop(`${p} is not plain UTF-8 text`);
      let out = null, why = [];
      for (const f of files) {
        const r = patched(text, hunksOf(f));
        if (r.text !== undefined) { out = { text: r.text, f }; break; }
        why.push(`${f}: ${r.bad}`);
      }
      const done = HAS_CHANGE[old] ? HAS_CHANGE[old] : hunksOf(files[0]) && already(text, hunksOf(files[0])) ? 'every change present' : '';
      if (done) { console.log(`has it  ${p} ${short(old)} (${done}); left alone`); rows.push({ p, st, old, buf, next: text, same: true }); continue; }
      if (ONLY_FROM[p] && old !== ONLY_FROM[p]) stop(`${p} ${short(old)} is not the text this change was made for (${short(ONLY_FROM[p])})`);
      if (!out) stop(`${p} ${short(old)} has unknown differences\n        ${why.join('\n        ')}`);
      const row = { p, st, old, buf, next: out.text, want: sha(out.text) };
      rows.push(row);
      console.log(`fits    ${p} ${short(old)} -> ${short(row.want)}${files.length > 1 ? ` using ${out.f}` : ''}`);
      if (out.f.startsWith('paperclip-guard-proxy.mjs.live-')) console.log('        NOTE: the live-only rule (20 s for reads, 10 s for other lookups) becomes the approved 20 s for all lookups');
    } catch (e) { if (!(e instanceof Stop)) throw e; bad.push(e.message); console.log(`REFUSED ${e.message}`); }
  }
  if (bad.length) stop(`${bad.length} file(s) refused; nothing was written`);
  stage(rows);
  if (group === 'A') previewOffered();
  if (group === 'B') keyExpiry(rows.find((r) => r.p.endsWith('dispatch-cloud.mjs')).next);
  return rows.filter((r) => !r.same);
}

function place(p, data, st) {
  const tmp = `${R + p}.kit-tmp.${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, data); fs.fchownSync(fd, st.uid, st.gid); fs.fchmodSync(fd, st.mode & 0o7777); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, R + p);
  } finally { fs.rmSync(tmp, { force: true }); }
}
const now = (p) => { try { return sha(readLive(p).buf); } catch { return 'unreadable'; } };

function putBack(dir, files) {
  let ok = true;
  for (const f of [...files].reverse()) {
    try {
      if (now(f.path) !== f.before) place(f.path, fs.readFileSync(path.join(dir, f.copy)), f);
      if (now(f.path) !== f.before) throw new Error('hash differs');
      console.log(`restored ${f.path} ${short(f.before)}`);
    } catch (e) { ok = false; console.error(`COULD NOT RESTORE ${f.path}: copy ${path.join(dir, f.copy)} back by hand (${e.message})`); }
  }
  return ok;
}

function apply() {
  if (fs.existsSync(`${R}/var/lib/paperclip-control/ESTOP`) || fs.existsSync(`${R}/var/lib/paperclip-control/ESTOP.releasing`)) stop('the emergency stop is on; nothing was written');
  const rows = plan();
  if (!rows.length) { console.log('NOTHING TO DO: this group is already in'); return; }
  const dir = path.join(STORE, `${group}-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}-${process.pid}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  const files = rows.map((r, i) => ({ path: r.p, copy: `${i}-${path.basename(r.p)}`, before: r.old, after: r.want, mode: r.st.mode & 0o7777, uid: r.st.uid, gid: r.st.gid }));
  rows.forEach((r, i) => { const c = path.join(dir, files[i].copy); fs.writeFileSync(c, r.buf); if (sha(fs.readFileSync(c)) !== r.old) stop('a backup did not copy; nothing was written'); });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ group, files }, null, 1));
  console.log(`backup  ${dir}`);
  for (const r of rows) if (now(r.p) !== r.old) stop(`${r.p} changed while this ran; nothing was written`);
  try {
    for (const r of rows) {
      place(r.p, r.next, r.st);
      if (now(r.p) !== r.want) throw new Error(`${r.p}: hash differs after writing`);
      console.log(`wrote   ${r.p} ${short(r.want)}`);
    }
  } catch (e) {
    console.error(`${e.message}; putting every file back`);
    const ok = putBack(dir, files);
    fs.renameSync(dir, `${dir}.failed`);
    stop(ok ? 'install failed; the live files are as before' : `install failed and the undo is INCOMPLETE; backup in ${dir}.failed`);
  }
  console.log(`INSTALLED ${group}. Nothing was restarted. Next: ${RESTART[group]}\nUndo: sudo bash ${KIT}/install.sh undo ${group}`);
}

function undo() {
  const dirs = fs.readdirSync(STORE).filter((n) => /^[ABCDE]-\d{8}T\d{6}Z-\d+$/.test(n) && n.startsWith(`${group}-`) && fs.existsSync(path.join(STORE, n, 'manifest.json'))).sort();
  if (!dirs.length) stop(`no backup of ${group} to put back`);
  const dir = path.join(STORE, dirs.at(-1));
  const { files } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const known = new Set(GROUPS[group].map(([p]) => p));
  for (const f of files) {   // all or nothing
    if (!known.has(f.path)) stop('the manifest names an unexpected file');
    if (sha(fs.readFileSync(path.join(dir, f.copy))) !== f.before) stop(`the backup of ${f.path} has changed`);
    const h = now(f.path);
    if (h !== f.after && h !== f.before) stop(`${f.path} is ${short(h)}, changed after this install; nothing undone. If a later group of this kit did it, undo that group first`);
  }
  if (!putBack(dir, files)) stop('the undo did not finish');
  fs.renameSync(dir, `${dir}.undone`);
  console.log(`UNDONE ${group}. Nothing was restarted. Next: ${RESTART[group]}`);
}

try {
  if (mode === 'check') { const n = plan().length; console.log(`CHECK PASSED ${group}: ${n} file(s) would change; nothing was written`); }
  else if (mode === 'apply') apply(); else undo();
} catch (e) { console.error(`STOP: ${e instanceof Stop ? e.message : e.stack}`); process.exit(1); }
JS
NODE="$(command -v node || true)"; [ -n "$NODE" ] || { echo "STOP: node not found" >&2; exit 1; }
"$NODE" "$WORK/kit.mjs" "$1" "$2" "$R" "$KIT" "$STORE" "$WORK"
