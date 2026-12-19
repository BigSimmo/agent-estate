import { pathToFileURL } from 'node:url';

const sources = [
  { name: 'ward-flow-backup', repo: 'BigSimmo/ward-flow-backup', check: 'release', private: true },
  {
    name: 'openclaw-backups-enc',
    repo: 'BigSimmo/openclaw-backups-enc',
    check: 'commit',
    path: 'hermes/',
    private: true,
    // Set retired: true after the JOSA-1048 cutover is verified.
  },
];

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

  if (result.status === 'fresh') {
    if (issue?.state === 'open') {
      await api(endpoint + '/' + issue.number, 'PATCH', { state: 'closed', state_reason: 'completed' });
    }
    return issue?.number;
  }

  const body = [
    'Backup source: ' + result.repo,
    'Newest backup: ' + result.newestAt,
    'Backup age: ' + result.ageHours.toFixed(2) + ' h (limit ' + result.maxAgeHours + ' h).',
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
}) {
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
    const result = { source: source.name, repo: source.repo };
    results.push(result);
    if (source.retired) {
      result.status = 'retired';
      continue;
    }
    if (source.private && !backupReadToken) {
      result.status = 'skipped: no token';
      continue;
    }

    try {
      const check = checks[source.check];
      const read = path => request('/repos/' + source.repo + path, source.private ? backupReadToken : undefined);
      const date = Date.parse(await check(source, read));
      if (!Number.isFinite(date) || date > now) throw new Error('Missing or invalid backup timestamp');
      result.newestAt = new Date(date).toISOString();
      result.ageHours = (now - date) / 3_600_000;
      result.maxAgeHours = source.maxAgeHours ?? 36;
      result.status = result.ageHours > result.maxAgeHours ? 'stale' : 'fresh';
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
    issueRepo: process.env.GITHUB_REPOSITORY,
    issueToken: process.env.GITHUB_TOKEN,
    backupReadToken: process.env.BACKUP_READ_TOKEN,
  });
  console.log(JSON.stringify(results, null, 2));
  if (results.some(result => result.status === 'error')) process.exitCode = 1;
}
