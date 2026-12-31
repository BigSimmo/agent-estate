// Hermes Cloud's text-only answer from the always-on server, over the SSH login that its Paperclip worker already uses.
// The reviewed Python and its limits are the same as on the PC's route (hermes-cloud-ssh.mjs).
import { spawn } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { REMOTE_COMMAND, frame } from './hermes-cloud-ssh.mjs';

// The same settings and the same pinned host key as the worker's own login (dispatch-cloud.mjs, sshArgs).
export function hermesArgs(env) {
  const { HERMES_CLOUD_SSH_HOST: host, HERMES_CLOUD_SSH_USER: user, HERMES_CLOUD_SSH_KEY_FILE: key, HERMES_CLOUD_SSH_KNOWN_HOSTS: known } = env;
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host) || !/^([a-z_][a-z0-9_-]*)?$/i.test(user ?? '') || !known?.startsWith('/')) {
    throw new Error('Unexpected SSH settings');
  }
  const options = [
    'BatchMode=yes', 'StrictHostKeyChecking=yes', `UserKnownHostsFile=${known}`, 'ClearAllForwardings=yes', 'ForwardAgent=no',
    'IdentityAgent=none', 'IdentitiesOnly=yes', 'ConnectTimeout=10', 'ServerAliveInterval=10', 'ServerAliveCountMax=2',
    // With no key file the login is Tailscale's own, so no key is offered at all.
    ...(key ? [] : ['PubkeyAuthentication=no']),
  ];
  return ['-T', ...options.flatMap(option => ['-o', option]), ...(key ? ['-i', key] : []), user ? `${user}@${host}` : host, REMOTE_COMMAND];
}

// On the PC, Hermes Local answers for itself, so host.mjs puts no label on its replies. Codex's label already names the Hermes model.
export const LOCAL_LABEL = '[Hermes Local, answered by Hermes Cloud, text only] ';

// 75 (subscription limit) passes through. Every other failure, including ssh's own 255, is 1.
export function ask(prompt, env = process.env, launch = spawn, label = '', write = output => process.stdout.write(output)) {
  const input = frame(prompt);
  return new Promise(resolve => {
    const child = launch(env.HERMES_CLOUD_SSH_EXE || 'ssh', hermesArgs(env), { shell: false, stdio: ['pipe', label ? 'pipe' : 'inherit', 'ignore'] });
    let output = '';
    if (label) child.stdout.setEncoding('utf8').on('data', part => { if (output.length <= 8192) output += part; });
    child.once('error', () => resolve(1));
    child.once('close', code => {
      if (code !== 0 || !label) return resolve(code === 0 || code === 75 ? code : 1);
      try {
        const { text: said, ...rest } = JSON.parse(output);
        if (typeof said !== 'string' || !said.trim()) return resolve(1);
        write(`${JSON.stringify({ text: label + said, ...rest })}\n`);
        resolve(0);
      } catch { resolve(1); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await text(process.stdin).then(prompt => ask(prompt, process.env, spawn, process.argv[2] === 'hermes-local' ? LOCAL_LABEL : '')).catch(() => 1);
}
