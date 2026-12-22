// Shared patient filter in front of the OpenClaw Supermemory plugin (JOSA-1755).
//
// apply.mjs adds a short block to the end of the plugin's dist/index.js. That block loads this file and calls
// installGuard(). Every text the plugin sends to Supermemory then goes through the shared filter from ai-rules
// (patient-filter.mjs with sensitive-patterns.json beside it, both in this folder):
//   - a save that the filter flags is not sent at all (nothing is masked and sent);
//   - a search that the filter flags is not sent and finds nothing;
//   - if the filter is missing, broken, on its built-in fallback patterns, or too old to pass the self-test, no save or
//     search is sent;
//   - automatic saving is on only when the filter passed its self-test AND autosave.json here says {"autoCapture": true}.
//     The plugin's own autoCapture stays false in the OpenClaw config, so an update that drops the block leaves it off.
// Health probes ("reply with OK") are not saved. No message or error here holds any of the text it checked.
//
// Loaded with require(), so no top-level await in this file.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VERSION = 1;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRITE_NAME_RE = /^(?:add|batch|create|import|ingest|patch|post|put|remember|save|send|store|update|upload|write)/i;
const KNOWN_WRITES = new Set(['addMemory']);

// Made-up values only, put together here so that no file holds a whole one. Returns '' when the filter works.
function selfTest(check) {
  const number = ['A', '12', '34', '567'].join('');
  const card = ['2', '123', '45670', '1'].join('');
  const mustBlock = {
    'a name beside a hospital number': `Patient: Jane Citizen, UMRN ${number}`,
    'a name and a hospital number in separate fields': { name: 'Jane Citizen', umrn: number },
    'a Medicare number in JSON text': JSON.stringify({ medicareNumber: card }),
    'a Medicare number in a field': { medicare: card },
    'a password': `password: ${['Zebra', 'Quartz', '8841'].join('-')}`,
  };
  for (const [label, value] of Object.entries(mustBlock)) {
    if (check(value)?.blocked !== true) return `it did not stop ${label}`;
  }
  if (check('The clinic roster is printed on blue paper every second Tuesday.')?.blocked !== false) return 'it stopped an ordinary sentence';
  return '';
}

// { blocked(value) -> boolean, reason: '' } for a working filter, else { blocked: null, reason }.
export function loadCheck(folder = HERE) {
  try {
    const filter = createRequire(import.meta.url)(path.join(folder, 'patient-filter.mjs'));
    const spec = filter.loadPatientSpec(path.join(folder, 'sensitive-patterns.json'));
    if (!spec || spec.degraded !== false) return { blocked: null, reason: 'patient filter patterns are missing or invalid' };
    const check = (value) => filter.checkObjectPatientData(value, { tier: filter.CORE_FILTER_TIER, spec });
    const problem = selfTest(check);
    if (problem) return { blocked: null, reason: `patient filter failed its self-test: ${problem}` };
    // Anything but a clear "not blocked" counts as blocked.
    const blocked = (value) => {
      try {
        const result = check(value);
        return !(result?.blocked === false && !result.degraded);
      } catch { return true; }
    };
    return { blocked, reason: '' };
  } catch {
    return { blocked: null, reason: 'patient filter could not be loaded' };
  }
}

export function autosaveOn(folder = HERE) {
  try { return JSON.parse(readFileSync(path.join(folder, 'autosave.json'), 'utf8'))?.autoCapture === true; } catch { return false; }
}

const textOf = (message) => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : '';
};
const TOKEN = '(?:GATE[-_ ]?OK|HEARTBEAT[-_ ]?OK|HEALTH[-_ ]?OK|OK|PONG)';
const PROBE_REPLY_RE = new RegExp(`^[\\s"'\`*]*${TOKEN}[\\s.!"'\`*]*$`, 'i');
const PROBE_ASK_RE = new RegExp(
  `\\b(?:reply|respond|answer|return|output|say)\\b[^\\n]{0,60}\\b${TOKEN}\\b|\\b(?:health|liveness|connection|gate)[- ]?(?:check|probe|test)\\b|^\\s*ping\\b`, 'i');

/** The last turn is a health probe: the reply is only a token such as OK, and the message asked for it. */
export function isProbeTurn(messages) {
  if (!Array.isArray(messages)) return false;
  let at = -1;
  messages.forEach((m, i) => { if (m?.role === 'user') at = i; });
  if (at < 0) return false;
  const reply = messages.slice(at + 1).filter((m) => m?.role === 'assistant').map(textOf).join('\n');
  return PROBE_REPLY_RE.test(reply) && PROBE_ASK_RE.test(textOf(messages[at]));
}

/**
 * Wrap the plugin in place. Returns the replacements for its parseConfig and buildCaptureHandler.
 * Throws when the plugin is not the shape we know, which stops the plugin from loading.
 */
export function installGuard({ Client, parseConfig, buildCaptureHandler, folder = HERE, warn = (m) => console.warn(m) }) {
  const proto = Client?.prototype;
  if (!proto || typeof parseConfig !== 'function' || typeof buildCaptureHandler !== 'function') throw new Error('memory guard: unknown plugin shape');
  if (Object.hasOwn(proto, 'memoryGuardVersion')) throw new Error('memory guard: already installed');
  for (const name of ['addMemory', 'search', 'getProfile']) {
    if (typeof proto[name] !== 'function') throw new Error(`memory guard: the client has no ${name}`);
  }
  const unknown = Object.getOwnPropertyNames(proto).filter((n) => WRITE_NAME_RE.test(n) && !KNOWN_WRITES.has(n));
  if (unknown.length) throw new Error(`memory guard: unknown client writes: ${unknown.join(', ')}`);

  const { blocked, reason } = loadCheck(folder);
  if (!blocked) warn(`supermemory guard: ${reason}; nothing will be sent and automatic saving is off`);
  const refuse = (args) => (!blocked ? reason : blocked(args) ? 'the patient filter stopped this text' : '');
  const { addMemory, search, getProfile } = proto;

  proto.addMemory = async function guardedAddMemory(...args) {
    const why = refuse(args);
    if (why) throw new Error(`Not saved: ${why}`);
    return addMemory.apply(this, args);
  };
  proto.search = async function guardedSearch(...args) {
    const why = refuse(args);
    if (why) { warn(`supermemory guard: search not sent: ${why}`); return []; }
    return search.apply(this, args);
  };
  // The older API sends the query with the profile request, so a refused query is left out; the profile itself still loads.
  proto.getProfile = async function guardedGetProfile(query, ...rest) {
    const why = query ? refuse([query]) : '';
    if (why) warn(`supermemory guard: search not sent: ${why}`);
    return getProfile.call(this, why ? undefined : query, ...rest);
  };
  Object.defineProperty(proto, 'memoryGuardVersion', { value: VERSION });

  return {
    status: { version: VERSION, filterOk: Boolean(blocked), reason },
    parseConfig: (...args) => ({ ...parseConfig(...args), autoCapture: Boolean(blocked) && autosaveOn(folder) }),
    buildCaptureHandler: (...args) => {
      const handler = buildCaptureHandler(...args);
      return async (event, ctx) => (isProbeTurn(event?.messages) ? undefined : handler(event, ctx));
    },
  };
}
