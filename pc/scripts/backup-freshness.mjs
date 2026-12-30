import { createHash, createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const sources = [
  { name: 'ward-flow-backup', repo: 'BigSimmo/ward-flow-backup', check: 'release', private: true },
  {
    name: 'agent-backups',
    repo: 'BigSimmo/agent-backups',
    check: 'commit',
    path: 'hermes',
    private: true,
    // Set retired: true after the JOSA-1048 cutover is verified.
  },
  {
    name: 'hermes-r2',
    check: 'r2',
    bucket: 'paperclip-backups',
    prefix: 'hermes/',
    keyPattern: /^hermes\/hermes-daily-\d{8}T\d{6}Z\.enc$/,
    // Reject empty, truncated, or .sha256-sized stubs.
    minBytes: 1024,
    maxAgeHours: 26,
  },
  {
    name: 'hermes-full-r2',
    check: 'r2',
    bucket: 'paperclip-backups',
    prefix: 'hermes/',
    keyPattern: /^hermes\/hermes-(?:monthly|full|weekly)-\d{8}T\d{6}Z\.enc$/,
    // Reject empty, truncated, or .sha256-sized stubs.
    minBytes: 1024,
    maxAgeHours: 192,
  },
];

// A proof run may tighten the R2 age limit to make its alert fire.
export function proofSources(value, config = sources) {
  if (!value) return config;
  const hours = Number(value);
  if (!(hours > 0 && Number.isFinite(hours))) throw new Error('max_age_hours must be a positive number');
  // Never loosen it: the checker trusts the newest run, so a looser one would hide an old backup.
  return config.map(source => source.check === 'r2' ? { ...source, maxAgeHours: Math.min(hours, source.maxAgeHours) } : source);
}

// Read by the automation checker. The verdict survives a later issue-write error.
export const verdictNotes = results => results.map(result =>
  `::notice title=backup-verdict::${result.source} ${result.verdict ?? result.status} newest=${result.newestAt ?? 'none'}`);

// A source nobody could check must not look like a good one.
export const skipNotes = results => results.filter(result => result.status.startsWith('skipped')).map(result =>
  `::warning title=backup-not-checked::${result.source} was not checked (${result.reason ?? result.status}). Its age is unknown.`);

// The run is red when a backup is stale, a check failed, or nothing at all was checked.
export function exitCodeFor(results) {
  if (results.some(result => result.status === 'error' || result.verdict === 'stale')) return 1;
  const active = results.filter(result => result.status !== 'retired');
  return active.length && active.every(result => result.status.startsWith('skipped')) ? 1 : 0;
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
const emptyPayloadHash = sha256('');

function encodeQueryValue(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

function signR2List(host, path, query, { accessKeyId, secretAccessKey }, now) {
  const timestamp = new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = timestamp.slice(0, 8);
  const scope = day + '/auto/s3/aws4_request';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${emptyPayloadHash}\nx-amz-date:${timestamp}\n`;
  const canonicalRequest = ['GET', path, query, canonicalHeaders, signedHeaders, emptyPayloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256(canonicalRequest)].join('\n');
  const signingKey = [day, 'auto', 's3', 'aws4_request'].reduce(hmac, 'AWS4' + secretAccessKey);
  const signature = hmac(signingKey, stringToSign).toString('hex');
  return {
    'x-amz-content-sha256': emptyPayloadHash,
    'x-amz-date': timestamp,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

async function newestR2Object({ bucket, prefix, keyPattern, minBytes }, { fetch, now, credentials }) {
  if (!/^[a-f0-9]{32}$/i.test(credentials.accountId) || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket)) {
    throw new Error('Invalid R2 account ID or bucket');
  }
  const host = credentials.accountId.toLowerCase() + '.r2.cloudflarestorage.com';
  const path = '/' + bucket;
  const signal = AbortSignal.timeout(30_000);
  const seenTokens = new Set();
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const unescapeXml = value => value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => entities[name]);
  let continuation;
  let newest = null;

  // ListObjectsV2 is ordered by key, so compare timestamps across every page.
  for (;;) {
    const params = { 'encoding-type': 'url', 'list-type': '2', prefix: prefix ?? '' };
    if (continuation) params['continuation-token'] = continuation;
    const query = Object.keys(params).sort().map(key => key + '=' + encodeQueryValue(params[key])).join('&');
    const headers = signR2List(host, path, query, credentials, now);
    let response;
    let xml;
    try {
      response = await fetch(`https://${host}${path}?${query}`, {
        method: 'GET', headers, signal, redirect: 'error',
      });
      if (response.ok) xml = await response.text();
    } catch {
      // Transport errors may include the signed request. Keep them out of output.
      throw new Error(signal.aborted ? 'R2 list request timed out' : 'R2 list request failed');
    }
    if (!response.ok) throw new Error('R2 list returned HTTP ' + response.status);

    const list = xml.match(/^\s*(?:<\?xml[^>]*\?>\s*)?<ListBucketResult\b[^>]*>([\s\S]*)<\/ListBucketResult>\s*$/)?.[1];
    const truncated = list?.match(/<IsTruncated>(true|false)<\/IsTruncated>/)?.[1];
    if (!truncated) throw new Error('Invalid R2 list response');
    for (const [, object] of list.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      if (keyPattern) {
        const rawKey = object.match(/<Key>([^<]+)<\/Key>/)?.[1];
        if (!rawKey) continue;
        let decodedKey;
        try {
          decodedKey = decodeURIComponent(unescapeXml(rawKey).replace(/\+/g, '%20'));
        } catch {
          throw new Error('Invalid R2 object key');
        }
        if (!keyPattern.test(decodedKey)) continue;
      }
      if (minBytes !== undefined) {
        const rawSize = object.match(/<Size>(\d+)<\/Size>/)?.[1];
        const size = rawSize === undefined ? NaN : Number(rawSize);
        if (!Number.isSafeInteger(size) || size < minBytes) continue;
      }
      const modified = Date.parse(object.match(/<LastModified>([^<]+)<\/LastModified>/)?.[1]);
      if (!Number.isFinite(modified)) throw new Error('Missing or invalid R2 object timestamp');
      if (newest === null || modified > newest) newest = modified;
    }
    if (truncated === 'false') return newest;
    continuation = list.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
    continuation = continuation ? unescapeXml(continuation) : undefined;
    if (!continuation || seenTokens.has(continuation)) throw new Error('Invalid R2 pagination token');
    seenTokens.add(continuation);
  }
}

const checks = {
  async release(source, read) {
    const release = await read('/releases/latest');
    return release.published_at;
  },
  async commit(source, read) {
    const query = new URLSearchParams({ path: source.path, per_page: '1' });
    const [latest] = await read('/commits?' + query);
    return latest?.commit?.committer?.date;
  },
  r2: newestR2Object,
};

async function findIssue(api, endpoint, title) {
  for (let page = 1; ; page++) {
    const issues = await api(endpoint + '?state=all&per_page=100&page=' + page);
    const match = issues.find(issue => issue.title === title && !issue.pull_request);
    if (match || issues.length < 100) return match;
  }
}

async function syncIssue(api, endpoint, result) {
  const title = 'Backup stale: ' + result.source;
  const issue = await findIssue(api, endpoint, title);

  if (result.status !== 'stale') {
    if (issue?.state === 'open') {
      await api(endpoint + '/' + issue.number, 'PATCH', {
        state: 'closed',
        state_reason: result.status === 'retired' ? 'not_planned' : 'completed',
      });
    }
    return issue?.number;
  }

  const body = [
    'Backup source: ' + (result.repo ?? 'r2://' + result.bucket + '/' + result.prefix),
    'Newest backup: ' + (result.newestAt ?? 'no objects found'),
    'Freshness limit: ' + result.maxAgeHours + ' h.',
  ].join('\n');
  if (!issue) {
    const created = await api(endpoint, 'POST', { title, body });
    return created.number;
  }
  if (issue.state !== 'open' || issue.body !== body) {
    await api(endpoint + '/' + issue.number, 'PATCH', { state: 'open', body });
  }
  return issue.number;
}

export async function monitorBackups({
  sources: config = sources,
  issueRepo,
  issueToken,
  backupReadToken,
  now = Date.now(),
  fetch = globalThis.fetch,
  env = process.env,
}) {
  const credentials = {
    accountId: env.R2_ACCOUNT_ID?.trim(),
    accessKeyId: env.R2_ACCESS_KEY_ID?.trim(),
    secretAccessKey: env.R2_SECRET_ACCESS_KEY?.trim(),
  };
  async function request(path, token, method = 'GET', body) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch('https://api.github.com' + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(method + ' ' + path + ' returned HTTP ' + response.status);
    return response.json();
  }

  const results = [];
  for (const source of config) {
    const isR2 = source.check === 'r2';
    const result = isR2
      ? { source: source.name, bucket: source.bucket, prefix: source.prefix ?? '' }
      : { source: source.name, repo: source.repo };
    results.push(result);
    if (!source.retired) {
      if (isR2 && !Object.values(credentials).every(Boolean)) {
        result.status = 'skipped';
        result.reason = 'no R2 read credentials';
        continue;
      }
      if (!isR2 && source.private && !backupReadToken) {
        result.status = 'skipped: no token';
        continue;
      }
    }

    try {
      if (source.retired) {
        result.status = 'retired';
      } else {
        const check = checks[source.check];
        const read = path => request('/repos/' + source.repo + path, source.private ? backupReadToken : undefined);
        const date = isR2 ? await check(source, { fetch, now, credentials }) : Date.parse(await check(source, read));
        result.maxAgeHours = source.maxAgeHours ?? 36;
        if (date === null) {
          result.newestAt = null;
          result.status = 'stale';
        } else {
          if (!Number.isFinite(date) || date > now) throw new Error('Missing or invalid backup timestamp');
          result.newestAt = new Date(date).toISOString();
          result.ageHours = (now - date) / 3_600_000;
          result.status = result.ageHours > result.maxAgeHours ? 'stale' : 'fresh';
        }
        result.verdict = result.status;
      }
      if (!issueRepo || !issueToken) throw new Error('Missing issue repository or token');
      const api = (path, method, body) => request(path, issueToken, method, body);
      result.issue = await syncIssue(api, '/repos/' + issueRepo + '/issues', result);
    } catch (error) {
      result.status = 'error';
      result.error = error.message;
    }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await monitorBackups({
    sources: proofSources(process.env.MAX_AGE_HOURS),
    issueRepo: process.env.GITHUB_REPOSITORY,
    issueToken: process.env.GITHUB_TOKEN,
    backupReadToken: process.env.BACKUP_READ_TOKEN,
  });
  console.log(JSON.stringify(results, null, 2));
  for (const note of verdictNotes(results)) console.log(note);
  for (const note of skipNotes(results)) console.log(note);
  process.exitCode = exitCodeFor(results);
}
