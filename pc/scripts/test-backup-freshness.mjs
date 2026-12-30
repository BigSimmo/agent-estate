import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exitCodeFor, monitorBackups, proofSources, skipNotes, verdictNotes } from './backup-freshness.mjs';

const now = Date.parse('2026-12-20T00:00:00Z');
const issueRepo = 'BigSimmo/agent-estate';
const sources = [
  { name: 'release backup', repo: 'example/releases', check: 'release' },
  { name: 'Hermes backup', repo: 'example/commits', check: 'commit', path: 'hermes' },
  { name: 'retired backup', repo: 'example/retired', check: 'commit', retired: true },
  { name: 'private backup', repo: 'example/private', check: 'release', private: true },
];

test('reports freshness, retirement and missing credentials and reconciles one issue per source', async () => {
  const issues = [
    { number: 1, title: 'Backup stale: release backup', state: 'open' },
    { number: 2, title: 'Backup stale: retired backup', state: 'open' },
  ];
  const writes = [];
  let commitDate = '2026-12-18T00:00:00Z';
  const fetch = async (url, { method, headers, body }) => {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    if (pathname === '/repos/example/releases/releases/latest') {
      assert.equal(headers.Authorization, undefined);
      return Response.json({ published_at: '2026-12-19T12:00:00Z' });
    }
    if (pathname === '/repos/example/commits/commits') {
      assert.equal(headers.Authorization, undefined);
      assert.equal(searchParams.get('path'), 'hermes');
      assert.equal(searchParams.get('per_page'), '1');
      return Response.json([{ commit: { committer: { date: commitDate } } }]);
    }
    if (pathname === '/repos/example/private/releases/latest') {
      assert.equal(headers.Authorization, 'Bearer mock-backup-read-token');
      return Response.json({ published_at: '2026-12-19T12:00:00Z' });
    }
    assert.equal(headers.Authorization, 'Bearer mock-issues-token');
    const path = '/repos/' + issueRepo + '/issues';
    if (pathname === path && method === 'GET') {
      assert.equal(searchParams.get('state'), 'all');
      return Response.json(issues);
    }
    const update = JSON.parse(body);
    writes.push([method, pathname, update]);
    if (pathname === path && method === 'POST') {
      const issue = { ...update, number: 3, state: 'open' };
      issues.push(issue);
      return Response.json(issue, { status: 201 });
    }
    assert.equal(method, 'PATCH');
    const issue = issues.find(({ number }) => pathname === path + '/' + number);
    assert.ok(issue);
    return Response.json(Object.assign(issue, update));
  };
  const run = backupReadToken => monitorBackups({
    sources, issueRepo, issueToken: 'mock-issues-token', backupReadToken, now, fetch,
  });
  const first = await run();
  assert.deepEqual(first.map(({ status }) => status), [
    'fresh', 'stale', 'retired', 'skipped: no token',
  ]);
  assert.equal(first[0].ageHours, 12);
  assert.equal(first[1].ageHours, 48);
  assert.deepEqual(writes.map(([method]) => method), ['PATCH', 'POST', 'PATCH']);
  assert.equal(issues[0].state, 'closed');
  assert.equal(issues[1].state, 'closed');
  assert.equal(issues[1].state_reason, 'not_planned');
  assert.equal(issues[2].title, 'Backup stale: Hermes backup');

  // A later stale backup updates the same issue, then recovery closes it.
  commitDate = '2026-12-18T06:00:00Z';
  await run();
  assert.equal(writes.at(-1)[0], 'PATCH');
  assert.match(issues[2].body, /2026-12-18T06:00:00/);
  commitDate = '2026-12-18T12:00:00Z';
  assert.equal((await run())[1].status, 'fresh');
  assert.equal(issues[2].state, 'closed');
  commitDate = '2026-12-18T11:00:00Z';
  assert.equal((await run())[1].status, 'stale');
  assert.equal(issues[2].state, 'open');
  assert.equal(writes.filter(([method]) => method === 'POST').length, 1);
  assert.equal((await run('mock-backup-read-token'))[3].status, 'fresh');
});

const r2Source = {
  name: 'hermes-r2', check: 'r2', bucket: 'paperclip-backups', prefix: 'hermes/', maxAgeHours: 36,
};
const r2Env = {
  R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  R2_ACCESS_KEY_ID: 'mock-access-key',
  R2_SECRET_ACCESS_KEY: 'mock-secret-key',
};
const r2Origin = 'https://' + r2Env.R2_ACCOUNT_ID + '.r2.cloudflarestorage.com';

function listing(dates, nextToken) {
  const objects = dates.map(date => `<Contents><LastModified>${date}</LastModified></Contents>`).join('');
  const token = nextToken ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : '';
  return new Response(`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
    <IsTruncated>${Boolean(nextToken)}</IsTruncated>${objects}${token}
  </ListBucketResult>`);
}

async function runR2(fetch, env = r2Env) {
  const [result] = await monitorBackups({
    sources: [r2Source], issueRepo, issueToken: 'mock-issues-token', now, env, fetch,
  });
  return result;
}

test('R2 selects the newest LastModified across pages and signs the first request', async () => {
  const requests = [];
  const result = await runR2(async (url, options) => {
    if (url.startsWith('https://api.github.com/')) return Response.json([]);
    requests.push({ url, ...options });
    return requests.length === 1
      ? listing(['2026-12-18T00:00:00Z'], 'next+/=&amp;')
      : listing(['2026-12-19T12:00:00Z', '2026-12-18T12:00:00Z']);
  });
  assert.equal(result.status, 'fresh');
  assert.equal(result.newestAt, '2026-12-19T12:00:00.000Z');
  assert.equal(result.ageHours, 12);
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.equal(first.url, r2Origin + '/paperclip-backups?encoding-type=url&list-type=2&prefix=hermes%2F');
  assert.equal(second.url, r2Origin + '/paperclip-backups?continuation-token=next%2B%2F%3D%26&encoding-type=url&list-type=2&prefix=hermes%2F');
  assert.equal(first.method, 'GET');
  assert.equal(first.redirect, 'error');
  assert.ok(first.signal instanceof AbortSignal);
  assert.equal(first.signal, second.signal);
  assert.equal(first.headers['x-amz-date'], '20261220T000000Z');
  // Reference signature generated with botocore 1.45.5 S3SigV4Auth and the fixture above.
  assert.equal(first.headers.Authorization,
    'AWS4-HMAC-SHA256 Credential=mock-access-key/20261220/auto/s3/aws4_request, ' +
    'SignedHeaders=host;x-amz-content-sha256;x-amz-date, ' +
    'Signature=91495fd17bef2e1218d5bee36986ccb46b95ea9921e75dda80fc3b44e9e99da6');
  assert.notEqual(second.headers.Authorization, first.headers.Authorization);
});

for (const [scenario, dates, expectedNewest] of [
  ['old object', ['2026-12-18T00:00:00Z'], '2026-12-18T00:00:00.000Z'],
  ['empty prefix', [], null],
]) {
  test(`R2 reports a stale ${scenario} and opens a GitHub issue`, async () => {
    const writes = [];
    const result = await runR2(async (url, { method, headers, body }) => {
      if (url.startsWith(r2Origin)) return listing(dates);
      assert.equal(headers.Authorization, 'Bearer mock-issues-token');
      if (method === 'GET') return Response.json([]);
      writes.push(JSON.parse(body));
      return Response.json({ number: 42 });
    });
    assert.equal(result.status, 'stale');
    assert.equal(result.newestAt, expectedNewest);
    assert.equal(result.issue, 42);
    assert.deepEqual(writes, [{
      title: 'Backup stale: hermes-r2',
      body: 'Backup source: r2://paperclip-backups/hermes/\n' +
        `Newest backup: ${expectedNewest ?? 'no objects found'}\nFreshness limit: 36 h.`,
    }]);
  });
}

test('R2 skips when any credential is missing and makes no requests', async () => {
  for (const key of Object.keys(r2Env)) {
    let requests = 0;
    const result = await runR2(async () => { requests++; }, { ...r2Env, [key]: undefined });
    assert.equal(requests, 0);
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no R2 read credentials');
  }
});

test('R2 output excludes credentials, signed headers, and raw provider errors', async () => {
  const results = [];
  let authorization;
  results.push(await runR2(async (_url, { headers }) => {
    authorization = headers.Authorization;
    throw new Error(`${authorization} ${Object.values(r2Env).join(' ')}`);
  }));
  results.push(await runR2(async () => new Response(Object.values(r2Env).join(' '), { status: 403 })));
  results.push(await runR2(async () => new Response(Object.values(r2Env).join(' '))));
  assert.deepEqual(results.map(({ status, error }) => [status, error]), [
    ['error', 'R2 list request failed'],
    ['error', 'R2 list returned HTTP 403'],
    ['error', 'Invalid R2 list response'],
  ]);
  const output = JSON.stringify(results);
  assert.ok(authorization);
  for (const sensitive of [...Object.values(r2Env), authorization]) assert.ok(!output.includes(sensitive));
});

test('the scheduled workflow passes every variable the monitor reads', async () => {
  const { readFileSync } = await import('node:fs');
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
  const script = read('./backup-freshness.mjs');
  const workflow = read('../../.github/workflows/backup-freshness.yml');
  // GITHUB_REPOSITORY is set by the Actions runner itself.
  const wanted = [...new Set([...script.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map(match => match[1]))]
    .filter(name => name !== 'GITHUB_REPOSITORY').sort();
  const step = workflow.split(/\n\s*- name: /).find(block => block.startsWith('Check backup freshness'));
  assert.ok(step, 'Check backup freshness step not found');
  assert.match(step, /run: node pc\/scripts\/backup-freshness\.mjs/);
  const passed = [...step.matchAll(/^\s+([A-Z][A-Z0-9_]*): \$\{\{ (?:secrets\.([A-Z0-9_]+)|github\.token|inputs\.max_age_hours) \}\}\s*$/gm)];
  assert.deepEqual(passed.map(match => match[1]).sort(), wanted);
  for (const [, name, secret] of passed) if (secret) assert.equal(secret, name);
  assert.ok(wanted.includes('BACKUP_READ_TOKEN'));
  assert.match(workflow, /concurrency:\n  group: backup-freshness\n  cancel-in-progress: false\n/);
});

test('a proof run tightens only the R2 limit and rejects a bad number', () => {
  const config = [{ name: 'a', check: 'commit' }, { name: 'b', check: 'r2', maxAgeHours: 26 }];
  assert.equal(proofSources(undefined, config), config);
  assert.equal(proofSources('', config), config);
  assert.deepEqual(proofSources('1', config).map(source => source.maxAgeHours), [undefined, 1]);
  assert.deepEqual(proofSources('9999', config).map(source => source.maxAgeHours), [undefined, 26]);
  for (const bad of ['0', '-1', 'soon', 'Infinity', ' ']) assert.throws(() => proofSources(bad, config), /positive number/);
});

test('verdict notes keep the age verdict when only the issue write fails', async () => {
  const [result] = await monitorBackups({
    sources: [{ ...r2Source, maxAgeHours: 26 }], issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async url => url.startsWith(r2Origin) ? listing(['2026-12-18T00:00:00Z']) : new Response(null, { status: 500 }),
  });
  assert.equal(result.status, 'error');
  assert.deepEqual(verdictNotes([result, { source: 'x', status: 'skipped: no token' }]), [
    '::notice title=backup-verdict::hermes-r2 stale newest=2026-12-18T00:00:00.000Z',
    '::notice title=backup-verdict::x skipped: no token newest=none',
  ]);
});

test('the run is red for a stale, failed or wholly unchecked result, and an unchecked source is named', async () => {
  const fresh = { source: 'a', status: 'fresh', verdict: 'fresh' };
  const skipped = { source: 'b', status: 'skipped: no token' };
  const retired = { source: 'c', status: 'retired', verdict: 'retired' };
  assert.equal(exitCodeFor([fresh, skipped, retired]), 0);
  assert.equal(exitCodeFor([retired]), 0);
  assert.equal(exitCodeFor([skipped, retired]), 1);
  assert.equal(exitCodeFor([fresh, { source: 'd', status: 'error' }]), 1);
  assert.deepEqual(skipNotes([fresh, skipped]), ['::warning title=backup-not-checked::b was not checked (skipped: no token). Its age is unknown.']);

  // The 24 Dec 2026 run: 29 hours old against a 26-hour limit, issue opened, yet the run was green.
  const results = await monitorBackups({
    sources: [{ ...r2Source, maxAgeHours: 26 }], issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async (url, options) => url.startsWith(r2Origin) ? listing(['2026-12-18T19:00:00Z'])
      : Response.json(options?.method === 'POST' ? { number: 9 } : []),
  });
  assert.equal(results[0].status, 'stale');
  assert.equal(results[0].issue, 9);
  assert.equal(exitCodeFor(results), 1);
});

test('hermes-full-r2 excludes .sha256 companions, daily keys, and undersized stubs under hermes/ with a 192h limit', async () => {
  const xml = `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
    <IsTruncated>false</IsTruncated>
    <Contents><Key>hermes%2Fhermes-monthly-20261219T000000Z.enc.sha256</Key><Size>100</Size><LastModified>2026-12-19T23:00:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-monthly-20261219T120000Z.enc</Key><Size>512</Size><LastModified>2026-12-19T22:00:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-daily-20261219T120000Z.enc</Key><Size>4096</Size><LastModified>2026-12-19T21:00:00Z</LastModified></Contents>
    <Contents><Key>hermes%2Fhermes-monthly-20261213T000000Z.enc</Key><Size>2048</Size><LastModified>2026-12-13T00:00:00Z</LastModified></Contents>
  </ListBucketResult>`;
  const r2Urls = [];
  const results = await monitorBackups({
    issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async url => {
      if (url.startsWith(r2Origin)) {
        r2Urls.push(url);
        return new Response(xml);
      }
      return Response.json([]);
    },
  });
  const full = results.find(r => r.source === 'hermes-full-r2');
  assert.ok(full, 'hermes-full-r2 source missing');
  assert.equal(full.prefix, 'hermes/');
  assert.equal(r2Urls.length, 2);
  assert.ok(r2Urls.every(u => u.includes('prefix=hermes%2F')), 'R2 list must query hermes/ prefix');
  assert.equal(full.maxAgeHours, 192);
  assert.equal(full.newestAt, '2026-12-13T00:00:00.000Z');
  assert.equal(full.ageHours, 168);
  assert.equal(full.status, 'fresh');

  const staleXml = xml.replace('2026-12-13T00:00:00Z', '2026-12-11T00:00:00Z');
  const staleRes = await monitorBackups({
    issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async (url, opts) => {
      if (url.startsWith(r2Origin)) return new Response(staleXml);
      return Response.json(opts?.method === 'POST' ? { number: 77 } : []);
    },
  });
  const fullStale = staleRes.find(r => r.source === 'hermes-full-r2');
  assert.equal(fullStale.status, 'stale');
  assert.equal(fullStale.issue, 77);

  // Daily archives alone must never satisfy hermes-full-r2.
  const dailyOnlyXml = xml.replace(/<Contents><Key>hermes%2Fhermes-monthly-20261213T000000Z\.enc<\/Key>[\s\S]*?<\/Contents>/, '');
  const dailyOnlyRes = await monitorBackups({
    issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async (url, opts) => {
      if (url.startsWith(r2Origin)) return new Response(dailyOnlyXml);
      return Response.json(opts?.method === 'POST' ? { number: 78 } : []);
    },
  });
  const fullMissing = dailyOnlyRes.find(r => r.source === 'hermes-full-r2');
  assert.equal(fullMissing.newestAt, null);
  assert.equal(fullMissing.status, 'stale');
  assert.equal(fullMissing.issue, 78);

  // Forward compatibility: hermes-full-* and hermes-weekly-* under hermes/ also satisfy hermes-full-r2.
  for (const variant of ['hermes-full-20261213T000000Z.enc', 'hermes-weekly-20261213T000000Z.enc']) {
    const variantXml = xml.replace('hermes%2Fhermes-monthly-20261213T000000Z.enc', `hermes/${variant}`);
    const variantRes = await monitorBackups({
      issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
      fetch: async url => url.startsWith(r2Origin) ? new Response(variantXml) : Response.json([]),
    });
    const fullVariant = variantRes.find(r => r.source === 'hermes-full-r2');
    assert.equal(fullVariant.status, 'fresh', variant);
    assert.equal(fullVariant.newestAt, '2026-12-13T00:00:00.000Z', variant);
    assert.equal(fullVariant.ageHours, 168, variant);
  }
});

test('hermes-r2 excludes .sha256 sidecars, monthly/full/weekly archives, and <1024B stubs while accepting >=1024B daily archives', async () => {
  const xml = `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
    <IsTruncated>false</IsTruncated>
    <Contents><Key>hermes%2Fhermes-daily-20261219T230000Z.enc.sha256</Key><Size>2048</Size><LastModified>2026-12-19T23:00:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-monthly-20261219T223000Z.enc</Key><Size>4096</Size><LastModified>2026-12-19T22:30:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-full-20261219T221500Z.enc</Key><Size>4096</Size><LastModified>2026-12-19T22:15:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-weekly-20261219T220500Z.enc</Key><Size>4096</Size><LastModified>2026-12-19T22:05:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-daily-20261219T220000Z.enc</Key><Size>1023</Size><LastModified>2026-12-19T22:00:00Z</LastModified></Contents>
    <Contents><Key>hermes/hermes-daily-20261219T213000Z.enc</Key><Size>0</Size><LastModified>2026-12-19T21:30:00Z</LastModified></Contents>
    <Contents><Key>hermes%2Fhermes-daily-20261219T120000Z.enc</Key><Size>1024</Size><LastModified>2026-12-19T12:00:00Z</LastModified></Contents>
  </ListBucketResult>`;
  const results = await monitorBackups({
    issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async url => url.startsWith(r2Origin) ? new Response(xml) : Response.json([]),
  });
  const daily = results.find(r => r.source === 'hermes-r2');
  assert.ok(daily, 'hermes-r2 source missing');
  assert.equal(daily.prefix, 'hermes/');
  assert.equal(daily.maxAgeHours, 26);
  assert.equal(daily.newestAt, '2026-12-19T12:00:00.000Z');
  assert.equal(daily.ageHours, 12);
  assert.equal(daily.status, 'fresh');

  // An old daily archive must still alert even when fresher sidecars, monthly/full archives, or <1024B stubs exist.
  const staleXml = xml.replace('2026-12-19T12:00:00Z', '2026-12-18T18:00:00Z');
  const staleRes = await monitorBackups({
    issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async (url, opts) => {
      if (url.startsWith(r2Origin)) return new Response(staleXml);
      return Response.json(opts?.method === 'POST' ? { number: 79 } : []);
    },
  });
  const dailyStale = staleRes.find(r => r.source === 'hermes-r2');
  assert.equal(dailyStale.newestAt, '2026-12-18T18:00:00.000Z');
  assert.equal(dailyStale.ageHours, 30);
  assert.equal(dailyStale.status, 'stale');
  assert.equal(dailyStale.issue, 79);

  // Sidecars, monthly/full/weekly archives, and <1024B stubs alone must never satisfy hermes-r2.
  const noValidDailyXml = xml.replace(/<Contents><Key>hermes%2Fhermes-daily-20261219T120000Z\.enc<\/Key>[\s\S]*?<\/Contents>/, '');
  const noValidDailyRes = await monitorBackups({
    issueRepo, issueToken: 'mock-issues-token', now, env: r2Env,
    fetch: async (url, opts) => {
      if (url.startsWith(r2Origin)) return new Response(noValidDailyXml);
      return Response.json(opts?.method === 'POST' ? { number: 80 } : []);
    },
  });
  const dailyMissing = noValidDailyRes.find(r => r.source === 'hermes-r2');
  assert.equal(dailyMissing.newestAt, null);
  assert.equal(dailyMissing.status, 'stale');
  assert.equal(dailyMissing.issue, 80);
});

