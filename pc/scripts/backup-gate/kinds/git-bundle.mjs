// Kind "wardflow-bundle": a throwaway repo -> `git bundle create --all` -> verify -> clone -> compare heads and file hashes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256, runDirect, safeEnv } from '../lib/kind-util.mjs';

export async function check({ tmpDir }) {
  const t0 = Date.now();
  const kind = 'wardflow-bundle';
  const env = safeEnv({ HOME: tmpDir, USERPROFILE: tmpDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmpDir, 'none') });
  const git = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.name=Gate', '-c', 'user.email=gate@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, env, timeout: 60000 });
    if (r.error?.code === 'ENOENT') throw Object.assign(new Error('git missing'), { missing: true });
    if (r.error || r.signal) throw new Error(`git ${a[0]} did not finish: ${r.error?.code || r.signal}`);
    if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${String(r.stderr).slice(0, 200)}`);
    return r.stdout;
  };
  const txt = (cwd, ...a) => git(cwd, ...a).toString().trim();
  try {
    const src = path.join(tmpDir, 'src'), bundle = path.join(tmpDir, 'repo.bundle'), dst = path.join(tmpDir, 'dst');
    fs.mkdirSync(src);
    git(src, 'init', '-q');
    git(src, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    const want = {};
    const commit = (branch, file, content) => {
      fs.writeFileSync(path.join(src, file), content);
      git(src, 'add', file); git(src, 'commit', '-q', '-m', `add ${file}`);
      want[branch] = { head: txt(src, 'rev-parse', 'HEAD'), files: { ...(want[branch]?.files || {}), [file]: sha256(content) } };
    };
    commit('main', 'a.txt', 'made-up main file\n');
    git(src, 'checkout', '-q', '-b', 'feature');
    want.feature = { files: { ...want.main.files } };
    commit('feature', 'b.bin', Buffer.from([0, 1, 2, 255, 254]));
    git(src, 'checkout', '-q', 'main');

    git(src, 'bundle', 'create', bundle, '--all');
    git(src, 'bundle', 'verify', bundle);
    git(tmpDir, 'clone', '-q', bundle, dst);

    let files = 0;
    for (const [b, w] of Object.entries(want)) {
      const head = txt(dst, 'rev-parse', `refs/remotes/origin/${b}`);
      if (head !== w.head) return { kind, ok: false, files, msElapsed: Date.now() - t0, reason: `head mismatch on ${b}` };
      for (const [f, h] of Object.entries(w.files)) {
        if (sha256(git(dst, 'show', `origin/${b}:${f}`)) !== h) return { kind, ok: false, files, msElapsed: Date.now() - t0, reason: `hash mismatch ${b}:${f}` };
        files++;
      }
    }
    return { kind, ok: true, files, msElapsed: Date.now() - t0 };
  } catch (e) {
    if (e.missing) return { kind, ok: true, skipped: true, files: 0, msElapsed: Date.now() - t0, reason: 'git not installed' };
    return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: e.message };
  }
}

await runDirect(import.meta.url, check);
