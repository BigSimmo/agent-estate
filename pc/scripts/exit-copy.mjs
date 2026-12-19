import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Yearly exit-copy. Dry-run by default. Never deletes, moves or overwrites.
const run = promisify(execFile);
// All-dot names ('.', '..') would escape the service folder, so they become '_'.
const sanitise = name => { const s = String(name).replace(/[^A-Za-z0-9._-]/g, '_'); return /^\.*$/.test(s) ? '_' : s; };
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const present = async path => lstat(path).then(() => true, () => false);

export function parseArgs(argv, env = {}) {
  const opts = { apply: false, config: undefined, driveRoot: env.EXIT_COPY_DRIVE_ROOT, year: new Date().getFullYear(), exportTimeoutMs: 10 * 60 * 1000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--config') opts.config = argv[++i];
    else if (arg === '--drive-root') opts.driveRoot = argv[++i];
    else if (arg === '--year') opts.year = Number(argv[++i]);
    else if (arg === '--export-timeout-ms') opts.exportTimeoutMs = Number(argv[++i]);
    else throw new Error('Unknown argument: ' + arg);
  }
  if (!opts.config) throw new Error('--config is required');
  if (!opts.driveRoot) throw new Error('--drive-root or EXIT_COPY_DRIVE_ROOT is required');
  if (!Number.isInteger(opts.year) || opts.year < 1970 || opts.year > 9999) throw new Error('Invalid --year');
  if (!Number.isInteger(opts.exportTimeoutMs) || opts.exportTimeoutMs < 1) throw new Error('Invalid --export-timeout-ms');
  return opts;
}

async function listFiles(dir, rel = '') {
  const files = [];
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
    const next = join(rel, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(dir, next));
    else if (entry.isFile()) files.push({ rel: next, bytes: (await lstat(join(dir, next))).size });
    else files.push({ rel: next, unsupported: true, bytes: 0 });
  }
  return files;
}

// Expands a source into [{from, to, bytes}] file pairs (from is null for commands).
async function expand(source, destDir) {
  if (source.kind === 'command') {
    return [{ from: null, to: join(destDir, sanitise(source.name) + '.export'), bytes: null }];
  }
  const path = resolve(source.path);
  const info = await lstat(path);
  if (info.isFile()) return [{ from: path, to: join(destDir, basename(path)), bytes: info.size }];
  if (info.isDirectory()) {
    return (await listFiles(path)).map(f => ({ from: join(path, f.rel), to: join(destDir, f.rel), bytes: f.bytes, unsupported: f.unsupported }));
  }
  return [{ from: path, to: join(destDir, basename(path)), bytes: 0, unsupported: true }];
}

export async function plan(config, { driveRoot, year }) {
  const items = [];
  for (const source of config.sources ?? []) {
    const destDir = join(driveRoot, 'Exit copies', String(year), sanitise(source.name));
    const entry = { name: source.name, kind: source.kind, // Only the command's program name is shown, never its arguments (they may carry a token).
      source: source.kind === 'command' ? basename(String(source.command?.[0] ?? '')) : source.path, destination: destDir, bytes: 0, exists: false, pairs: [], error: undefined };
    try {
      entry.pairs = await expand(source, destDir);
      entry.bytes = source.kind === 'command' ? null : entry.pairs.reduce((n, p) => n + p.bytes, 0);
      entry.exists = (await Promise.all(entry.pairs.map(p => present(p.to)))).some(Boolean);
      if (source.kind !== 'folder' && entry.pairs.length === 1) entry.destination = entry.pairs[0].to;
    } catch (err) {
      entry.error = 'source unreadable: ' + (err.code ?? err.message);
    }
    items.push(entry);
  }
  return items;
}

async function applyItem(source, item, exportTimeoutMs) {
  if (item.error) return { name: item.name, ok: false, files: 0, bytes: 0, reason: item.error };
  if (item.exists) return { name: item.name, ok: false, files: 0, bytes: 0, reason: 'exists' };
  if (item.pairs.some(p => p.unsupported)) return { name: item.name, ok: false, files: 0, bytes: 0, reason: 'unsupported entry (not a regular file)' };
  let files = 0;
  let bytes = 0;
  try {
    for (const pair of item.pairs) {
      await mkdir(dirname(pair.to), { recursive: true });
      let sourceHash;
      if (source.kind === 'command') {
        const [file, ...args] = source.command;
        const { stdout } = await run(file, args, { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, timeout: exportTimeoutMs, killSignal: 'SIGKILL' });
        sourceHash = createHash('sha256').update(stdout).digest('hex');
        await writeFile(pair.to, stdout, { flag: 'wx' });
      } else {
        sourceHash = await sha256(pair.from);
        await copyFile(pair.from, pair.to, constants.COPYFILE_EXCL);
      }
      if (await sha256(pair.to) !== sourceHash) {
        return { name: item.name, ok: false, files, bytes, reason: 'hash mismatch: ' + pair.to };
      }
      files++;
      bytes += (await lstat(pair.to)).size;
    }
  } catch (err) {
    const reason = err.code === 'EEXIST' ? 'exists' : err.killed ? 'export timed out' : 'error: ' + (err.code ?? err.message);
    return { name: item.name, ok: false, files, bytes, reason };
  }
  return { name: item.name, ok: true, files, bytes };
}

export async function main(argv, env = process.env, write = s => process.stdout.write(s)) {
  let opts;
  let config;
  try {
    opts = parseArgs(argv, env);
    config = JSON.parse(await readFile(opts.config, 'utf8'));
    if (!Array.isArray(config.sources)) throw new Error('config needs a "sources" array');
  } catch (err) {
    write(JSON.stringify({ error: err.message }) + '\n');
    return 2;
  }
  const items = await plan(config, opts);
  if (!opts.apply) {
    write(JSON.stringify({
      mode: 'dry-run', year: opts.year, driveRoot: opts.driveRoot,
      items: items.map(({ name, kind, source, destination, bytes, exists, error }) => ({ name, kind, source, destination, bytes, exists, ...(error && { error }) })),
    }, null, 2) + '\n');
    return 0;
  }
  const results = [];
  for (const [i, item] of items.entries()) results.push(await applyItem(config.sources[i], item, opts.exportTimeoutMs));
  const ok = results.every(r => r.ok);
  write(JSON.stringify({ mode: 'apply', ok, items: results }, null, 2) + '\n');
  return ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
