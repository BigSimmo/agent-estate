import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Yearly exit-copy. Dry-run by default. Never deletes, moves or overwrites.
const run = promisify(execFile);
const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';
const DIR_OPEN = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
const DIR_OPEN_NOFOLLOW = DIR_OPEN | (constants.O_NOFOLLOW ?? 0);
// All-dot names ('.', '..') would escape the service folder, so they become '_'.
const sanitise = name => { const s = String(name).replace(/[^A-Za-z0-9._-]/g, '_'); return /^\.*$/.test(s) ? '_' : s; };

function sysPath(p) {
  const abs = resolve(p);
  if (!isWin) return abs;
  if (abs.startsWith('\\\\?\\')) return abs;
  if (abs.startsWith('\\\\')) return '\\\\?\\UNC\\' + abs.slice(2);
  return '\\\\?\\' + abs;
}

function posixRel(rel) {
  return String(rel).split(/[\\/]/).filter(Boolean).join('/');
}

function globToRegExp(glob) {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if ('+.^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp(re + '$');
}

function matchGlob(pattern, posixPath) {
  const pat = String(pattern).replaceAll('\\', '/');
  const rx = globToRegExp(pat);
  if (!pat.includes('/')) {
    const base = posixPath.split('/').pop() ?? posixPath;
    return rx.test(base) || rx.test(posixPath);
  }
  return rx.test(posixPath);
}

function isExcluded(rel, isDir, patterns) {
  if (!patterns?.length || !rel) return false;
  const p = posixRel(rel);
  for (const raw of patterns) {
    const pat = String(raw).replaceAll('\\', '/');
    if (matchGlob(pat, p)) return true;
    if (!isDir) continue;
    if (matchGlob(pat, p + '/')) return true;
    if (pat.endsWith('/**') && matchGlob(pat.slice(0, -3), p)) return true;
  }
  return false;
}

async function closeHandle(handle) {
  if (handle) await handle.close().catch(() => {});
}

const DIR_HANDLE_CACHE_MAX = 8;
const dirHandleCache = new Map();

function cachedDirHandle(absPath) {
  return dirHandleCache.get(resolve(absPath)) ?? null;
}

async function rememberDirHandle(absPath, handle) {
  const key = resolve(absPath);
  if (dirHandleCache.get(key) === handle) return;
  dirHandleCache.set(key, handle);
  while (dirHandleCache.size > DIR_HANDLE_CACHE_MAX) {
    const oldest = dirHandleCache.keys().next().value;
    if (oldest === key) break;
    const old = dirHandleCache.get(oldest);
    dirHandleCache.delete(oldest);
    await closeHandle(old);
  }
}

async function closeDirHandleCache() {
  for (const handle of dirHandleCache.values()) await closeHandle(handle);
  dirHandleCache.clear();
}

async function linuxOpenDir(absPath, { createDirs = false } = {}) {
  const resolved = resolve(absPath);
  const cached = cachedDirHandle(resolved);
  if (cached) return cached;
  const rest = [];
  let start = resolved;
  let handle = cachedDirHandle(start);
  while (!handle && start !== '/') {
    rest.push(basename(start));
    start = dirname(start);
    handle = cachedDirHandle(start);
  }
  let owned = false;
  if (!handle) {
    handle = await open('/', DIR_OPEN);
    owned = true;
  }
  try {
    for (const part of rest.reverse()) {
      const child = `/proc/self/fd/${handle.fd}/${part}`;
      let st;
      try {
        st = await lstat(child);
      } catch (err) {
        if (createDirs && err.code === 'ENOENT') {
          await mkdir(child);
          st = await lstat(child);
        } else throw err;
      }
      if (st.isSymbolicLink()) {
        const err = new Error('symlink');
        err.code = 'ELOOP';
        throw err;
      }
      if (!st.isDirectory()) {
        const err = new Error('not a directory');
        err.code = 'ENOTDIR';
        throw err;
      }
      const next = await open(child, DIR_OPEN_NOFOLLOW);
      if (owned) await closeHandle(handle);
      handle = next;
      owned = true;
    }
    return handle;
  } catch (err) {
    if (owned) await closeHandle(handle);
    throw err;
  }
}

async function linuxParent(absPath, opts) {
  const resolved = resolve(absPath);
  if (resolved === '/') return { handle: await linuxOpenDir('/'), name: '', child: '/' };
  const handle = await linuxOpenDir(dirname(resolved), opts);
  const name = basename(resolved);
  return { handle, name, child: `/proc/self/fd/${handle.fd}/${name}` };
}

async function withLinuxChild(path, opts, fn) {
  const loc = await linuxParent(path, opts);
  try {
    return await fn(loc.child);
  } finally {
    await closeHandle(loc.handle);
  }
}

async function lstatPath(path) {
  try {
    return await lstat(sysPath(path));
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    return withLinuxChild(path, undefined, child => lstat(child));
  }
}

async function readFilePath(path) {
  try {
    return await readFile(sysPath(path));
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    return withLinuxChild(path, undefined, child => readFile(child));
  }
}

async function mkdirPath(path) {
  try {
    await mkdir(sysPath(path), { recursive: true });
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    const parts = resolve(path).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      try {
        const st = await lstatPath(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          const bad = new Error('not a directory');
          bad.code = 'ENOTDIR';
          throw bad;
        }
      } catch (missing) {
        if (missing.code !== 'ENOENT') throw missing;
        await withLinuxChild(cur, { createDirs: true }, async child => {
          try { await mkdir(child); } catch (mkErr) { if (mkErr.code !== 'EEXIST') throw mkErr; }
        });
      }
    }
  }
}

async function writeFileExcl(path, data) {
  try {
    await writeFile(sysPath(path), data, { flag: 'wx' });
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    await mkdirPath(dirname(path));
    await withLinuxChild(path, undefined, child => writeFile(child, data, { flag: 'wx' }));
  }
}

async function copyFileExcl(from, to) {
  try {
    await copyFile(sysPath(from), sysPath(to), constants.COPYFILE_EXCL);
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    await writeFileExcl(to, await readFilePath(from));
  }
}

const sha256 = async path => createHash('sha256').update(await readFilePath(path)).digest('hex');
const present = async path => lstatPath(path).then(() => true, () => false);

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

function excludeList(source) {
  if (source.exclude == null) return [];
  if (!Array.isArray(source.exclude) || source.exclude.some(p => typeof p !== 'string')) {
    throw new Error('exclude must be an array of glob strings');
  }
  return source.exclude;
}

async function openDirHandle(absDir) {
  if (!isLinux) return null;
  const cached = cachedDirHandle(absDir);
  if (cached) return cached;
  let handle;
  try {
    handle = await open(sysPath(absDir), DIR_OPEN_NOFOLLOW);
  } catch (err) {
    if (err.code !== 'ENAMETOOLONG') throw err;
    handle = await linuxOpenDir(absDir);
  }
  await rememberDirHandle(absDir, handle);
  return handle;
}

// Iterative folder walk. Never follows symlinks or junctions. Depth uses a stack, not the call stack.
async function listFiles(dir, exclude = []) {
  const files = [];
  const unsupported = [];
  let excludedBytes = 0;
  const root = resolve(dir);
  // Keep only the directory being listed open. Pending children are opened when popped,
  // so a wide folder cannot exhaust the process file-descriptor limit.
  const stack = [{ abs: root, rel: '', excluded: false }];
  try {
    while (stack.length) {
      const cur = stack.pop();
      const handle = await openDirHandle(cur.abs);
      const listPath = handle ? `/proc/self/fd/${handle.fd}` : sysPath(cur.abs);
      const entries = await readdir(listPath, { withFileTypes: true });
      for (const entry of entries) {
        const nextRel = cur.rel ? join(cur.rel, entry.name) : entry.name;
        const childAbs = join(cur.abs, entry.name);
        const info = handle
          ? await lstat(`/proc/self/fd/${handle.fd}/${entry.name}`)
          : await lstatPath(childAbs);
        const excluded = cur.excluded || isExcluded(nextRel, info.isDirectory() && !info.isSymbolicLink(), exclude);
        if (info.isSymbolicLink()) {
          if (excluded) excludedBytes += info.size;
          else {
            files.push({ rel: nextRel, unsupported: true, bytes: 0 });
            unsupported.push(posixRel(nextRel));
          }
          continue;
        }
        if (info.isDirectory()) {
          stack.push({ abs: childAbs, rel: nextRel, excluded });
          continue;
        }
        if (info.isFile()) {
          if (excluded) excludedBytes += info.size;
          else files.push({ rel: nextRel, bytes: info.size });
          continue;
        }
        if (!excluded) {
          files.push({ rel: nextRel, unsupported: true, bytes: 0 });
          unsupported.push(posixRel(nextRel));
        }
      }
    }
  } finally {
    await closeDirHandleCache();
  }
  return { files, unsupported, excludedBytes };
}

// Expands a source into [{from, to, bytes}] file pairs (from is null for commands).
async function expand(source, destDir) {
  if (source.kind === 'command') {
    return { pairs: [{ from: null, to: join(destDir, sanitise(source.name) + '.export'), bytes: null }], excludedBytes: 0, unsupported: [] };
  }
  const exclude = excludeList(source);
  const path = resolve(source.path);
  const info = await lstatPath(path);
  if (info.isSymbolicLink()) {
    if (isExcluded(basename(path), false, exclude)) {
      return { pairs: [], excludedBytes: info.size, unsupported: [] };
    }
    return { pairs: [{ from: path, to: join(destDir, basename(path)), bytes: 0, unsupported: true }], excludedBytes: 0, unsupported: [basename(path)] };
  }
  if (info.isFile()) {
    if (isExcluded(basename(path), false, exclude)) {
      return { pairs: [], excludedBytes: info.size, unsupported: [] };
    }
    return { pairs: [{ from: path, to: join(destDir, basename(path)), bytes: info.size }], excludedBytes: 0, unsupported: [] };
  }
  if (info.isDirectory()) {
    const listed = await listFiles(path, exclude);
    return {
      pairs: listed.files.map(f => ({ from: join(path, f.rel), to: join(destDir, f.rel), bytes: f.bytes, unsupported: f.unsupported })),
      excludedBytes: listed.excludedBytes,
      unsupported: listed.unsupported,
    };
  }
  return { pairs: [{ from: path, to: join(destDir, basename(path)), bytes: 0, unsupported: true }], excludedBytes: 0, unsupported: [basename(path)] };
}

export async function plan(config, { driveRoot, year }) {
  const items = [];
  for (const source of config.sources ?? []) {
    const destDir = join(driveRoot, 'Exit copies', String(year), sanitise(source.name));
    const entry = { name: source.name, kind: source.kind, // Only the command's program name is shown, never its arguments (they may carry a token).
      source: source.kind === 'command' ? basename(String(source.command?.[0] ?? '')) : source.path, destination: destDir, bytes: 0, excludedBytes: 0, unsupported: [], exists: false, pairs: [], error: undefined };
    try {
      const expanded = await expand(source, destDir);
      entry.pairs = expanded.pairs;
      entry.excludedBytes = expanded.excludedBytes;
      entry.unsupported = expanded.unsupported;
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
  if (item.pairs.some(p => p.unsupported) || item.unsupported.length) return { name: item.name, ok: false, files: 0, bytes: 0, reason: 'unsupported entry (not a regular file)' };
  let files = 0;
  let bytes = 0;
  try {
    for (const pair of item.pairs) {
      await mkdirPath(dirname(pair.to));
      let sourceHash;
      if (source.kind === 'command') {
        const [file, ...args] = source.command;
        const { stdout } = await run(file, args, { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, timeout: exportTimeoutMs, killSignal: 'SIGKILL' });
        sourceHash = createHash('sha256').update(stdout).digest('hex');
        await writeFileExcl(pair.to, stdout);
      } else {
        sourceHash = await sha256(pair.from);
        await copyFileExcl(pair.from, pair.to);
      }
      if (await sha256(pair.to) !== sourceHash) {
        return { name: item.name, ok: false, files, bytes, reason: 'hash mismatch: ' + pair.to };
      }
      files++;
      bytes += (await lstatPath(pair.to)).size;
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
      items: items.map(({ name, kind, source, destination, bytes, excludedBytes, unsupported, exists, error }) => ({
        name, kind, source, destination, bytes, excludedBytes, unsupported, exists, ...(error && { error }),
      })),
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
