// Signs this service in once: to ChatGPT for Hermes' answers, or to Grok for Grok Bot's. Run by the service script's
// SignIn and GrokSignIn. Grok's is the sign-in that xAI offers inside Hermes (x.ai/news/grok-hermes), on the Grok plan.
// It uses the same device sign-in and the same login file as Hermes, so Hermes renews the login by itself. The login is
// separate from the owner's: signing it out in ChatGPT's settings leaves every other login working.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'; // Hermes' own setting (hermes_cli/auth_constants.py).
const GROK = 'https://auth.x.ai';
const GROK_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'; // Also Hermes' own settings.
const GROK_SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const LIMIT_MS = 15 * 60_000;
const text = value => typeof value === 'string' && value.length > 0;

export async function signIn(file, { show = console.log, request = fetch, pause = ms => new Promise(done => setTimeout(done, ms)), clock = Date.now } = {}) {
  if (existsSync(file)) throw new Error('Already signed in');
  const post = async (path, body, form = false) => {
    const response = await request(ISSUER + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    });
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  const start = await post('/api/accounts/deviceauth/usercode', { client_id: CLIENT_ID });
  const { user_code, device_auth_id, interval } = start.body ?? {};
  if (!text(user_code) || !text(device_auth_id)) throw new Error(`No sign-in code (${start.status})`);
  show(`Open ${ISSUER}/codex/device and enter this code: ${user_code}`);
  const end = clock() + LIMIT_MS;
  let approved;
  for (let blips = 0; !approved;) {
    if (clock() >= end) throw new Error('Timed out after 15 minutes');
    await pause(Math.max(3, Number(interval) || 5) * 1000);
    let poll;
    try { poll = await post('/api/accounts/deviceauth/token', { device_auth_id, user_code }); blips = 0; }
    catch { if (++blips > 5) throw new Error('No connection'); continue; }
    if (poll.status === 200) approved = poll.body;
    else if (poll.status !== 403 && poll.status !== 404) throw new Error(`Refused (${poll.status})`); // Those two mean not yet.
  }
  const { authorization_code: code, code_verifier } = approved;
  if (!text(code) || !text(code_verifier)) throw new Error('Incomplete approval');
  const { status, body } = await post('/oauth/token', {
    grant_type: 'authorization_code', code, redirect_uri: `${ISSUER}/deviceauth/callback`, client_id: CLIENT_ID, code_verifier,
  }, true);
  const { access_token, refresh_token } = body ?? {};
  if (!text(access_token) || !text(refresh_token)) throw new Error(`No login (${status})`);
  const now = new Date(clock()).toISOString();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    version: 1, updated_at: now, active_provider: 'openai-codex',
    providers: { 'openai-codex': { tokens: { access_token, refresh_token }, last_refresh: now, auth_mode: 'chatgpt' } },
  }), { flag: 'wx', mode: 0o600 });
}

const onGrok = value => {
  try {
    const { protocol, hostname, username } = new URL(value);
    return protocol === 'https:' && !username && (hostname === 'x.ai' || hostname.endsWith('.x.ai'));
  } catch { return false; }
};

export async function signInGrok(file, { show = console.log, request = fetch, pause = ms => new Promise(done => setTimeout(done, ms)), clock = Date.now } = {}) {
  // Hermes empties a login that xAI has ended. Only such a dead login may be replaced.
  if (existsSync(file) && text(JSON.parse(readFileSync(file, 'utf8'))?.providers?.['xai-oauth']?.tokens?.refresh_token)) throw new Error('Already signed in');
  const send = async (url, form) => {
    const response = await request(url, {
      method: form ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', ...form && { 'content-type': 'application/x-www-form-urlencoded' } },
      ...form && { body: new URLSearchParams(form).toString() },
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const found = await send(`${GROK}/.well-known/openid-configuration`);
  const token_endpoint = found.body?.token_endpoint;
  if (found.status !== 200 || !onGrok(token_endpoint)) throw new Error(`No sign-in service (${found.status})`);
  const start = await send(`${GROK}/oauth2/device/code`, { client_id: GROK_CLIENT_ID, scope: GROK_SCOPE });
  const { device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval } = start.body ?? {};
  if (start.status !== 200 || !text(device_code) || !text(user_code) || !onGrok(verification_uri)) throw new Error(`No sign-in code (${start.status})`);
  show(`Open ${onGrok(verification_uri_complete) ? verification_uri_complete : verification_uri} and check that it shows this code: ${user_code}`);
  const end = clock() + Math.min(LIMIT_MS, (Number(expires_in) || 900) * 1000);
  let wait = Math.max(3, Number(interval) || 5) * 1000;
  let tokens;
  for (let blips = 0; !tokens;) {
    if (clock() >= end) throw new Error('The code ran out');
    await pause(wait);
    let poll;
    try {
      poll = await send(token_endpoint, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: GROK_CLIENT_ID, device_code });
      blips = 0;
    } catch { if (++blips > 5) throw new Error('No connection'); continue; }
    if (poll.status === 200) tokens = poll.body ?? {};
    else if (poll.body?.error === 'slow_down') wait += 5000;
    else if (poll.body?.error !== 'authorization_pending') throw new Error(`Refused (${poll.status})`);
  }
  const { access_token, refresh_token } = tokens;
  if (!text(access_token) || !text(refresh_token)) throw new Error('No login');
  const now = new Date(clock()).toISOString();
  mkdirSync(dirname(file), { recursive: true });
  const whole = `${file}.new-${clock()}`;
  writeFileSync(whole, JSON.stringify({
    version: 1, updated_at: now, active_provider: 'xai-oauth',
    providers: { 'xai-oauth': { tokens: { access_token, refresh_token, token_type: 'Bearer' }, last_refresh: now, auth_mode: 'oauth_device_code', discovery: { token_endpoint } } },
  }), { flag: 'wx', mode: 0o600 });
  renameSync(whole, file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, which, ...rest] = process.argv.slice(2);
    if (!file || rest.length || ![undefined, 'grok'].includes(which)) throw new Error('Unexpected arguments');
    await (which ? signInGrok : signIn)(file);
  } catch (error) {
    process.stderr.write(`Not signed in: ${error?.message ?? 'unknown'}\n`);
    process.exitCode = 1;
  }
}
