// Codex's and Hermes Local's text-only answers from the always-on server, on its own login to the owner's ChatGPT plan.
// The answer code is the PC's own (hermes-answer.py). If it can't answer, Hermes Cloud is asked, as before 31 Dec 2026.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LOCAL_LABEL, ask as askHermesCloud } from './cloud-hermes.mjs';

export const LABEL = '[Hermes Local, answered by the Paperclip server, text only] ';
const MAX_BYTES = 16_384;
// host.mjs allows 90 seconds in all, so this leaves time to ask Hermes Cloud.
const LIMIT_MS = 35_000;
const USED_UP = 75;
// Root's folder, made by cloud-chatgpt-install.sh. The login is the line's own, because Hermes renews it.
const programFolder = env => join(env.SWITCHBOARD_PLANS ?? '/opt/switchboard-agents', 'chatgpt');
const loginFolder = env => join(env.SWITCHBOARD_STATE ?? '', 'chatgpt');

export const hasChatgpt = env => Boolean(env.SWITCHBOARD_STATE)
  && [join(programFolder(env), 'ready'), join(loginFolder(env), 'hermes', 'auth.json')].every(name => existsSync(name));

function own(question, env, launch, limit) {
  const root = programFolder(env);
  return new Promise(resolve => {
    const child = launch(join(root, 'python', 'bin', 'python3.14'),
      ['-I', '-B', '-X', 'utf8', fileURLToPath(new URL('./hermes-server-answer.py', import.meta.url)), root], {
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: loginFolder(env), LOCALAPPDATA: loginFolder(env) },
        shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), limit);
    child.stdout.setEncoding('utf8').on('data', part => { if (output.length <= 2 * MAX_BYTES) output += part; });
    child.once('error', () => { clearTimeout(timer); resolve({ code: 1 }); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return resolve({ code: code ?? 1 });
      try {
        const { text: said } = JSON.parse(output);
        resolve(typeof said === 'string' && said.trim() ? { code, said } : { code: 1 });
      } catch { resolve({ code: 1 }); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(question);
  });
}

export async function answer(agent, question, {
  env = process.env, launch = spawn, limit = LIMIT_MS, fallback = askHermesCloud, write = output => process.stdout.write(output),
} = {}) {
  if (!['codex', 'hermes-local'].includes(agent) || !question.trim() || Buffer.byteLength(question) > MAX_BYTES) return 1;
  const local = agent === 'hermes-local';
  const { code, said } = await own(question, env, launch, limit);
  if (code === 0) {
    write(`${JSON.stringify({ text: (local ? LABEL : '') + said, tools: [] })}\n`);
    return 0;
  }
  // Hermes Cloud uses the same plan, so it has nothing left either.
  return code === USED_UP ? code : fallback(question, env, spawn, local ? LOCAL_LABEL : '');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await text(process.stdin).then(question => answer(process.argv[2], question)).catch(() => 1);
}
