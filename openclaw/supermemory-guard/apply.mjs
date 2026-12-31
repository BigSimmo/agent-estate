#!/usr/bin/env node
// Put supermemory-guard.mjs in front of an installed OpenClaw Supermemory plugin, check it, or take it out again.
//
//   node apply.mjs check  --plugin <dir> --guard <dir> --config <openclaw.json>
//   node apply.mjs apply  --plugin <dir> --guard <dir> --config <openclaw.json> --backup <new dir>
//   node apply.mjs remove --plugin <dir> --config <openclaw.json> [--guard <dir>] [--allow-unfiltered]
//
// <guard dir> holds supermemory-guard.mjs, patient-filter.mjs and sensitive-patterns.json. Keep it outside the plugin
// folder. Only dist/index.js changes: a marked block is added at its end. `remove` takes out that block and turns off the
// switch in the guard folder (autosave.json), so a later install starts with saving off. If an
// update already dropped the block, only --guard says where that switch is. Taking out an installed block needs --config,
// because without it nothing shows whether the plugin would then send unfiltered.
// The OpenClaw config is only read: apply and check need the plugin's baseUrl to be DEAD_URL already, so that an update
// which drops the block sends nothing. The gateway owns that file, so it is never written here. Nothing is restarted.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEAD_URL, loadCheck } from './supermemory-guard.mjs';

export const START = '/* >>> agent-estate memory guard >>> */';
export const END = '/* <<< agent-estate memory guard <<< */';
const GUARD_FILES = ['supermemory-guard.mjs', 'filter-switches.mjs', 'patient-filter.mjs', 'sensitive-patterns.json'];

// parseConfig and buildCaptureHandler are function declarations in the bundle, so they can be replaced from inside the
// same file before register() runs. A guard that cannot load throws, and the plugin does not load.
export const block = (guard) => `
${START}
{
  const folder = ${JSON.stringify(guard)};
  const load = process.getBuiltinModule("node:module").createRequire(folder + "/");
  const guarded = load(folder + "/supermemory-guard.mjs").installGuard({
    Client: SupermemoryClient, parseConfig, buildCaptureHandler, register: index_default.register, folder
  });
  SupermemoryClient = guarded.Client;
  parseConfig = guarded.parseConfig;
  buildCaptureHandler = guarded.buildCaptureHandler;
  index_default.register = guarded.register;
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

// Turns off autosave.json in `guard`, or in the guard folder that the installed block names. Nothing if it was never on.
function switchOff(text, guard) {
  const found = text.includes(START) && /^ {2}const folder = (".*");$/m.exec(text.slice(text.indexOf(START)));
  const folder = guard ?? (found ? JSON.parse(found[1]) : undefined);
  const file = folder && path.join(folder, 'autosave.json');
  if (file && existsSync(file)) write(file, `${JSON.stringify({ autoCapture: false })}\n`);
}

// True when the plugin's own baseUrl in the OpenClaw config is the dead address. Never repeats what the file holds.
function isDead(file) {
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('--config could not be read as plain JSON (no comments or trailing commas)');
  }
  return config?.plugins?.entries?.['openclaw-supermemory']?.config?.baseUrl === DEAD_URL;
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
  const config = arg('--config');
  const allowUnfiltered = rest.includes('--allow-unfiltered');
  if (!['check', 'apply', 'remove'].includes(mode) || !plugin) throw new Error('Usage: apply.mjs check|apply|remove --plugin <dir> [--guard <dir>] [--config <openclaw.json>] [--backup <dir>] [--allow-unfiltered]');
  const target = path.join(plugin, 'dist', 'index.js');
  const text = readFileSync(target, 'utf8');
  if (mode === 'remove') {
    if (allowUnfiltered && !config) throw new Error('--config <openclaw.json> is required with --allow-unfiltered');
    if (!config && text.includes(START)) {
      throw new Error(`--config <openclaw.json> is required: without it nothing shows that baseUrl is ${DEAD_URL}, and removing the guard could send unfiltered. Nothing was changed.`);
    }
    if (config && !allowUnfiltered && !isDead(config)) {
      throw new Error(`The plugin baseUrl in --config is not ${DEAD_URL}, so removing the guard would send unfiltered. Nothing was changed.`);
    }
    const dead = config ? isDead(config) : undefined;
    if (!text.includes(START)) {
      switchOff(text, guard);
      if (allowUnfiltered && dead === false) {
        return [0, 'not installed; UNFILTERED: baseUrl in --config is not dead (this script never writes openclaw.json)'];
      }
      return [0, guard ? 'not installed; the saving switch is off' : 'not installed; add --guard <dir> to turn the saving switch off too'];
    }
    const plain = strip(text);
    switchOff(text, guard);
    write(target, plain);
    if (allowUnfiltered) {
      return [0, `removed with --allow-unfiltered; ${dead ? `baseUrl (${DEAD_URL}) is still in --config — take it out via the gateway to finish an UNFILTERED undo` : 'UNFILTERED: baseUrl in --config is not dead'} (this script never writes openclaw.json)`];
    }
    return [0, `removed; nothing at all will be sent until baseUrl (${DEAD_URL}) is also taken out of the OpenClaw config, which completes the undo`];
  }
  if (!guard || !path.isAbsolute(guard)) throw new Error('--guard must be an absolute path');
  const missing = GUARD_FILES.filter((name) => !existsSync(path.join(guard, name)));
  if (missing.length) throw new Error(`Guard folder is missing: ${missing.join(', ')}`);
  if (!config) throw new Error('--config <openclaw.json> is required');
  const unset = `plugins.entries["openclaw-supermemory"].config.baseUrl is not ${DEAD_URL}`;
  const dead = isDead(config);
  const wanted = strip(text) + block(guard);
  if (mode === 'check') {
    if (text !== wanted) return [1, 'NOT INSTALLED OR CHANGED'];
    if (!dead) return [1, `NOT INSTALLED: ${unset}`];
    const check = loadCheck(guard);
    return check.blocked ? [0, 'installed'] : [1, `NOT INSTALLED: ${check.reason}`];
  }
  if (!dead) throw new Error(`Set this first: ${unset}`);
  if (!backup) throw new Error('apply needs --backup');
  mkdirSync(path.dirname(backup), { recursive: true });
  mkdirSync(backup); // refuses an existing folder, so an earlier backup is never overwritten
  copyFileSync(target, path.join(backup, 'index.js'));
  write(target, wanted);
  return [0, 'applied'];
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const [code, said] = run(process.argv.slice(2));
    console.log(said);
    process.exitCode = code;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
