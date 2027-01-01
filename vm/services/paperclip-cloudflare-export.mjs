#!/usr/bin/env node
// Weekly Cloudflare settings export on the Paperclip server, so it no longer needs the PC (approved by Josh, 1 Jan 2027).
// Same exporter, checks and pruning as pc/scripts/cloudflare-export-weekly/run-weekly.mjs; only the key and folder differ.
// The read-only Cloudflare key is read from 1Password at run time. It is never written to disk, logged or put on a
// command line, and the 1Password sign-in is not passed to the exporter.
// Exit codes: 0 exported and checked; 1 failed (earlier copies are kept and nothing is pruned).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Installed, all four files sit side by side. In the repository they live in two other folders.
const beside = (name, repoPath) => {
  const local = path.join(HERE, name);
  return fs.existsSync(local) ? local : path.join(HERE, '../..', repoPath, name);
};
const WEEKLY = beside('run-weekly.mjs', 'pc/scripts/cloudflare-export-weekly');
const COMPARE = beside('compare-exports.mjs', 'pc/scripts/cloudflare-export-weekly');
const EXPORTER = beside('cloudflare-export.mjs', 'registry');
const { checkExport, prune, redact, retry, stamp } = await import(WEEKLY);

const REF = 'op://Agent API Keys/Cloudflare - export read-only/credential';

export function readKey({ env = process.env, exec = execFileSync } = {}) {
  const file = env.OP_TOKEN_FILE || (env.CREDENTIALS_DIRECTORY && path.join(env.CREDENTIALS_DIRECTORY, 'op-token'));
  if (!file) throw new Error('no 1Password sign-in file was given');
  const signIn = fs.readFileSync(file, 'utf8').trim();
  if (!signIn) throw new Error('the 1Password sign-in file is empty');
  let key = '', why = '';
  try {
    key = String(exec('op', ['read', '--no-newline', REF], {
      // Without USER, op can't tell who owns its own folder and refuses to run.
      env: { PATH: env.PATH, HOME: env.HOME, USER: env.USER, OP_SERVICE_ACCOUNT_TOKEN: signIn },
      encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    })).trim();
  } catch (e) { why = ` (op exit ${e.status ?? e.signal ?? e.code})`; } // never forward op output
  if (!key) throw new Error(`could not read the Cloudflare export key from 1Password${why}`);
  return { key, signIn };
}

export async function main({ env = process.env, exec = execFileSync, spawn = spawnSync, log = console.log, waitMs } = {}) {
  const secrets = [];
  let partial;
  try {
    const root = env.CLOUDFLARE_EXPORT_DIR || env.STATE_DIRECTORY;
    if (!root || !path.isAbsolute(root)) throw new Error('no folder was given for the export');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const name = stamp();
    const final = path.join(root, name);
    if (fs.existsSync(final)) throw new Error(`${name} already exists`);
    const { key, signIn } = await retry(() => readKey({ env, exec }), { tries: 4, waitMs: waitMs ?? 60_000 });
    secrets.push(key, signIn);
    let n = 0;
    await retry(() => {
      partial = path.join(root, `${name}.partial${++n}`);
      const r = spawn(process.execPath, [EXPORTER, '--out-dir', partial, '--worker-source', '--d1-schema'], {
        env: { PATH: env.PATH, HOME: env.HOME, CLOUDFLARE_API_TOKEN: key },
        cwd: root, encoding: 'utf8', timeout: 420_000, maxBuffer: 16 * 1024 * 1024,
      });
      if (r.status !== 0) {
        const why = `exporter exit ${r.status ?? r.signal}: ${redact(r.stderr, secrets).trim().slice(0, 500)}`;
        log(`TRY ${n} ${why}`);
        throw new Error(why);
      }
    }, { tries: 3, waitMs: waitMs ?? 30_000 });
    const count = checkExport(partial, secrets);
    fs.renameSync(partial, final);
    // A fault in the comparison must not turn a good copy into a failed one.
    try { log(redact(await (await import(COMPARE)).reportDifferences(root, name, { env: {} }), secrets)); } catch (e) { log(`COMPARE FAILED ${redact(e.message, secrets)}`); }
    // Failed tries hold an incomplete copy. Once a good one exists, only this run's own leftovers are removed.
    for (let i = 1; i < n; i += 1) fs.rmSync(path.join(root, `${name}.partial${i}`), { recursive: true, force: true });
    const gone = prune(root);
    log(`OK ${name} files=${count} pruned=${gone.length}`);
    return 0;
  } catch (e) {
    log(`FAIL ${redact(e.message, secrets)}${partial && fs.existsSync(partial) ? ` (left ${path.basename(partial)})` : ''}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
