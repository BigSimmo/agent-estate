// Installs PR 671 on the Paperclip server. Preview: node apply671.mjs <services folder>. Apply: add --apply. Undo: add --undo.
// Every live file must match its expected version first, or nothing is written.
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, copyFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const FILES = [
 [
  "paperclip-availability.mjs",
  "7a03c34060db38e589804658e1494fff774b96ebec6d0f7ed6ce8ddbb70d0b63",
  "16834badd3885d7032151f9e9a0e4f009a6fe55559b4a80fb81333fdaf25b33e"
 ],
 [
  "paperclip-fallback-chooser.mjs",
  "e2936b3e8162f9c4334e39b69c69ef106456207d9463f164f5642762caffeb41",
  "7c85ab7ce474772dcd7b7412f5080cd093424a939da68a9c3440443c080e8034"
 ],
 [
  "paperclip-sweeper.mjs",
  "d3bd10b61a7354b83a2737696efe8d94d8c07f2c6bfe082c53e22a5f7e68d01a",
  "2e4ea4db9a0627a70fe7581df81eb639dff1ae4ad081f3693e38a0161d04cf7e"
 ],
 [
  "paperclip-remote-run.mjs",
  "3f725c20d11fbb029a07248af1f2c3d95c38f166b7b4ed62d17da3b6d0d030ff",
  "3833d4ca11bb0f006b02b59a81907f8e647303bcf0e47247b97c178fe4fda71a"
 ]
];
const [dir, mode] = process.argv.slice(2);
const kit = dirname(fileURLToPath(import.meta.url));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const put = (from, to) => {
  const { mode: m, uid, gid } = statSync(to);
  copyFileSync(from, to + '.new671');
  chmodSync(to + '.new671', m & 0o7777);
  chownSync(to + '.new671', uid, gid);
  renameSync(to + '.new671', to);
};
const rows = FILES.map(([name, old, next]) => ({ name, old, next, live: join(dir, name), kit: join(kit, name) }));
const bad = rows.filter((r) => mode === '--undo'
  ? !existsSync(r.live + '.bak-671') || sha(r.live + '.bak-671') !== r.old || sha(r.live) !== r.next
  : sha(r.live) !== r.old || sha(r.kit) !== r.next);
for (const r of rows) console.log(`${r.name} live ${sha(r.live).slice(0, 12)} ${bad.includes(r) ? 'UNEXPECTED' : 'ok'}`);
if (bad.length) { console.error('Nothing written.'); process.exit(1); }
if (mode === '--undo') for (const r of [...rows].reverse()) put(r.live + '.bak-671', r.live);
else if (mode === '--apply') {
  for (const r of rows) copyFileSync(r.live, r.live + '.bak-671');
  for (const r of rows) put(r.kit, r.live);
}
if (mode) for (const r of rows) console.log(`${r.name} now ${sha(r.live).slice(0, 12)}`);
