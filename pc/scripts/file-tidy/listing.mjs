// Shared helpers for the B13/B16 file-tidy tools. Metadata only: walk() never opens a file.
// md5File() reads bytes locally to hash them; the bytes never leave this process.
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const keyOf = p => p.split(/[\\/]+/).filter(Boolean).join('/').toLowerCase();

export function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(full);
      else if (st.isFile()) out.push({ path: relative(root, full).split(sep).join('/'), size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function md5File(full) {
  return new Promise((res, rej) => {
    const h = createHash('md5');
    createReadStream(full).on('error', rej).on('data', d => h.update(d)).on('end', () => res(h.digest('hex')));
  });
}

// File names can be private (work attachments). Lists of names only ever go to a private local file.
export function writePrivate(file, data) {
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows: ACLs of the user profile apply */ }
}

export function arg(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}
