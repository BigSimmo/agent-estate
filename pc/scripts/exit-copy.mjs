import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, parse, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Yearly exit-copy. Dry-run by default. Never deletes, moves or overwrites user files.
const STREAM_CHUNK_BYTES = 1024 * 1024;
const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';
const DIR_OPEN = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);
const DIR_OPEN_NOFOLLOW = DIR_OPEN | (constants.O_NOFOLLOW ?? 0);
const FILE_OPEN_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const TEMP_OPEN_EXCL = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
// EISDIR: how Node reports Windows ERROR_INVALID_FUNCTION, which FAT-type disks (Google Drive for Desktop) return for hard links.
const LINK_FALLBACK_CODES = new Set(['EISDIR', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS', 'EPERM']);
// Too little disk space fails every later file as well, so the whole copy stops there.
const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT', 'LOW_SPACE']);
const SPACE_POLL_MS = 30 * 1000;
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
  // Windows and Google Drive names ignore case, so '**/.env' must also exclude '.ENV'.
  return new RegExp(re + '$', 'i');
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
    return await fn(loc.child, `/proc/self/fd/${loc.handle.fd}`);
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

async function openReadNoFollow(path, fn) {
  let handle;
  try {
    handle = await open(sysPath(path), FILE_OPEN_NOFOLLOW);
  } catch (err) {
    if (!isLinux || err.code !== 'ENAMETOOLONG') throw err;
    return withLinuxChild(path, undefined, async child => {
      const h = await open(child, FILE_OPEN_NOFOLLOW);
      try {
        return await fn(h);
      } finally {
        await closeHandle(h);
      }
    });
  }
  try {
    return await fn(handle);
  } finally {
    await closeHandle(handle);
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
  const parentSys = sysPath(parent);
  return fn(sysPath(join(parent, leaf)), parentSys);
}

const makeTempName = () => `.ec-${randomBytes(8).toString('hex')}.tmp`;

// Only ever removes a per-run temp file created by exit-copy itself.
async function removeTempFile(tempPath) {
  try {
    await unlink(tempPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// Publishes a verified temp file to target atomically without ever overwriting an existing destination.
// Uses atomic hard link first. On Windows filesystems that do not support hard links (e.g. FAT32 /
// Google Drive for Desktop), uses .NET [System.IO.File]::Move without MOVEFILE_REPLACE_EXISTING,
// which fails atomically with ERROR_ALREADY_EXISTS. On POSIX without hard-link support, fails closed
// rather than falling back to a racy lstat + rename.
async function moveFileNoOverwriteWin(tempPath, target) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    '  [System.IO.File]::Move($env:EXIT_COPY_SRC, $env:EXIT_COPY_DST)',
    '} catch {',
    '  $e = $_.Exception',
    '  $hr = if ($e.InnerException) { $e.InnerException.HResult } else { $e.HResult }',
    '  if ($hr -eq -2147024713 -or $hr -eq -2147024816) { exit 17 }',
    '  throw',
    '}',
  ].join('; ');
  return new Promise((resolveMove, rejectMove) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, EXIT_COPY_SRC: tempPath, EXIT_COPY_DST: target },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let errText = '';
    child.stderr.on('data', d => { if (errText.length < 512) errText += d.toString('utf8'); });
    child.once('error', rejectMove);
    child.once('close', code => {
      if (code === 0) return resolveMove();
      if (code === 17) {
        const existsErr = new Error('destination already exists');
        existsErr.code = 'EEXIST';
        return rejectMove(existsErr);
      }
      rejectMove(new Error(`atomic no-overwrite move failed (code ${code})${errText ? ': ' + errText.trim() : ''}`));
    });
  });
}

export async function publishTempNoOverwrite(tempPath, target) {
  try {
    await link(tempPath, target);
  } catch (err) {
    if (LINK_FALLBACK_CODES.has(err.code)) {
      if (isWin) {
        await moveFileNoOverwriteWin(tempPath, target);
        return { published: true, tempRemoved: true };
      }
      const unsupportedErr = new Error(`atomic no-overwrite publish unsupported (${err.code})`);
      unsupportedErr.code = err.code;
      throw unsupportedErr;
    }
    throw err;
  }
  // target is now durably published; if temp-link cleanup hits EBUSY/EACCES under AV or Drive sync,
  // do not report the copy as failed.
  try {
    await removeTempFile(tempPath);
    return { published: true, tempRemoved: true };
  } catch (cleanupErr) {
    return { published: true, tempRemoved: false, cleanupWarning: cleanupErr?.code ?? cleanupErr?.message ?? 'temp cleanup failed' };
  }
}

async function writeAll(handle, buf, length) {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(buf, offset, length - offset, null);
    if (bytesWritten <= 0) throw new Error('short write');
    offset += bytesWritten;
  }
}

export async function hashFileStream(filePath) {
  return openReadNoFollow(filePath, async handle => {
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let bytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      h.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    return { sha256: h.digest('hex'), bytes };
  });
}

async function streamFileToHandle(fromPath, tempHandle) {
  return openReadNoFollow(fromPath, async srcHandle => {
    const srcMode = (await srcHandle.stat()).mode & 0o777;
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let bytes = 0;
    while (true) {
      const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      h.update(slice);
      await writeAll(tempHandle, buf, bytesRead);
      bytes += bytesRead;
    }
    return { sha256: h.digest('hex'), bytes, mode: srcMode };
  });
}

async function streamCommandToHandle(command, exportTimeoutMs, tempHandle) {
  const [file, ...args] = command;
  let timedOut = false;
  let spawnError = null;
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  // Drain stderr without buffering unbounded output and never expose command args.
  child.stderr.resume();
  // Resolve (never reject) so an early spawn error cannot trigger an unhandled rejection
  // while stdout is still being consumed, and settle immediately on timeout even if a
  // descendant keeps stderr open after the parent exits.
  let settleExit;
  let exitSettled = false;
  const finishExit = value => {
    if (!exitSettled) {
      exitSettled = true;
      settleExit(value);
    }
  };
  const exitPromise = new Promise(resolveExit => {
    settleExit = resolveExit;
    child.once('error', err => {
      spawnError = err;
      child.stdout.destroy(err);
      child.stderr.destroy();
      finishExit({ code: null, signal: null, error: err });
    });
    child.once('close', (code, signal) => finishExit({ code, signal, error: spawnError }));
  });
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
    const timeoutErr = Object.assign(new Error('export timed out'), { killed: true });
    child.stdout.destroy(timeoutErr);
    child.stderr.destroy();
    finishExit({ code: null, signal: 'SIGKILL', error: timeoutErr });
  }, exportTimeoutMs);
  timer.unref?.();
  try {
    const h = createHash('sha256');
    let bytes = 0;
    try {
      for await (const chunk of child.stdout) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        h.update(buf);
        await writeAll(tempHandle, buf, buf.length);
        bytes += buf.length;
      }
    } catch (err) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      throw spawnError ?? err;
    }
    const exit = await exitPromise;
    if (exit.error) throw exit.error;
    if (timedOut) throw Object.assign(new Error('export timed out'), { killed: true });
    if (exit.signal) throw new Error(`export killed by ${exit.signal}`);
    if (exit.code !== 0) throw new Error(`export exited with code ${exit.code}`);
    return { sha256: h.digest('hex'), bytes };
  } finally {
    clearTimeout(timer);
  }
}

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
  const opts = { apply: false, config: undefined, driveRoot: env.EXIT_COPY_DRIVE_ROOT, year: new Date().getFullYear(), exportTimeoutMs: 10 * 60 * 1000, skipExcludedWalk: false,
    // Google Drive for Desktop caches each file on the system disk until it is uploaded, and its own drive letter only
    // repeats that disk's free space, so watch the system disk. No space path means no check.
    spacePath: env.SystemDrive ? env.SystemDrive + '\\' : undefined, minFreeGb: 20, spaceWaitMin: 240 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--skip-excluded-walk') opts.skipExcludedWalk = true;
    else if (arg === '--config') opts.config = argv[++i];
    else if (arg === '--drive-root') opts.driveRoot = argv[++i];
    else if (arg === '--year') opts.year = Number(argv[++i]);
    else if (arg === '--export-timeout-ms') opts.exportTimeoutMs = Number(argv[++i]);
    else if (arg === '--space-path') opts.spacePath = argv[++i];
    else if (arg === '--min-free-gb') opts.minFreeGb = Number(argv[++i]);
    else if (arg === '--space-wait-min') opts.spaceWaitMin = Number(argv[++i]);
    else throw new Error('Unknown argument: ' + arg);
  }
  if (!opts.config) throw new Error('--config is required');
  if (!opts.driveRoot) throw new Error('--drive-root or EXIT_COPY_DRIVE_ROOT is required');
  if (!Number.isInteger(opts.year) || opts.year < 1970 || opts.year > 9999) throw new Error('Invalid --year');
  if (!Number.isInteger(opts.exportTimeoutMs) || opts.exportTimeoutMs < 1) throw new Error('Invalid --export-timeout-ms');
  if (!Number.isFinite(opts.minFreeGb) || opts.minFreeGb < 0) throw new Error('Invalid --min-free-gb');
  if (!Number.isFinite(opts.spaceWaitMin) || opts.spaceWaitMin < 0) throw new Error('Invalid --space-wait-min');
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
async function listFiles(dir, exclude = [], skipExcludedWalk = false) {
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
        let info;
        try {
          info = handle
            ? await lstat(`/proc/self/fd/${handle.fd}/${entry.name}`)
            : await lstatPath(childAbs);
        } catch {
          // Sockets can fail lstat on Windows. A filename exclusion still applies,
          // but a subtree-root exclusion requires a known directory or link.
          if (cur.excluded || isExcluded(nextRel, entry.isDirectory() || entry.isSymbolicLink(), exclude)) {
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
          if (excluded && skipExcludedWalk) {
            excludedBytesComplete = false;
            continue;
          }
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
async function expand(source, destDir, skipExcludedWalk = false) {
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
    const listed = await listFiles(path, exclude, skipExcludedWalk);
    return {
      pairs: listed.files.map(f => ({ from: join(path, f.rel), to: join(destDir, f.rel), bytes: f.bytes, unsupported: f.unsupported })),
      excludedBytes: listed.excludedBytes,
      excludedBytesComplete: listed.excludedBytesComplete,
      unsupported: listed.unsupported,
    };
  }
  return { pairs: [{ from: path, to: join(destDir, basename(path)), bytes: 0, unsupported: true }], excludedBytes: 0, unsupported: [basename(path)] };
}

export async function plan(config, { driveRoot, year, skipExcludedWalk = false }) {
  const items = [];
  for (const source of config.sources ?? []) {
    const destDir = join(driveRoot, 'Exit copies', String(year), sanitise(source.name));
    const entry = { name: source.name, kind: source.kind, // Only the command's program name is shown, never its arguments (they may carry a token).
      source: source.kind === 'command' ? basename(String(source.command?.[0] ?? '')) : source.path, destination: destDir, bytes: 0, excludedBytes: 0, unsupported: [], exists: false, pairs: [], error: undefined };
    try {
      const expanded = await expand(source, destDir, skipExcludedWalk);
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
          pair.exists = await present(pair.to);
          if (pair.exists) entry.exists = true;
        }
      } catch (err) {
        entry.error = 'destination unreadable: ' + (err.code ?? err.message);
      }
    }
    items.push(entry);
  }
  return items;
}

async function copyAtomic(pair, source, exportTimeoutMs) {
  return withDestination(pair.to, true, async (target, parentDir) => {
    try {
      await lstat(target);
      const existsErr = new Error('destination already exists');
      existsErr.code = 'EEXIST';
      throw existsErr;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    const tempPath = join(parentDir, makeTempName());
    let tempHandle = null;
    let tempCreated = false;
    let tempRemoved = false;
    let published = false;
    try {
      tempHandle = await open(tempPath, TEMP_OPEN_EXCL, 0o600);
      tempCreated = true;
      const streamed = source.kind === 'command'
        ? await streamCommandToHandle(source.command, exportTimeoutMs, tempHandle)
        : await streamFileToHandle(pair.from, tempHandle);
      if (streamed.mode !== undefined && !isWin) {
        await tempHandle.chmod(streamed.mode);
      }
      await tempHandle.sync();
      await closeHandle(tempHandle);
      tempHandle = null;

      const verified = await hashFileStream(tempPath);
      if (verified.sha256 !== streamed.sha256 || verified.bytes !== streamed.bytes) {
        await removeTempFile(tempPath);
        tempRemoved = true;
        return null;
      }

      const result = await publishTempNoOverwrite(tempPath, target);
      published = result.published;
      tempRemoved = result.tempRemoved;
      return verified.bytes;
    } finally {
      await closeHandle(tempHandle);
      if (tempCreated && !tempRemoved && !published) {
        await removeTempFile(tempPath).catch(() => {});
      }
    }
  });
}

// Waits until writing `bytes` more would still leave the minimum free, so uploads can catch up. Gives up after the limit.
async function waitForSpace(bytes, { spacePath, minFreeGb, spaceWaitMin }) {
  if (!spacePath) return;
  const deadline = Date.now() + spaceWaitMin * 60 * 1000;
  while (true) {
    const info = await statfs(spacePath);
    if (info.bavail * info.bsize - (bytes ?? 0) >= minFreeGb * 1024 ** 3) return;
    const left = deadline - Date.now();
    if (left <= 0) throw Object.assign(new Error('not enough free disk space'), { code: 'LOW_SPACE' });
    await sleep(Math.min(SPACE_POLL_MS, left));
  }
}

// Size of a destination file, or 0 when something else (a folder or link) is there.
async function fileSize(path) {
  return withDestination(path, false, async target => {
    const info = await lstat(target);
    return info.isFile() ? info.size : 0;
  });
}

async function sameContent(path, want) {
  return withDestination(path, false, async target => {
    const info = await lstat(target);
    return info.isFile() && info.size === want.bytes && (await hashFileStream(target)).sha256 === want.sha256;
  });
}

// Copies one pair, or accepts what an earlier run already copied. Never replaces an existing destination: a source
// that differs from it is saved beside it, named by its content so that running again doesn't add another copy.
async function applyPair(pair, source, opts) {
  let to = pair.to;
  if (pair.exists) {
    if (source.kind === 'command') {
      // An export can't be compared without running it again, and two runs may differ byte for byte. Exports are
      // published only once complete, so a non-empty one is kept and reported as not compared.
      const size = await fileSize(to);
      return size > 0 ? { notCompared: 1, expectedBytes: size } : { reason: 'exists' };
    }
    const want = await hashFileStream(pair.from);
    if (await sameContent(to, want)) return { alreadyCopied: 1, expectedBytes: want.bytes };
    const ext = extname(to);
    to = join(dirname(to), `${basename(to, ext)}.changed-${want.sha256.slice(0, 12)}${ext}`);
    if (await present(to)) {
      return await sameContent(to, want)
        ? { alreadyCopied: 1, expectedBytes: want.bytes, savedAs: to }
        : { reason: 'exists' };
    }
  }
  await waitForSpace(pair.bytes, opts);
  const bytes = await copyAtomic({ ...pair, to }, source, opts.exportTimeoutMs);
  if (bytes === null) return { reason: 'hash mismatch: ' + to };
  return { files: 1, bytes, expectedBytes: bytes, ...(to !== pair.to && { savedAs: to }) };
}

async function applyItem(source, item, opts) {
  // expectedBytes covers new and already copied files: the figure to compare with Google Drive online.
  const totals = { files: 0, bytes: 0, alreadyCopied: 0, notCompared: 0, expectedBytes: 0 };
  if (item.error) return { name: item.name, ok: false, ...totals, reason: item.error };
  if (item.pairs.some(p => p.unsupported) || item.unsupported.length) return { name: item.name, ok: false, ...totals, reason: 'unsupported entry (not a regular file)' };
  // One bad file must not strand the rest of the folder: carry on, then report every failure.
  const failed = [];
  const savedUnderNewName = [];
  let stop = false;
  for (const pair of item.pairs) {
    let result;
    try {
      result = await applyPair(pair, source, opts);
    } catch (err) {
      stop = DISK_FULL_CODES.has(err.code);
      result = { reason: err.code === 'EEXIST' ? 'exists' : err.killed ? 'export timed out' : 'error: ' + (err.code ?? err.message) };
    }
    if (result.reason) failed.push({ destination: pair.to, reason: result.reason });
    if (result.savedAs) savedUnderNewName.push({ destination: pair.to, savedAs: result.savedAs });
    for (const key of Object.keys(totals)) totals[key] += result[key] ?? 0;
    if (stop) break;
  }
  return {
    name: item.name, ok: failed.length === 0, ...totals,
    ...(savedUnderNewName.length && { savedUnderNewName }),
    ...(failed.length && { reason: failed[0].reason, failed }),
    ...(stop && { stopped: true }),
  };
}

// The Drive folder must already be there: a mistyped or unmounted one would otherwise be created on the local disk.
async function requireDriveRoot(driveRoot) {
  const info = await lstatPath(driveRoot).catch(() => null);
  if (!info?.isDirectory()) throw new Error('drive root is not an existing folder: ' + driveRoot);
}

export async function main(argv, env = process.env, write = s => process.stdout.write(s)) {
  let opts;
  let config;
  try {
    opts = parseArgs(argv, env);
    config = JSON.parse(await readFile(opts.config, 'utf8'));
    if (!Array.isArray(config.sources) || !config.sources.length) throw new Error('config needs a non-empty "sources" array');
    await requireDriveRoot(opts.driveRoot);
  } catch (err) {
    write(JSON.stringify({ error: err.message }) + '\n');
    return 2;
  }
  const items = await plan(config, opts);
  if (!opts.apply) {
    const ok = items.every(item => !item.error);
    write(JSON.stringify({
      mode: 'dry-run', ok, year: opts.year, driveRoot: opts.driveRoot,
      items: items.map(({ name, kind, source, destination, bytes, excludedBytes, excludedBytesComplete, unsupported, exists, error }) => ({
        name, kind, source, destination, bytes, excludedBytes, unsupported, exists,
        ...(excludedBytesComplete === false && { excludedBytesComplete }),
        ...(error && { error }),
      })),
    }, null, 2) + '\n');
    return ok ? 0 : 1;
  }
  const results = [];
  for (const [i, item] of items.entries()) {
    const result = await applyItem(config.sources[i], item, opts);
    results.push(result);
    if (result.stopped) break;
  }
  const ok = results.length === items.length && results.every(r => r.ok);
  // ok means copied into the Drive folder. Uploading is Drive's job, so compare counts and sizes online before calling it done.
  write(JSON.stringify({ mode: 'apply', ok, uploadConfirmed: false, items: results }, null, 2) + '\n');
  return ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2));
}
