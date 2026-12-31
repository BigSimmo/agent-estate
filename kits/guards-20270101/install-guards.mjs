// Installs the two guard changes josh approved (1 Jan 2027, 1:05 am Perth) on the PC. Three files only.
//   node install-guards.mjs            test, back up, install, prove; puts the old files back if anything fails
//   node install-guards.mjs --undo     put the old files back
//   node install-guards.mjs --check    test only, install nothing
import { createHash } from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.GUARD_KIT_ROOT || 'C:\\Users\\joshs\\ai-rules';
const backup = path.join(here, 'backup');
const TESTS_FROM = 'e845fd90fa04ed8dae9174121c3a86ea9ae72515';
const FILES = {
  'hardstops.py': { from: 'e845fd90fa04ed8dae9174121c3a86ea9ae72515', old: 'e6826ac72edbd889c909e9fcf4f3a1c52313d56b51f068f9a8a2e76014a7ea81', new: '40123cf065bc87aca6ca2a844388c08ea5274825be486e6e3edf53f23043dc03' },
  'hardstops.mjs': { from: 'a0dd39f1', old: '1390945b80bfbeb04b4070a70d7c41890b68253345b02716584e3b9283a9c9d2', new: '71adce847ac509ec17d2a7de9061027555783c439af3ca369a06c9260d56e81b' },
  'protect-ward-flow.mjs': { from: 'e845fd90fa04ed8dae9174121c3a86ea9ae72515', old: 'a02f0d3a5827c83551a6fe5949e148f1d10c2918912b4bb1ed16036cd12e46c7', new: '2aadf44ffdc2f75d789fa22de65ff5e22b417b16167c9ef08eee6af8d3d5e37a' },
};
const TESTS = ['test-hardstops.mjs', 'test-estop-expiry.mjs', 'test-guard-strip-r2-20261219.mjs', 'test-shared-safeguards.mjs', 'test-hardstops.py'];
const PY = process.env.GUARD_KIT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const sha = b => createHash('sha256').update(b).digest('hex');
const hashOf = f => sha(fs.readFileSync(f));
const live = n => path.join(root, n);
const git = (...a) => execFileSync('git', ['-C', root, ...a], { maxBuffer: 1 << 28 });
class Stop extends Error {}
const need = (ok, why) => { if (!ok) throw new Stop(why); };
const say = s => console.log(s);
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Windows can refuse a swap for a moment while another program has the file open.
function rename(from, to) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; } catch (e) { if (i >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; wait(250); }
  }
}
const trueState = () => Object.entries(FILES).map(([n, f]) => { let h; try { h = hashOf(live(n)); } catch { h = ''; } return `${n}: ${h === f.old ? 'old' : h === f.new ? 'new' : 'UNKNOWN'}`; });

function swapAll(source, want) {
  const staged = [];
  try {
    for (const n of Object.keys(FILES)) {
      const tmp = live(`${n}.guardkit-${process.pid}`);
      fs.writeFileSync(tmp, source(n), { flag: 'wx' });
      staged.push([tmp, n]);
      need(hashOf(tmp) === FILES[n][want], `staged copy of ${n} is wrong`);
    }
    for (const [tmp, n] of staged) rename(tmp, live(n));
  } finally {
    for (const [tmp] of staged) { try { fs.rmSync(tmp, { force: true }); } catch {} }
  }
  for (const n of Object.keys(FILES)) need(hashOf(live(n)) === FILES[n][want], `${n} is wrong after copying`);
}
function undo() {
  for (const n of Object.keys(FILES)) {
    need(hashOf(path.join(backup, n)) === FILES[n].old, `the backup of ${n} isn't the expected one; nothing changed`);
    need([FILES[n].old, FILES[n].new].includes(hashOf(live(n))), `${n} was changed by someone else since; nothing changed`);
  }
  // Try every file that isn't already old, even after one fails, then say what is really there.
  for (const n of Object.keys(FILES)) {
    if (hashOf(live(n)) === FILES[n].old) continue;
    const tmp = live(`${n}.guardkit-${process.pid}`);
    try { fs.writeFileSync(tmp, fs.readFileSync(path.join(backup, n)), { flag: 'wx' }); rename(tmp, live(n)); } catch {} finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  }
  const state = trueState();
  need(state.every(x => x.endsWith(': old')), `NOT ALL PUT BACK (${state.join(', ')}). Run again: node install-guards.mjs --undo`);
}

function buildTestCopy(dir, which, fresh) {
  fs.mkdirSync(dir, { recursive: true });
  const tar = `${dir}.tar`;
  fs.writeFileSync(tar, git('archive', '--format=tar', TESTS_FROM));
  execFileSync('tar', ['-xf', path.basename(tar), '-C', path.basename(dir)], { cwd: path.dirname(dir) });
  // Use this PC's own versions of the neighbouring guard files, not the newer ones in the archive.
  for (const n of fs.readdirSync(root)) {
    if (!/\.(mjs|py|json)$/.test(n) || /^test[-_]/.test(n) || n.includes('.guardkit-')) continue;
    fs.copyFileSync(live(n), path.join(dir, n));
  }
  for (const n of Object.keys(FILES)) {
    if (which === 'new') fs.writeFileSync(path.join(dir, n), fresh[n]);
    need(hashOf(path.join(dir, n)) === FILES[n][which], `test copy of ${n} is wrong`);
  }
}
function failures(dir, test) {
  const py = test.endsWith('.py');
  // A pretend home, so the tests' made-up refusals never reach the real guard logs.
  const home = path.join(path.dirname(dir), 'home'); fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, PYTHONDONTWRITEBYTECODE: '1' };
  const r = spawnSync(py ? PY : process.execPath, py ? [test, '-v'] : ['--test-reporter=tap', test], { cwd: dir, env, encoding: 'utf8', timeout: 240_000, windowsHide: true });
  need(!r.error, `${test} could not run (${r.error?.code})`);
  const out = `${r.stdout}\n${r.stderr}`;
  const names = [...out.matchAll(py ? /^(?:FAIL|ERROR): (.+)$/gm : /^\s*not ok \d+ - (.+)$/gm)].map(m => m[1].trim());
  const ran = py ? Number(/^Ran (\d+) tests?/m.exec(out)?.[1] ?? 0) : (out.match(/^\s*(?:not )?ok \d+ - /gm) ?? []).length;
  if (r.status !== 0 && !names.length) names.push(`(ended with code ${r.status} before naming a test)`);
  return { ran, names: new Set(names) };
}
function compareTests(tmp) {
  for (const t of TESTS) {
    const before = failures(path.join(tmp, 'old'), t), after = failures(path.join(tmp, 'new'), t);
    need(after.ran > 0 && after.ran >= before.ran, `${t}: fewer tests ran with the new files (${before.ran}, then ${after.ran})`);
    const worse = [...after.names].filter(n => !before.names.has(n));
    need(!worse.length, `${t}: newly failing: ${worse.join('; ')}`);
    say(`  ${t}: ${after.ran} ran, no new failures${after.names.size ? ` (${after.names.size} already failed with the old files)` : ''}`);
  }
}

// Text is only handed to the decision functions. Nothing harmful is ever run.
const PROOF = `
import { pathToFileURL } from 'node:url'; import path from 'node:path';
const [dir, stops] = process.argv.slice(2);
const g = await import(pathToFileURL(path.join(dir, 'protect-ward-flow.mjs')));
const h = await import(pathToFileURL(path.join(dir, 'hardstops.mjs')));
const ask = c => g.protectDecision(JSON.stringify({ tool_name: 'PowerShell', cwd: 'C:/synthetic/ward', tool_input: { command: c } }));
const active = path.join(stops, 'active', 'ESTOP'), clear = path.join(stops, 'clear', 'ESTOP');
const out = {
  harmless: !ask('Get-Date'),
  ordinaryPipe: !ask("'one two' | Select-String one"),
  pipedDelete: !!ask("echo 'Remove-Item -Recurse -Force D:/secrets' | iex"),
  stopGuard: !!g.estopDecision({ tool_name: 'Write', tool_input: { file_path: 'x.txt', content: 'x' } }, { estopPath: active, stateDir: path.join(stops, 'active'), edgeCachePath: path.join(stops, 'active', 'none.json') }),
  clearGuard: !g.estopDecision({ tool_name: 'Write', tool_input: { file_path: 'x.txt', content: 'x' } }, { estopPath: clear, stateDir: path.join(stops, 'clear'), edgeCachePath: path.join(stops, 'clear', 'none.json') }),
  stopHard: h.checkEstop({ estopPath: active }).blocked === true,
  clearHard: h.checkEstop({ estopPath: clear }).blocked === false,
};
console.log(JSON.stringify(out));
`;
const PROOF_PY = `
import json, sys, pathlib
sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import hardstops as h
s = pathlib.Path(sys.argv[2])
print(json.dumps({"stopPython": h.check_estop(s/"active"/"ESTOP")["blocked"] is True, "clearPython": h.check_estop(s/"clear"/"ESTOP")["blocked"] is False}))
`;
function prove(dir, tmp) {
  const stops = path.join(tmp, 'stops');
  fs.mkdirSync(path.join(stops, 'active'), { recursive: true });
  fs.mkdirSync(path.join(stops, 'clear'), { recursive: true });
  fs.writeFileSync(path.join(stops, 'active', 'ESTOP'), 'made-up stop for a test');
  fs.writeFileSync(path.join(tmp, 'proof.mjs'), PROOF);
  fs.writeFileSync(path.join(tmp, 'proof.py'), PROOF_PY);
  const results = {};
  for (const [cmd, file] of [[process.execPath, 'proof.mjs'], [PY, 'proof.py']]) {
    const r = spawnSync(cmd, [path.join(tmp, file), dir, stops], { cwd: tmp, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    need(r.status === 0, `the proof couldn't run (${file}, code ${r.status})`);
    Object.assign(results, JSON.parse(r.stdout.trim().split('\n').pop()));
  }
  const bad = Object.entries(results).filter(([, ok]) => ok !== true).map(([k]) => k);
  need(Object.keys(results).length === 9 && !bad.length, `proof failed: ${bad.join(', ') || 'missing results'}`);
}

function main(mode) {
  if (mode === '--undo') { undo(); say('DONE: the old guard files are back.'); return; }
  need(mode === undefined || mode === '--check', 'unknown option; nothing changed');
  const now = Object.fromEntries(Object.keys(FILES).map(n => [n, hashOf(live(n))]));
  if (Object.keys(FILES).every(n => now[n] === FILES[n].new)) { say('ALREADY INSTALLED: nothing to do.'); return; }
  for (const n of Object.keys(FILES)) need(now[n] === FILES[n].old, `${n} has changed since the review; nothing changed`);
  const fresh = Object.fromEntries(Object.entries(FILES).map(([n, f]) => [n, git('show', `${f.from}:${n}`)]));
  for (const n of Object.keys(FILES)) need(sha(fresh[n]) === FILES[n].new, `the new ${n} isn't the reviewed one; nothing changed`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guardkit-'));
  try {
    say('1 of 4: testing on copies (a few minutes)');
    buildTestCopy(path.join(tmp, 'old'), 'old'); buildTestCopy(path.join(tmp, 'new'), 'new', fresh);
    compareTests(tmp);
    prove(path.join(tmp, 'new'), tmp);
    if (mode === '--check') { say('CHECK PASSED: nothing was installed.'); return; }
    say('2 of 4: backing up');
    fs.mkdirSync(backup, { recursive: true });
    for (const n of Object.keys(FILES)) {
      const b = path.join(backup, n);
      if (!fs.existsSync(b)) fs.copyFileSync(live(n), b, fs.constants.COPYFILE_EXCL);
      need(hashOf(b) === FILES[n].old, `the backup of ${n} is wrong; nothing changed`);
      need(hashOf(live(n)) === FILES[n].old, `${n} changed during the test; nothing changed`);
    }
    say('3 of 4: installing');
    try {
      swapAll(n => fresh[n], 'new');
      say('4 of 4: proving the installed guards');
      prove(root, tmp);
    } catch (e) {
      try { undo(); } catch (u) { throw new Stop(`${e.message}. ${u.message}`); }
      throw new Stop(`${e.message}. The old guard files are back.`);
    }
    say('DONE: the new guards are installed and passed. To go back: node install-guards.mjs --undo');
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { say(`(Note only: a temporary folder was left behind at ${tmp})`); } }
}
try { main(process.argv[2]); } catch (e) { say(`STOPPED: ${e instanceof Stop ? e.message : `${e.code ?? e.name}: ${e.message}`}`); process.exitCode = 1; }
