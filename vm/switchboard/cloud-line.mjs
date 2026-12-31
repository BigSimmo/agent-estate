// The always-on server's answering line. It answers for the cloud agents and for the Paperclip board only, so they reply with the
// PC busy, asleep or off.
// host.mjs applies the same patient filter, limits and answer rules here as on the PC, which stays the backup.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readEstop } from '../services/paperclip-ops-common.mjs';
import { wakeRecipe } from './agents.mjs';
import { PAGE_REFUSED, readSecret } from './cloud-openclaw.mjs';
import { runLine } from './host.mjs';
import { createDial, createPressure } from './pc-line.mjs';

export const CLOUD_AGENTS = Object.freeze(['hermes-cloud', 'openclaw-cloud', 'openclaw-local', 'paperclip']);
const EXCHANGE = 'https://switchboard-test.joshsimpson.workers.dev';
const PROGRAMS = { 'hermes-cloud': 'cloud-hermes.mjs', openclaw: 'cloud-openclaw.mjs', paperclip: 'cloud-paperclip.mjs' };
// The board isn't an agent, so the PC's list of agents doesn't have it.
const kindOf = agent => agent === 'paperclip' ? agent : wakeRecipe(agent);
const PASSED = /^(PATH|LANG|HOME|SWITCHBOARD_(STATE|RUN|PAPERCLIP_KEY_FILE)|HERMES_CLOUD_SSH_\w+|OPENCLAW_(UPSTREAM_HOST|CLOUD_CONFIG|CLOUD_TOKEN_FILE))$/;
const CANCEL_MS = 1500;
const REFUSED_MS = 30 * 60_000;

export function createCloudRecipes(source, launch = spawn, programs = PROGRAMS, now = Date.now) {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => PASSED.test(name)));
  const busy = new Map();
  const refused = new Map();
  const endGroup = child => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  return {
    // One answer at a time for each real agent. A second one is refused before it starts, so the PC may take it.
    // So is every question for half an hour after the agent's own hosting page turned this server away. Then one tries again.
    start(agent) {
      const kind = CLOUD_AGENTS.includes(agent) && kindOf(agent);
      if (!kind || busy.has(kind) || now() < refused.get(kind)) throw new Error('unavailable');
      const child = launch(process.execPath, [fileURLToPath(new URL(programs[kind], import.meta.url))], {
        env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      busy.set(kind, child);
      const free = () => { if (busy.get(kind) === child) busy.delete(kind); };
      child.once('close', free);
      child.once('close', code => { if (code === PAGE_REFUSED) refused.set(kind, now() + REFUSED_MS); });
      child.once('error', () => { if (!child.pid) free(); });
      return child;
    },
    // OpenClaw's run is on its own server, so its program gets a moment to cancel it there. If it can't, the next question
    // finds the record it left and starts nothing until that run has ended.
    terminate(child, agent) {
      if (kindOf(agent) !== 'openclaw') return endGroup(child);
      child.kill('SIGTERM');
      const timer = setTimeout(endGroup, CANCEL_MS, child);
      child.once('exit', () => clearTimeout(timer));
    },
  };
}

// The server's own emergency stop, looked up before and during every answer. A folder that can't be read means stopped.
// Each agent's own pause is checked by the exchange, on both sides of every answer.
export function cloudStop(file) {
  return agent => {
    try { return !CLOUD_AGENTS.includes(agent) || !statSync(dirname(file)).isDirectory() || readEstop(file).active !== false; }
    catch { return true; }
  };
}

export function readServerLoad() {
  const cores = cpus();
  let total = 0, idle = 0;
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle, cores: cores.length, free: freemem() };
}

export function startCloudLine({
  env = process.env, dial, stopped, onRefused = () => {}, onRecord, readLoad = readServerLoad, ...options
}) {
  const pressure = createPressure();
  const sample = () => { try { pressure.sample(readLoad()); } catch { pressure.sample(null); } };
  sample();
  const timer = setInterval(sample, 1000);
  const line = runLine({
    ...createCloudRecipes(env), dial, stopped, agents: [...CLOUD_AGENTS], loaded: pressure.loaded, load: pressure.load, onRecord,
    safe: text => text.isWellFormed(), maxRuns: 3, ...options,
    onRefused(reason) { clearInterval(timer); onRefused(reason); },
  });
  return { close() { clearInterval(timer); line.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { SWITCHBOARD_KEY_FILE, SWITCHBOARD_STATE, PAPERCLIP_ESTOP_FILE = '/var/lib/paperclip-control/ESTOP' } = process.env;
    if (!statSync(SWITCHBOARD_STATE).isDirectory()) throw new Error('no state folder');
    const line = startCloudLine({
      dial: createDial({ SWITCHBOARD_HOST_TOKEN: readSecret(SWITCHBOARD_KEY_FILE), SWITCHBOARD_URL: EXCHANGE }),
      stopped: cloudStop(PAPERCLIP_ESTOP_FILE),
      // Ids, sizes, times and states only. Never a message.
      onRecord: entry => process.stdout.write(`${JSON.stringify(entry)}\n`),
      onRefused(reason) {
        process.stderr.write(`Cloud line refused: ${reason}.\n`);
        process.exitCode = 80;
      },
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => line.close());
  } catch {
    process.stderr.write('Cloud line could not start.\n');
    process.exitCode = 1;
  }
}
