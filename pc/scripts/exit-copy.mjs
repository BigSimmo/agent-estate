import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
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
function cachedDirHandle(cache, absPath) {
  return cache?.get(resolve(absPath)) ?? null;
}

async function rememberDirHandle(dirHandleCache, absPath, handle) {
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

async function linuxOpenDir(absPath, { createDirs = false, cache } = {}) {
  const resolved = resolve(absPath);
  const cached = cachedDirHandle(cache, resolved);
  if (cached) return cached;
  const rest = [];
  let start = resolved;
  let handle = cachedDirHandle(cache, start);
  while (!handle && start !== '/') {
    rest.push(basename(start));
    start = dirname(start);
    handle = cachedDirHandle(cache, start);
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
          await mkdir(child).catch(err => { if (err.code !== 'EEXIST') throw err; });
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

// Linux holds the verified parent open through the operation. Elsewhere check each
// Windows junction/symlink or POSIX symlink component immediately before the operation.
async function withDestination(path, createDirs, fn) {
  if (isLinux) return withLinuxChild(path, { createDirs }, fn);
  const absolute = resolve(path);
  const { root } = parse(absolute);
  let parent = root;
  const parts = absolute.slice(root.length).split(sep);
  const leaf = parts.pop();
  for (const part of parts) {
    parent = join(parent, part);
    const dir = sysPath(parent);
    let info;
    try {
      info = await lstat(dir);
    } catch (err) {
      if (!createDirs || err.code !== 'ENOENT') throw err;
      await mkdir(dir).catch(err => { if (err.code !== 'EEXIST') throw err; });
      info = await lstat(dir);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      const err = new Error('unsafe destination directory');
      err.code = info.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR';
      throw err;
    }
  }
  return fn(sysPath(join(parent, leaf)));
}

async function copyFileExcl(from, to) {
  try {
    await copyFile(sysPath(from), to, constants.COPYFILE_EXCL);
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    await writeFile(to, await readFilePath(from), { flag: 'wx' });
  }
}

const hash = data => createHash('sha256').update(data).digest('hex');

async function present(path) {
  try {
    await withDestination(path, false, lstat);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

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

async function openDirHandle(absDir, cache) {
  if (!isLinux) return null;
  const cached = cachedDirHandle(cache, absDir);
  if (cached) return cached;
  let handle;
  try {
    handle = await open(sysPath(absDir), DIR_OPEN_NOFOLLOW);
  } catch (err) {
    if (err.code !== 'ENAMETOOLONG') throw err;
    handle = await linuxOpenDir(absDir, { cache });
  }
  await rememberDirHandle(cache, absDir, handle);
  return handle;
}

// Iterative folder walk. Never follows symlinks or junctions. Depth uses a stack, not the call stack.
async function listFiles(dir, exclude = []) {
  const files = [];
  const unsupported = [];
  let excludedBytes = 0;
  let excludedBytesComplete = true;
  const root = resolve(dir);
  // Pending children carry paths only. Keep a small, per-walk cache for long paths.
  const cache = new Map();
  const stack = [{ abs: root, rel: '', excluded: false }];
  try {
    while (stack.length) {
      const cur = stack.pop();
      let handle, entries;
      try {
        handle = await openDirHandle(cur.abs, cache);
        const listPath = handle ? `/proc/self/fd/${handle.fd}` : sysPath(cur.abs);
        entries = await readdir(listPath, { withFileTypes: true });
      } catch (err) {
        if (!cur.excluded) throw err;
        excludedBytesComplete = false;
        continue;
      }
      for (const entry of entries) {
        const nextRel = cur.rel ? join(cur.rel, entry.name) : entry.name;
        const childAbs = join(cur.abs, entry.name);
        // Match excludes by name before lstat. Some Windows sockets refuse lstat,
        // and an exclude must still be able to skip them.
        const namedExclude = cur.excluded
          || isExcluded(nextRel, false, exclude)
          || isExcluded(nextRel, true, exclude);
        let info;
        try {
          info = handle
            ? await lstat(`/proc/self/fd/${handle.fd}/${entry.name}`)
            : await lstatPath(childAbs);
        } catch (err) {
          if (namedExclude) {
            excludedBytesComplete = false;
            continue;
          }
          files.push({ rel: nextRel, unsupported: true, bytes: 0 });
          unsupported.push(posixRel(nextRel));
          continue;
        }
        // Match a link as a possible subtree root without looking at its target.
        const excluded = cur.excluded || isExcluded(nextRel, info.isDirectory() || info.isSymbolicLink(), exclude);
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
    for (const handle of cache.values()) await closeHandle(handle);
  }
  return { files, unsupported, excludedBytes, excludedBytesComplete };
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
    if (isExcluded(basename(path), true, exclude)) {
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
      excludedBytesComplete: listed.excludedBytesComplete,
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
      if (expanded.excludedBytesComplete === false) entry.excludedBytesComplete = false;
      entry.unsupported = expanded.unsupported;
      entry.bytes = source.kind === 'command' ? null : entry.pairs.reduce((n, p) => n + p.bytes, 0);
      if (source.kind !== 'folder' && entry.pairs.length === 1) entry.destination = entry.pairs[0].to;
    } catch (err) {
      entry.error = 'source unreadable: ' + (err.code ?? err.message);
    }
    if (!entry.error) {
      try {
        for (const pair of entry.pairs) {
          if (await present(pair.to)) {
            entry.exists = true;
            break;
          }
        }
      } catch (err) {
        entry.error = 'destination unreadable: ' + (err.code ?? err.message);
      }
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
      let exportData;
      if (source.kind === 'command') {
        const [file, ...args] = source.command;
        const { stdout } = await run(file, args, { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, timeout: exportTimeoutMs, killSignal: 'SIGKILL' });
        exportData = stdout;
      }
      const sourceHash = hash(exportData ?? await readFilePath(pair.from));
      const copiedBytes = await withDestination(pair.to, true, async target => {
        if (exportData !== undefined) await writeFile(target, exportData, { flag: 'wx' });
        else await copyFileExcl(pair.from, target);
        if (hash(await readFile(target)) !== sourceHash) return null;
        return (await lstat(target)).size;
      });
      if (copiedBytes === null) {
        return { name: item.name, ok: false, files, bytes, reason: 'hash mismatch: ' + pair.to };
      }
      files++;
      bytes += copiedBytes;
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
      items: items.map(({ name, kind, source, destination, bytes, excludedBytes, excludedBytesComplete, unsupported, exists, error }) => ({
        name, kind, source, destination, bytes, excludedBytes, unsupported, exists,
        ...(excludedBytesComplete === false && { excludedBytesComplete }),
        ...(error && { error }),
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
