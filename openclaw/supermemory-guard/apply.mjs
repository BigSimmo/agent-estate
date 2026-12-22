#!/usr/bin/env node
// Put supermemory-guard.mjs in front of an installed OpenClaw Supermemory plugin, check it, or take it out again.
//
//   node apply.mjs check  --plugin <dir> --guard <dir>
//   node apply.mjs apply  --plugin <dir> --guard <dir> --backup <new dir>
//   node apply.mjs remove --plugin <dir>
//
// <guard dir> holds supermemory-guard.mjs, patient-filter.mjs and sensitive-patterns.json. Keep it outside the plugin
// folder. Only dist/index.js changes: a marked block is added at its end. `remove` takes out that block and turns off the
// switch in the guard folder (autosave.json), so a later install starts with saving off.
// No OpenClaw config is changed and nothing is restarted.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const START = '/* >>> agent-estate memory guard >>> */';
export const END = '/* <<< agent-estate memory guard <<< */';
const GUARD_FILES = ['supermemory-guard.mjs', 'patient-filter.mjs', 'sensitive-patterns.json'];

// parseConfig and buildCaptureHandler are function declarations in the bundle, so they can be replaced from inside the
// same file before register() runs. A guard that cannot load throws, and the plugin does not load.
export const block = (guard) => `
${START}
{
  const folder = ${JSON.stringify(guard)};
  const load = process.getBuiltinModule("node:module").createRequire(folder + "/");
  const guarded = load(folder + "/supermemory-guard.mjs").installGuard({
    Client: SupermemoryClient, parseConfig, buildCaptureHandler, folder
  });
  parseConfig = guarded.parseConfig;
  buildCaptureHandler = guarded.buildCaptureHandler;
}
${END}
`;

export function strip(text) {
  if (!text.includes(START)) return text;
  const from = text.indexOf(START);
  const to = text.indexOf(END);
  if (text.indexOf(START, from + 1) >= 0 || to < from || text.indexOf(END, to + 1) >= 0) {
    throw new Error('The guard block is damaged; restore dist/index.js from the backup.');
  }
  return text.slice(0, from).replace(/\n$/, '') + text.slice(to + END.length).replace(/^\n/, '');
}

// Turns off autosave.json in the guard folder that the installed block names. Does nothing if it was never on.
function switchOff(text) {
  const found = /^ {2}const folder = (".*");$/m.exec(text.slice(text.indexOf(START)));
  const file = found && path.join(JSON.parse(found[1]), 'autosave.json');
  if (file && existsSync(file)) write(file, `${JSON.stringify({ autoCapture: false })}\n`);
}

function write(file, text) {
  const temp = `${file}.guard-${process.pid}`;
  writeFileSync(temp, text, { flag: 'wx' });
  chmodSync(temp, statSync(file).mode);
  renameSync(temp, file);
}

export function run(argv) {
  const [mode, ...rest] = argv;
  const arg = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const plugin = arg('--plugin');
  const guard = arg('--guard');
  const backup = arg('--backup');
  if (!['check', 'apply', 'remove'].includes(mode) || !plugin) throw new Error('Usage: apply.mjs check|apply|remove --plugin <dir> [--guard <dir>] [--backup <dir>]');
  const target = path.join(plugin, 'dist', 'index.js');
  const text = readFileSync(target, 'utf8');
  if (mode === 'remove') {
    if (!text.includes(START)) return [0, 'not installed'];
    const plain = strip(text);
    switchOff(text);
    write(target, plain);
    return [0, 'removed'];
  }
  if (!guard || !path.isAbsolute(guard)) throw new Error('--guard must be an absolute path');
  const missing = GUARD_FILES.filter((name) => !existsSync(path.join(guard, name)));
  if (missing.length) throw new Error(`Guard folder is missing: ${missing.join(', ')}`);
  const wanted = strip(text) + block(guard);
  if (mode === 'check') return text === wanted ? [0, 'installed'] : [1, 'NOT INSTALLED OR CHANGED'];
  if (!backup) throw new Error('apply needs --backup');
  mkdirSync(path.dirname(backup), { recursive: true });
  mkdirSync(backup); // refuses an existing folder, so an earlier backup is never overwritten
  copyFileSync(target, path.join(backup, 'index.js'));
  write(target, wanted);
  return [0, 'applied'];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [code, said] = run(process.argv.slice(2));
    console.log(said);
    process.exitCode = code;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
