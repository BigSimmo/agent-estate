// Finds every test in the repository by name and runs it, so a new test runs without being added to a list.
// A file that looks like a test but cannot run here is listed, with its reason, in exceptions.json.
// Usage: node tools/test-run/run-tests.mjs [--root <dir>] [--check]   (--check: only the list check, runs nothing)
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const root = path.resolve(args.includes('--root') ? args[args.indexOf('--root') + 1] : '.');
const TIMEOUT_MS = Number(process.env.TEST_RUN_TIMEOUT_MS) || 180_000;
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

const CODE = /\.(mjs|js|cjs|ts|py|sh|ps1|cs)$/i;
// Anything that looks like a test by its name or folder. Wider than what can be run, on purpose.
const looksLikeTest = file => CODE.test(file) &&
  (/(^|[-_.])(tests?|e2e|spec)([-_.]|$)/i.test(path.posix.basename(file)) || /(^|\/)(tests?|__tests__)\//i.test(file));
const runnable = file => /\.test\.(mjs|js|cjs)$/.test(file) || /(^|\/)test[-_][^/]*\.(mjs|js|cjs|py|sh)$/.test(file);

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const listFile = path.join(root, 'tools/test-run/exceptions.json');
const list = existsSync(listFile) ? JSON.parse(readFileSync(listFile, 'utf8')) : { exceptions: [] };
const problems = [];
const exceptions = new Map();
for (const entry of list.exceptions) {
  if (!entry.reason?.trim()) problems.push(`${entry.file}: listed without a reason`);
  if (!files.includes(entry.file)) problems.push(`${entry.file}: listed but no longer in the repository; remove the line`);
  exceptions.set(entry.file, entry);
}
for (const file of list.startFirst ?? []) {
  if (!files.includes(file)) problems.push(`${file}: listed in startFirst but no longer in the repository; remove the line`);
}
for (const file of files.filter(looksLikeTest)) {
  if (!runnable(file) && !exceptions.has(file)) {
    problems.push(`${file}: looks like a test but is not run. Name it *.test.mjs or test_*.py (or test-*.mjs/.sh), or add it to tools/test-run/exceptions.json with a reason`);
  }
}
// An exception with "skipTest" still runs the file and only skips the named test.
const wanted = files.filter(file => runnable(file) && (!exceptions.has(file) || exceptions.get(file).skipTest));

function command(file) {
  if (file.endsWith('.sh')) return ['bash', [file]];
  if (!file.endsWith('.py')) {
    const skip = exceptions.get(file)?.skipTest;
    return [process.execPath, ['--test', ...(skip ? [`--test-skip-pattern=${skip}`] : []), file]];
  }
  const source = readFileSync(path.join(root, file), 'utf8');
  const flags = ['-B', ...(list.pythonFlags?.[file] ?? [])];
  const hasMain = source.includes('__main__');
  // A unittest file with no main block runs nothing when started directly.
  if (!hasMain && source.includes('TestCase')) {
    return [PYTHON, [...flags, '-m', 'unittest', 'discover', '-s', path.posix.dirname(file), '-p', path.posix.basename(file)]];
  }
  if (!hasMain && /^(async )?def test_/m.test(source)) return null;
  return [PYTHON, [...flags, file]];
}

function run(file) {
  const cmd = command(file);
  if (!cmd) return Promise.resolve({ file, ok: false, seconds: 0, output: 'Nothing would run: add a unittest main block or a TestCase.' });
  const env = { ...process.env };
  for (const name of ['GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_STEP_SUMMARY', 'NODE_TEST_CONTEXT']) delete env[name];
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(cmd[0], cmd[1], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const chunks = [];
    const stop = () => { try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, TIMEOUT_MS);
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => chunks.push(chunk));
    const done = (code, extra = '') => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString('utf8') + extra;
      const empty = file.endsWith('.py') && /^Ran 0 tests/m.test(output);
      resolve({ file, ok: code === 0 && !timedOut && !empty, seconds: (Date.now() - started) / 1000,
        output: output + (timedOut ? `\nTimed out after ${TIMEOUT_MS / 1000}s.` : '') + (empty ? '\nNo tests ran.' : '') });
    };
    child.on('error', error => done(1, String(error)));
    // "exit", not "close": a helper a test leaves running must not hold the whole run open.
    child.on('exit', code => { setTimeout(() => { stop(); done(code); }, 200); });
  });
}

let failed = [];
if (!args.includes('--check')) {
  // The slowest files start first, so none of them is left running alone at the end. Most of their time is waiting, not
  // work, so twice as many files as cores run at once.
  const first = list.startFirst ?? [];
  const queue = [...first.filter(file => wanted.includes(file)), ...wanted.filter(file => !first.includes(file))];
  const workers = Math.max(2, os.availableParallelism() * 2);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (queue.length) {
      const result = await run(queue.shift());
      console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.seconds.toFixed(1).padStart(6)}s ${result.file}`);
      if (!result.ok) failed.push(result);
    }
  }));
}
for (const result of failed) {
  console.log(`\n===== ${result.file}\n${result.output.split('\n').slice(-80).join('\n')}`);
}
console.log(`\n${args.includes('--check') ? 0 : wanted.length} test files run, ${failed.length} failed, ${exceptions.size} listed exceptions.`);
for (const entry of exceptions.values()) console.log(`  not run${entry.skipTest ? ' (one test)' : ''}: ${entry.file} - ${entry.reason}`);
for (const problem of problems) console.log(`PROBLEM ${problem}`);
process.exitCode = failed.length || problems.length ? 1 : 0;
