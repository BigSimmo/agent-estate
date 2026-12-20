// B13 K2 (F216/I91): counts and bytes per lane folder under a root, from file metadata only.
// Never opens or reads a file. Prints lane names, counts and sizes; never file names.
// Usage: node attachment-inventory.mjs <root>
import { pathToFileURL } from 'node:url';
import { runCli, walk } from './listing.mjs';

export function inventory(root, files = walk(root)) {
  const lanes = new Map();
  for (const f of files) {
    const parts = f.path.split('/');
    const lane = parts.length > 1 ? parts[0] : '(root)';
    const l = lanes.get(lane) ?? { lane, files: 0, bytes: 0 };
    l.files += 1; l.bytes += f.size;
    lanes.set(lane, l);
  }
  const list = [...lanes.values()].sort((a, b) => a.lane.localeCompare(b.lane));
  return { lanes: list, totalFiles: files.length, totalBytes: files.reduce((s, f) => s + f.size, 0) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(() => {
    const root = process.argv[2];
    if (!root) { console.error('usage: node attachment-inventory.mjs <root>'); return 2; }
    console.log(JSON.stringify(inventory(root), null, 2));
    return 0;
  });
}
