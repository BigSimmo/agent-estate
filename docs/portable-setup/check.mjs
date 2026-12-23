// JOSA-1123: offline check that a setup rebuilds from the files in manifest.json alone.
// Usage: node docs/portable-setup/check.mjs [setup-folder]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A quoted or bare reference to a place that exists only on some machines.
const MACHINE_PATH = /(?<![\w.])(?:[A-Za-z]:[\\/]|\/(?:home|Users|root|opt|etc|var|mnt|srv|usr)\/|~\/)|%[A-Z_]+%|\$\{?HOME\b/;
const ENV_USE = /process\.env(?:\.([A-Za-z_]\w*)|\[\s*['"]([^'"]+)['"]\s*\])/g;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

const safe = path => typeof path === 'string' && !/[\\:]/.test(path) && !posix.isAbsolute(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

function scan(path, text, manifest, listed) {
  const problems = [];
  if (MACHINE_PATH.test(text)) problems.push(`machine path in ${path}: ${text.match(MACHINE_PATH)[0]}`);
  for (const [, dot, bracket] of text.matchAll(ENV_USE)) {
    const name = dot ?? bracket;
    if (!Object.hasOwn(manifest.env ?? {}, name)) problems.push(`undeclared environment variable: ${name} in ${path}`);
  }
  for (const [, spec] of text.matchAll(IMPORT)) {
    if (spec.startsWith('node:')) continue;
    if (spec.startsWith('.') && listed.has(posix.join(posix.dirname(path), spec))) continue;
    problems.push(`undeclared import: ${spec} in ${path}`);
  }
  return problems;
}

// Loaded before the entry, so a setup that reaches the network fails instead of passing as files-only.
const NO_NETWORK = join(dirname(fileURLToPath(import.meta.url)), 'no-network.mjs');

function start(target, manifest) {
  const flag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  const env = { ...manifest.env };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  // Node's permission model limits reads to the rebuilt folder, so a path built at run time is caught too.
  // It does not limit networking, so no-network.mjs blocks that before the entry runs.
  const run = spawnSync(process.execPath, [flag, `--allow-fs-read=${target}${sep}*`, `--allow-fs-read=${NO_NETWORK}`,
    '--import', pathToFileURL(NO_NETWORK).href, join(target, manifest.entry)],
    { cwd: target, env, encoding: 'utf8', timeout: 30_000 });
  if (run.status === 0 && /^READY\b/m.test(run.stdout)) return [];
  return [`rebuilt setup did not start: ${manifest.entry}\n${run.stderr || run.stdout || run.error?.message || ''}`];
}

/** Returns a list of problems. An empty list is a pass. */
export function check(source) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
  } catch (error) {
    return [`cannot read manifest.json: ${error.message}`];
  }
  if (manifest.schema !== 'portable-setup/v1' || !Array.isArray(manifest.files) || !manifest.files.length) {
    return ['manifest.json needs schema portable-setup/v1 and a list of files'];
  }
  const listed = new Set(manifest.files.map(file => file.path));
  if (!listed.has(manifest.entry)) return [`entry is not a listed file: ${manifest.entry}`];

  const root = realpathSync(source);
  const target = realpathSync(mkdtempSync(join(tmpdir(), 'portable-setup-')));
  const problems = [];
  try {
    for (const { path, sha256 } of manifest.files) {
      if (!safe(path)) { problems.push(`unsafe path: ${path}`); continue; }
      const from = resolve(root, path);
      let bytes;
      try {
        if (!lstatSync(from).isFile() || realpathSync(from) !== from) { problems.push(`not a plain file: ${path}`); continue; }
        bytes = readFileSync(from);
      } catch {
        problems.push(`missing file: ${path}`);
        continue;
      }
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) { problems.push(`altered file: ${path}`); continue; }
      problems.push(...scan(path, bytes.toString('utf8'), manifest, listed));
      mkdirSync(dirname(join(target, path)), { recursive: true });
      writeFileSync(join(target, path), bytes);
    }
    return problems.length ? problems : start(target, manifest);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const source = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
  const problems = check(source);
  if (problems.length) {
    console.error(`FAIL portable setup\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log('PASS portable setup: rebuilt from the listed files and started');
}
