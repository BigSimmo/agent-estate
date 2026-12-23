import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

const fixtureName = /^switchboard-t22-[a-z0-9]+$/i;
const markerShape = /^switchboard-t22-[a-z0-9_-]{16,80}$/i;
const chunkSize = 64 * 1024;

function refuse() { throw new Error('Invalid synthetic fixture'); }

async function metadata(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) refuse();
  return info;
}

async function matchFile(path, expected, patterns) {
  if (expected.nlink !== 1) refuse();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== expected.ino || actual.dev !== expected.dev) refuse();
    const retained = Math.max(...patterns.map(pattern => pattern.length)) - 1;
    let tail = Buffer.alloc(0);
    let matched = false;
    for await (const chunk of file.createReadStream({ autoClose: false, highWaterMark: chunkSize })) {
      if (matched) continue;
      const window = Buffer.concat([tail, chunk]);
      matched = patterns.some(pattern => window.includes(pattern));
      tail = window.subarray(Math.max(0, window.length - retained));
    }
    return matched;
  } finally {
    await file.close();
  }
}

// The caller must create a dedicated temporary directory and copy only synthetic
// fixtures into it. Inputs are relative to that directory, never live paths.
export async function auditMarker(fixtureRoot, paths, marker) {
  if (!isAbsolute(fixtureRoot) || !fixtureName.test(basename(fixtureRoot)) ||
      !Array.isArray(paths) || paths.length === 0 || !markerShape.test(marker)) refuse();
  const root = resolve(fixtureRoot);
  if (await realpath(dirname(root)) !== await realpath(tmpdir()) || !(await metadata(root)).isDirectory()) refuse();

  const utf16 = Buffer.from(marker, 'utf16le');
  const patterns = [Buffer.from(marker, 'utf8'), utf16, Buffer.from(utf16).swap16()];
  const visited = new Set();
  const result = { files: 0, matchedFiles: 0, errors: 0 };

  async function visit(path, info) {
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    if (visited.has(key)) return;
    visited.add(key);
    if (info.isDirectory()) {
      for (const name of await readdir(path)) {
        const child = join(path, name);
        await visit(child, await metadata(child));
      }
    } else {
      if (!info.isFile()) refuse();
      if (await matchFile(path, info, patterns)) result.matchedFiles++;
      result.files++;
    }
  }

  for (const relative of paths) {
    if (typeof relative !== 'string' || isAbsolute(relative) || relative.includes(':')) refuse();
    const parts = relative.split(/[\\/]/);
    if (parts.some(part => !part || part === '.' || part === '..' || part.endsWith('.') || part.endsWith(' '))) refuse();
    let path = root;
    let info;
    for (const [i, part] of parts.entries()) {
      path += sep + part;
      info = await metadata(path);
      if (i < parts.length - 1 && !info.isDirectory()) refuse();
    }
    await visit(path, info);
  }
  return result;
}

// node marker-audit.mjs <absolute temp fixture root> <relative input> [...]
// Provide the marker on stdin as one line. A match is evidence, not an error.
if (import.meta.main) {
  try {
    const input = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 100) refuse();
      input.push(chunk);
    }
    const [root, ...paths] = process.argv.slice(2);
    const marker = Buffer.concat(input).toString('utf8').replace(/\r?\n$/, '');
    console.log(JSON.stringify(await auditMarker(root ?? '', paths, marker)));
  } catch {
    console.log(JSON.stringify({ files: 0, matchedFiles: 0, errors: 1 }));
    process.exitCode = 2;
  }
}
