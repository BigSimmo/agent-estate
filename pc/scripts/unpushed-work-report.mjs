// Read-only report of unpushed work in local git checkouts and worktrees.
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const GIT_TIMEOUT_MS = 15_000;
const ENV_KEYS = ['PATH', 'SYSTEMROOT', 'HOME', 'USERPROFILE'];

function gitEnv() {
  const env = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout) => (error ? reject(new Error('git ' + args[0] + ' failed')) : resolve(stdout)));
  });
}

const lines = text => text.split('\n').filter(line => line.length > 0);

export function repoName(url) {
  if (!url) return null;
  const name = url.trim().replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop();
  return name || null;
}

export async function inspect(path) {
  const item = { path, repo: null, uncommitted: 0, unpushedCommits: 0, noUpstream: 0, stashes: 0 };
  try {
    item.uncommitted = lines(await git(path, ['status', '--porcelain'])).length;
    item.unpushedCommits = Number((await git(path, ['rev-list', '--count', '--branches', '--not', '--remotes'])).trim());
    const refs = await git(path, ['for-each-ref', '--format=x%(upstream)', 'refs/heads']);
    item.noUpstream = lines(refs).filter(line => line === 'x').length;
    item.stashes = lines(await git(path, ['stash', 'list'])).length;
    item.repo = repoName(await git(path, ['config', '--get', 'remote.origin.url']).catch(() => ''));
  } catch (error) {
    item.error = error.message;
  }
  return item;
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

export async function findCheckouts(root, maxDepth) {
  const found = [];
  async function walk(dir, depth) {
    if (await exists(join(dir, '.git'))) { found.push(dir); return; }
    if (depth >= maxDepth) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules') await walk(join(dir, entry.name), depth + 1);
    }
  }
  await walk(root, 0);
  return found;
}

export function defaultRoots() {
  if (process.env.UNPUSHED_REPORT_ROOTS) return process.env.UNPUSHED_REPORT_ROOTS.split(delimiter).filter(Boolean);
  if (process.platform !== 'win32') return [];
  return ['D:\\Worktrees', process.env.USERPROFILE].filter(Boolean);
}

export function parseArgs(argv) {
  const options = { roots: [], maxDepth: 3 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') options.roots.push(argv[++i]);
    else if (argv[i] === '--max-depth') options.maxDepth = Number(argv[++i]);
    else throw new Error('Unknown argument: ' + argv[i]);
  }
  if (!Number.isInteger(options.maxDepth) || options.maxDepth < 0) throw new Error('Invalid --max-depth');
  if (!options.roots.length) options.roots = defaultRoots();
  return options;
}

export async function report({ roots, maxDepth }) {
  const paths = new Set();
  for (const root of roots) for (const path of await findCheckouts(root, maxDepth)) paths.add(path);
  const items = [];
  for (const path of [...paths].sort()) items.push(await inspect(path));
  return {
    checkedAt: new Date().toISOString(),
    checkouts: items.length,
    dirty: items.filter(i => i.uncommitted > 0).length,
    unpushed: items.filter(i => i.unpushedCommits > 0).length,
    items,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await report(parseArgs(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
