// Shared patient filter in front of the OpenClaw Supermemory plugin (JOSA-1755).
//
// apply.mjs adds a short block to the end of the plugin's dist/index.js. That block loads this file and calls
// installGuard(). Every text the plugin sends to Supermemory then goes through the shared filter from ai-rules
// (patient-filter.mjs with sensitive-patterns.json beside it, both in this folder):
//   - a save that the filter flags is not sent at all (nothing is masked and sent);
//   - a search that the filter flags is not sent and finds nothing;
//   - a call that holds a hospital number is refused even with no name in it. Each turn is saved into one session, so the
//     name may already be there from an earlier turn, or sit too far away for the filter to pair them;
//   - text with a Health WA mail address in it is refused;
//   - once a session has used a Health WA mail or patient tool, none of it is saved and its memory tools are refused. The
//     same goes for a chat whose helper did, and for a helper of such a chat. Marks are files in mail-sessions here, named
//     by a hash, so they outlast a restart. If this folder can't hold them, automatic saving is off;
//   - every other client call (profile, forget) is checked too, because an agent chooses its ids and tags;
//   - text is checked as written, with invisible characters taken out (the plugin drops some of them before sending), and
//     with nested JSON opened up;
//   - if the filter is missing, broken, on its built-in fallback patterns, or too old to pass the self-test, no text is
//     sent;
//   - automatic saving is on only when the filter passed its self-test AND memory_auto_capture is on (the shared switch
//     file; with none, autosave.json here when it says true or false, else the shared default, on);
//     `apply.mjs remove` turns autosave.json off as well;
//   - the plugin's own `baseUrl` setting in the OpenClaw config is DEAD_URL, an address where nothing listens. Only this
//     guard swaps in the real one, and only with a working filter. An update that drops the block therefore sends
//     nothing anywhere. Without that setting the guard sends nothing either;
//   - the plugin's `debug` setting is forced off, because some of its commands log text before the guard sees it.
// Health probes ("reply with OK") are not saved. No message or error here holds any of the text it checked.
//
// Loaded with require(), so no top-level await in this file.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_OPENCLAW_SWITCHES_PATH = '/data/.openclaw/filter-switches.json';
const _switchesCache = new Map();
const _STAT_REFRESH_MS = 250;
const _SWITCH_DEFAULTS = {
  memory_auto_capture: true,
  memory_patient_filter: true,
};

function _resolveSwitchesPath() {
  const envPath = process.env.JOSH_FILTER_SWITCHES_PATH;
  return (typeof envPath === 'string' && envPath.trim()) ? envPath.trim() : DEFAULT_OPENCLAW_SWITCHES_PATH;
}

function _loadOptionalSwitchesHelper() {
  try {
    const candidate = path.join(path.dirname(fileURLToPath(import.meta.url)), 'filter-switches.mjs');
    if (existsSync(candidate)) {
      return createRequire(import.meta.url)(candidate);
    }
  } catch { /* fall back to inline reader */ }
  return null;
}
const _switchesHelper = _loadOptionalSwitchesHelper();

function _readSwitchState() {
  const filePath = _resolveSwitchesPath();
  if (_switchesHelper) {
    return {
      exists: _switchesHelper.hasSwitchesFile(DEFAULT_OPENCLAW_SWITCHES_PATH),
      values: _switchesHelper.readSwitches(DEFAULT_OPENCLAW_SWITCHES_PATH),
    };
  }
  const now = Date.now();
  const cached = _switchesCache.get(filePath);
  if (cached && now - cached.checkedAt < _STAT_REFRESH_MS) return cached.state;
  let stat;
  try { stat = statSync(filePath); } catch {
    const state = { exists: false, values: _SWITCH_DEFAULTS };
    _switchesCache.set(filePath, { checkedAt: now, sig: null, state });
    return state;
  }
  const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  if (cached && cached.sig === sig) { cached.checkedAt = now; return cached.state; }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    const values = { ..._SWITCH_DEFAULTS };
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const k of Object.keys(_SWITCH_DEFAULTS)) {
        if (typeof parsed[k] === 'boolean') values[k] = parsed[k];
      }
    }
    const state = { exists: true, values };
    _switchesCache.set(filePath, { checkedAt: now, sig, state });
    return state;
  } catch {
    const state = { exists: true, values: _SWITCH_DEFAULTS };
    _switchesCache.set(filePath, { checkedAt: now, sig: null, state });
    return state;
  }
}

export const VERSION = 3;
export const DEAD_URL = 'http://127.0.0.1:9';
export const REAL_URL = 'https://api.supermemory.ai';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRITE_NAME_RE = /^(?:add|batch|create|import|ingest|patch|post|put|remember|save|send|store|update|upload|write)/i;
const KNOWN_WRITES = new Set(['addMemory']);

// Characters nobody sees. The plugin or the server may drop them, which would join up text that looked harmless here.
const INVISIBLE_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\xAD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFF\u{E0000}-\u{E0FFF}]/gu;
// A hospital number by itself: a UMRN (capital letter and seven digits, also inside a file name, but not the start of a
// UUID), or any number labelled as one.
const UMRN_RE = /(?<![A-Za-z0-9])[A-Z]\d{7}(?![A-Za-z0-9])(?!-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})/;
const LABELLED_NUMBER_RE = /(?<![A-Za-z])(?:u?mrn|urn)s?(?:[\s:=#"',|*_[(-]|no\b|num\b|number|value|is\b|\.)*[A-Za-z]?(?:[ -]?\d){6,9}(?![\dA-Za-z])/i;

// A Health WA mail address: the text came from, or is about, work mail.
const WORK_ADDRESS_RE = /@(?:[\w-]+\.)*health\.wa\.gov\.au/i;
// Tools that read Health WA mail or patient records: the local Outlook tools, the Josh Mail connector and search_everywhere (it returns mail snippets), by any prefix.
// mail_notifications only switches alerts, and the Hermes guard leaves it out too.
const PATIENT_TOOL_RE = /^(?!(?:.*_)?mail_notifications$).*(?:outlook|patient|health[_-]?wa|wa[_-]?health|josh[ _-]?mail|(?:^|[^a-z])mail[_-]|documents_search|search[ _-]?everywhere)/is;

const visible = (text) => text.replace(INVISIBLE_RE, '').normalize('NFKC');
// The text as it reads once JSON held inside JSON, to any depth, is opened.
const opened = (text) => visible(text
  .replace(/\\+u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  .replace(/\\+[nrtbf]/g, ' ')
  .replace(/\\+(["'/])/g, '$1'));

// A copy with `change` applied to every string and key. Adds each key and each "key: value" to the lists.
function mapped(value, change, texts, keys, depth = 0, label = '') {
  if (depth > 60) throw new Error('too deep');
  if (typeof value === 'string') { const text = change(value); texts.push(text); return text; }
  if (value === null || typeof value !== 'object') { if (value !== undefined) texts.push(String(value)); return value; }
  if (value instanceof Map || value instanceof Set) return mapped([...value], change, texts, keys, depth + 1, label);
  if (Array.isArray(value)) {
    return value.map((item) => {
      const next = mapped(item, change, texts, keys, depth + 1, label);
      if (label && (next === null || typeof next !== 'object')) texts.push(`${label}: ${next}`); // a list keeps its field's name
      return next;
    });
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    let name = change(key);
    keys.add(name);
    texts.push(name);
    const next = mapped(item, change, texts, keys, depth + 1, name);
    if (next === null || typeof next !== 'object') texts.push(`${name}: ${next}`);
    while (Object.hasOwn(out, name)) name += ' '; // two keys that read the same once cleaned are both kept
    // Not out[name] = next: a key called __proto__ would vanish from the copy.
    Object.defineProperty(out, name, { value: next, enumerable: true, configurable: true, writable: true });
  }
  return out;
}

/** True when `value` must not be sent, read any of three ways: as written, cleaned, and with nested JSON opened. */
// `extra` adds this guard's own hospital number check (part of the patient filter).
// `workAddress` adds the Health WA mail address check (always on per core.md, even when memory_patient_filter is off).
export function flagged(value, stopped, { extra = true, workAddress = true } = {}) {
  const seen = new Set();
  for (const change of [(text) => text, visible, opened]) {
    const texts = [];
    const keys = new Set();
    const view = mapped(value, change, texts, keys);
    const same = JSON.stringify(texts);
    if (seen.has(same)) continue;
    seen.add(same);
    if (stopped(view) || [...keys].some((key) => stopped(key))) return true;
    if (texts.some((text) => (extra && (UMRN_RE.test(text) || LABELLED_NUMBER_RE.test(text))) || (workAddress && WORK_ADDRESS_RE.test(text)))) return true;
  }
  return false;
}

// Made-up values only, put together here so that no file holds a whole one. Returns '' when the filter works.
function selfTest(check, hasCoreNonPatientReason) {
  const number = ['A', '12', '34', '567'].join('');
  const card = ['2', '123', '45670', '1'].join('');
  const patient = `Patient: Jane Citizen, UMRN ${number}`;
  const medicare = { medicare: card };
  const password = `password: ${['Zebra', 'Quartz', '8841'].join('-')}`;
  const mustBlock = {
    'a name beside a hospital number': patient,
    'a name and a hospital number in separate fields': { name: 'Jane Citizen', umrn: number },
    // Josh, 30 Dec 2026: a lone Medicare number is a notice only, so these carry a made-up name.
    'a name and a Medicare number in JSON text': JSON.stringify({ name: 'Jane Citizen', medicareNumber: card }),
    'a name and a Medicare number in fields': { patient: { name: 'Jane Citizen' }, medicare: card },
    'a password': `password: ${['Zebra', 'Quartz', '8841'].join('-')}`,
  };
  const results = {};
  for (const [label, value] of Object.entries(mustBlock)) {
    const result = check(value);
    if (result?.blocked !== true) return `it did not stop ${label}`;
    results[label] = result;
  }
  if (check('The clinic roster is printed on blue paper every second Tuesday.')?.blocked !== false) return 'it stopped an ordinary sentence';
  if (hasCoreNonPatientReason !== undefined) {
    if (typeof hasCoreNonPatientReason !== 'function') return 'it is missing hasCoreNonPatientReason';
    if (!hasCoreNonPatientReason(results['a password'].reasons || [])) return 'hasCoreNonPatientReason did not flag a password';
    if (!hasCoreNonPatientReason(results['a Medicare number in a field'].reasons || [])) return 'hasCoreNonPatientReason did not flag a Medicare number';
    if (hasCoreNonPatientReason(results['a name beside a hospital number'].reasons || [])) return 'hasCoreNonPatientReason flagged a patient-only match';
  }
  return '';
}

// { blocked(value) -> boolean, reason: '' } for a working filter, else { blocked: null, reason }.
export function loadCheck(folder = HERE) {
  try {
    const req = createRequire(import.meta.url);
    const filterPath = path.join(folder, 'patient-filter.mjs');
    delete req.cache[req.resolve(filterPath)];
    const filter = req(filterPath);
    const spec = filter.loadPatientSpec(path.join(folder, 'sensitive-patterns.json'));
    if (!spec || spec.degraded !== false) return { blocked: null, reason: 'patient filter patterns are missing or invalid' };
    if (typeof filter.hasCoreNonPatientReason !== 'function') {
      return { blocked: null, reason: 'patient filter is missing hasCoreNonPatientReason' };
    }
    const check = (value) => filter.checkObjectPatientData(value, { tier: filter.CORE_FILTER_TIER, spec });
    const problem = selfTest(check, filter.hasCoreNonPatientReason);
    if (problem) return { blocked: null, reason: `patient filter failed its self-test: ${problem}` };
    // Anything but a clear "not blocked" counts as blocked.
    const stopped = (value) => {
      const result = check(value);
      return !(result?.blocked === false && !result.degraded);
    };
    // memory_patient_filter off: only the patient rule is lifted. Secrets (outbound_secret_filter, a hard line) and the
    // rest of the shared core filter (card, bank, TFN, Medicare, passport) still stop the text.
    const coreStopped = (value) => {
      const result = check(value);
      if (!result || typeof result !== 'object' || result.degraded) return true;
      if (result.blocked === false) return false;
      const reasons = result.reasons;
      return !Array.isArray(reasons) || reasons.length === 0 || Boolean(filter.hasCoreNonPatientReason(reasons));
    };
    const blocked = (value, { patient = true } = {}) => {
      try { return patient ? flagged(value, stopped) : flagged(value, coreStopped, { extra: false, workAddress: true }); } catch { return true; }
    };
    return { blocked, reason: '' };
  } catch {
    return { blocked: null, reason: 'patient filter could not be loaded' };
  }
}

export function autosaveOn(folder = HERE) {
  try { return JSON.parse(readFileSync(path.join(folder, 'autosave.json'), 'utf8'))?.autoCapture === true; } catch { return false; }
}

// autosave.json's own answer: true or false when it says so, null when it is missing or unreadable.
function autosaveSetting(folder = HERE) {
  try {
    const value = JSON.parse(readFileSync(path.join(folder, 'autosave.json'), 'utf8'))?.autoCapture;
    return typeof value === 'boolean' ? value : null;
  } catch { return null; }
}

// The switch file decides. Without one, an explicit autosave.json still counts; with neither, the shared default
// (memory_auto_capture on, Josh #31, 23 Dec 2026) applies, as the spec says for a missing switch file.
function autoCaptureEnabled(folder = HERE) {
  const { exists, values } = _readSwitchState();
  if (exists) return Boolean(values.memory_auto_capture);
  return autosaveSetting(folder) ?? _SWITCH_DEFAULTS.memory_auto_capture;
}

function patientFilterEnabled() {
  const { exists, values } = _readSwitchState();
  return exists ? Boolean(values.memory_patient_filter) : true;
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

const REMEMBER_RE = /\b(?:remember|note|save|store|keep|prefer|always|never|from now on)\b/i;
const hasText = (value) => (typeof value === 'string' ? value !== '' : Boolean(value) && typeof value === 'object' && Object.entries(value).some(([key, item]) => (!Array.isArray(value) && key !== '') || hasText(item)));

/** The last turn is a health probe: the reply is only a token such as OK, and the message asked for it. */
export function isProbeTurn(messages) {
  if (!Array.isArray(messages)) return false;
  let at = -1;
  messages.forEach((m, i) => { if (m?.role === 'user') at = i; });
  if (at < 0) return false;
  const reply = messages.slice(at + 1).filter((m) => m?.role === 'assistant').map(textOf).join('\n');
  const ask = textOf(messages[at]);
  return PROBE_REPLY_RE.test(reply) && PROBE_ASK_RE.test(ask) && !REMEMBER_RE.test(ask);
}

/** True when a message, or a block in it, is a call to a Health WA mail or patient tool, or its result. */
export function usedPatientTool(value, depth = 0) {
  if (!value || typeof value !== 'object') return false;
  if (depth > 32) return true;
  if (Array.isArray(value)) return value.some((item) => usedPatientTool(item, depth + 1));
  const kind = `${value.type ?? ''} ${value.role ?? ''}`;
  if (/tool|call/i.test(kind) && [value.name, value.toolName, value.tool_name].some((name) => typeof name === 'string' && PATIENT_TOOL_RE.test(name))) return true;
  return usedPatientTool(value.content, depth + 1);
}

// Chats that used such a tool, by session id and by chat (sessionKey). The messages are checked too, but compaction
// drops old ones. A helper's chat and the chat that started it share their marks: mail text can pass either way.
function sessionMarks(folder) {
  const dir = path.join(folder, 'mail-sessions');
  const held = new Set();
  let probeOk = true;
  let failedOp = false;
  const nameOf = (kind, value) => createHash('sha256').update(`${kind}:${value}`).digest('hex');
  const probeWrite = () => {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(path.join(dir, 'can-write'), '', { mode: 0o600 }); probeOk = true; } catch { probeOk = false; }
    return probeOk;
  };
  const write = (name, text = '') => {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(path.join(dir, name), text, { mode: 0o600 }); } catch { failedOp = true; }
  };
  const marked = (name) => held.has(name) || existsSync(path.join(dir, name));
  // The chat itself and the chats that started it, nearest first.
  const line = (name) => {
    const names = [];
    for (let next = name; next && !names.includes(next);) {
      names.push(next);
      const link = path.join(dir, `${next}.from`);
      next = '';
      try { if (existsSync(link)) next = readFileSync(link, 'utf8'); } catch { failedOp = true; }
    }
    return names;
  };
  const mark = (name) => { if (!marked(name)) write(name); held.add(name); };
  const namesOf = ({ id, key }) => [...(id ? [nameOf('id', id)] : []), ...(key ? line(nameOf('chat', key)) : [])];
  probeWrite();
  return {
    works: () => !failedOp && (probeOk || probeWrite()),
    has: (chat) => namesOf(chat).some(marked),
    add: (chat) => namesOf(chat).forEach(mark),
    helper(child, parent) {
      const [from, to] = [nameOf('chat', child), nameOf('chat', parent)];
      const early = marked(from); // the helper may have started before we heard of it
      write(`${from}.from`, to);
      if (early) line(to).forEach(mark);
    },
    // A chat that starts afresh. The old session id keeps its mark.
    clear(key) {
      const name = nameOf('chat', key);
      held.delete(name);
      try { rmSync(path.join(dir, name), { force: true }); } catch { failedOp = true; }
    },
  };
}

function extractBaseUrl(args) {
  // Legacy plugin constructor passes (apiKey, containerTag, baseUrl); v5 may pass a single options object.
  if (args.length >= 3 && args[2] !== undefined) return args[2];
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    const lower = args[0].baseUrl;
    const upper = args[0].baseURL;
    const hasLower = lower !== undefined;
    const hasUpper = upper !== undefined;
    if (hasLower && hasUpper && lower !== upper) return undefined;
    if (hasLower) return lower;
    if (hasUpper) return upper;
  }
  return undefined;
}

/**
 * Wrap the plugin in place. Returns the replacements for its client class, parseConfig, buildCaptureHandler
 * and register.
 * Throws when the plugin is not the shape we know, which stops the plugin from loading.
 */
export function installGuard({ Client, parseConfig, buildCaptureHandler, register, folder = HERE, warn = (m) => console.warn(m) }) {
  const proto = Client?.prototype;
  if (!proto || typeof parseConfig !== 'function' || typeof buildCaptureHandler !== 'function' || typeof register !== 'function') throw new Error('memory guard: unknown plugin shape');
  if (Object.hasOwn(proto, 'memoryGuardVersion')) throw new Error('memory guard: already installed');
  for (const name of ['addMemory', 'search', 'getProfile']) {
    if (typeof proto[name] !== 'function') throw new Error(`memory guard: the client has no ${name}`);
  }
  const unknown = Object.getOwnPropertyNames(proto).filter((n) => WRITE_NAME_RE.test(n) && !KNOWN_WRITES.has(n));
  if (unknown.length) throw new Error(`memory guard: unknown client writes: ${unknown.join(', ')}`);

  const { blocked, reason } = loadCheck(folder);
  if (!blocked) warn(`supermemory guard: ${reason}; nothing will be sent and automatic saving is off`);
  const builtWith = new WeakMap(); // client -> the address it was built with
  // The filter must work whatever memory_patient_filter says: with it off the secret check still runs.
  const closed = (client) => (!blocked ? reason : builtWith.get(client) === REAL_URL ? '' : 'the client was not built with the Supermemory address');
  const refuse = (client, args) => {
    const why = closed(client);
    if (why) return why;
    if (patientFilterEnabled()) return blocked(args) ? 'the patient filter stopped this text' : '';
    return blocked(args, { patient: false }) ? 'the secret filter stopped this text' : '';
  };
  const { addMemory, search, getProfile } = proto;
  // Everything else the client can do. Its own debug log would hold the text, so this runs first.
  for (const name of Object.getOwnPropertyNames(proto)) {
    const call = Object.getOwnPropertyDescriptor(proto, name).value;
    // getContainerTag and getNamespace only read a setting back.
    if (['constructor', 'addMemory', 'search', 'getProfile', 'getContainerTag', 'getNamespace'].includes(name) || typeof call !== 'function') continue;
    proto[name] = function guardedCall(...args) {
      const why = hasText(args) ? refuse(this, args) : closed(this);
      if (why) throw new Error(`Not sent: ${why}`);
      return call.apply(this, args);
    };
  }

  proto.addMemory = async function guardedAddMemory(...args) {
    const why = refuse(this, args);
    if (why) throw new Error(`Not saved: ${why}`);
    return addMemory.apply(this, args);
  };
  proto.search = async function guardedSearch(...args) {
    const why = refuse(this, args);
    if (why) { warn(`supermemory guard: search not sent: ${why}`); return []; }
    return search.apply(this, args);
  };
  // The older API sends the query with the profile request, so a refused query is left out; the profile itself still loads.
  proto.getProfile = async function guardedGetProfile(query, ...rest) {
    const tagWhy = hasText(rest) ? refuse(this, rest) : closed(this);
    if (tagWhy) throw new Error(`Not sent: ${tagWhy}`);
    const why = query ? refuse(this, [query]) : '';
    if (why) warn(`supermemory guard: search not sent: ${why}`);
    return getProfile.call(this, why ? undefined : query, ...rest);
  };
  Object.defineProperty(proto, 'memoryGuardVersion', { value: VERSION });

  const marks = sessionMarks(folder);
  if (!marks.works()) warn('supermemory guard: this folder cannot hold work mail marks; automatic saving is off');
  const chatOf = (ctx) => ({ id: ctx?.sessionId, key: ctx?.sessionKey });
  const watchTools = (event, ctx) => {
    const name = String(event?.toolName ?? '');
    if (PATIENT_TOOL_RE.test(name)) marks.add(chatOf(ctx));
    else if (/supermemory/i.test(name) && marks.has(chatOf(ctx))) {
      return { block: true, blockReason: 'Memory is off for a session that used work mail or patient records.' };
    }
    return undefined;
  };

  // Compaction gives the chat a new session id. The chat's own mark covers it even if this hook never runs, for example
  // after a crash. Only a fresh start clears that mark.
  const endOfSession = (event, ctx) => {
    const [id, key, next] = [event?.sessionId ?? ctx?.sessionId, event?.sessionKey ?? ctx?.sessionKey, event?.nextSessionId];
    if (['new', 'reset', 'idle', 'daily', 'deleted'].includes(event?.reason)) {
      if (key && (event.nextSessionKey ?? key) === key) marks.clear(key);
    } else if (next && marks.has({ id, key })) marks.add({ id: next });
  };
  const helperStarted = (event, ctx) => {
    const [child, parent] = [event?.childSessionKey ?? ctx?.childSessionKey, ctx?.requesterSessionKey];
    if (child && parent) marks.helper(child, parent);
  };
  const mayCapture = (messages, ctx) => {
    const used = usedPatientTool(messages);
    if (used) marks.add(chatOf(ctx));
    const isMarked = marks.has(chatOf(ctx));
    return autoCaptureEnabled(folder) && !used && !isMarked && !isProbeTurn(messages) && marks.works();
  };

  return {
    register(api) {
      if (typeof api?.on === 'function') {
        api.on('before_tool_call', watchTools);
        api.on('session_end', endOfSession);
        api.on('subagent_spawned', helperStarted);
      }
      return register.call(this, api);
    },
    status: { version: VERSION, filterOk: Boolean(blocked), reason },
    Client: class extends Client {
      constructor(...args) { super(...args); builtWith.set(this, extractBaseUrl(args)); }
    },
    parseConfig: (raw, ...rest) => {
      const armed = raw?.baseUrl === DEAD_URL;
      if (blocked && !armed) warn(`supermemory guard: set the plugin's baseUrl to ${DEAD_URL}; nothing will be sent until then`);
      const open = Boolean(blocked) && armed;
      // The real address goes in before parsing, so the plugin picks its API version from it and not from the dead one.
      const cfg = parseConfig(open ? { ...raw, baseUrl: REAL_URL } : raw, ...rest);
      return { ...cfg, baseUrl: open ? REAL_URL : DEAD_URL, autoCapture: open && marks.works() && autoCaptureEnabled(folder), debug: false };
    },
    buildCaptureHandler: (...args) => {
      const handler = buildCaptureHandler(...args);
      return async (event, ctx) => (mayCapture(event?.messages, ctx) ? handler(event, ctx) : undefined);
    },
  };
}
