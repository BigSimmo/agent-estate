// JOSA-543: generation only; no dependencies, database, or server are started here.
// node vm/verification/tracker-http-fixture.mjs <patched-disposable-checkout> [--out <new-scratch-file>]
// Without --out the test goes to stdout. With --out the file must not exist.
// For a separate runtime proof, place the generated tracker-hold-http.test.ts under
// server/src/__tests__/ in a disposable checkout of the pinned upstream revision,
// with tracker-conflict.patch already applied and upstream dependencies available.
// In that checkout's server directory, with a clean test environment and no live
// credentials or outbound network: pnpm exec vitest run src/__tests__/tracker-hold-http.test.ts
// This fixture tests the real route/middleware with a synthetic board actor, not
// authentication, the full application, concurrency, or live deployment.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const revision = '89c6e38ad182962d6deb99f58580b822131316f2';
const referencePath = 'server/src/__tests__/issue-update-lock-contention-postgres.test.ts';
const middlewarePath = 'server/src/middleware/error-handler.ts';
const patchedHash = '2e8715a2a4d9e6b19719f8d512ef959ca2bd5b412ab9bbc682ec887205c704aa';

function pinned(path, expected, label) {
  const bytes = readFileSync(path);
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error(`${label} pin mismatch (expected SHA-256 ${expected})`);
  }
  return bytes.toString('utf8');
}

function generate(checkout) {
  const upstream = pinned(join(checkout, referencePath),
    '32724b90b827901652a87f407779941c089888ec1b1809ffce24c6e96ffcb8f1', `${referencePath} at ${revision}`);
  pinned(join(checkout, middlewarePath), patchedHash, `${middlewarePath} with tracker-conflict.patch applied`);
  const hold = pinned(new URL('../proposals/tracker-hold.sql', import.meta.url),
    '4cb1b152f4328dbc3f7ebea0acbabbf3d770258e9fa1cee40ca9da2a996d45b2', 'tracker-hold.sql');
  const ddl = hold.match(/^--[^\n]*\nBEGIN;\n([\s\S]+)\nCOMMIT;\n?$/)?.[1];
  if (!ddl) throw new Error('Expected tracker-hold.sql with one outer transaction');

  // Keep the pinned test's Express/DB imports and embedded setup; replace its
  // contention cases and agent setup with paired, unassigned board PATCH cases.
  const [header] = upstream.split('const support =');
  const imports = header.replace(/^import .* (?:"node:stream"|"pino"|"\.\.\/middleware\/logger\.js");\n/gm, '')
    .replace('createServer, request as httpRequest', 'createServer')
    .replace('express, { type ErrorRequestHandler }', 'express')
    .replace('and, eq, sql', 'eq')
    .replace('activityLog, agents, companies, createDb, heartbeatRuns, issueComments, issues', 'companies, createDb, issueComments, issues');
  const setup = upstream.slice(upstream.indexOf('  let db:'), upstream.indexOf('  async function fixture('))
    .replace('    temporary = await startEmbeddedPostgresTestDatabase("paperclip-issue-write-lock-");', `    if (process.env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL || process.env.DATABASE_URL) {
      throw new Error("Tracker HTTP fixture refuses configured PostgreSQL URLs");
    }
    const middleware = readFileSync(new URL("../middleware/error-handler.ts", import.meta.url));
    if (createHash("sha256").update(middleware).digest("hex") !== ${JSON.stringify(patchedHash)}) {
      throw new Error("The exact tracker-conflict.patch middleware must already be applied");
    }
    const support = await getEmbeddedPostgresTestSupport();
    if (!support.supported) throw new Error("Embedded PostgreSQL required; no fallback or skip");
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-tracker-http-");
    if (new URL(temporary.connectionString).hostname !== "127.0.0.1") {
      throw new Error("Expected a disposable loopback PostgreSQL database");
    }`)
    .replace('    db = createDb(temporary.connectionString);', () => `    db = createDb(temporary.connectionString);
    await db.$client.begin(async tx => {
      await tx.unsafe(${JSON.stringify(ddl)});
    });`)
    .replace('    await db?.$client.end();\n    await temporary?.cleanup();',
      '    try { await db?.$client.end(); } finally { await temporary?.cleanup(); }');

  return `// Generated from ${referencePath} at ${revision}. Do not commit this file.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
${imports}describe("tracker hold issue PATCH over HTTP and embedded PostgreSQL", () => {
${setup}  const cases = ["in_review", "done", "todo"].flatMap(status =>
    ["", "?fixture=1", "/", "/?fixture=1"].map(suffix => ({ status, suffix })));
  it.each(cases)("persists ordinary $status but refuses a held issue at /api/issues/:id$suffix", async ({ status, suffix }) => {
    const companyId = randomUUID(), ordinaryId = randomUUID(), heldId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Synthetic tracker HTTP test", issuePrefix: \`T\${companyId.slice(0, 7)}\` });
    await db.insert(issues).values([
      { id: ordinaryId, companyId, title: "Ordinary task", status: "blocked", statusVersion: 3 },
      { id: heldId, companyId, title: "Held task", status: "blocked", statusVersion: 3,
        kvLabels: { "tracking-only": "true" } },
    ]);
    const state = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0];
    const comments = (id: string) => db.select().from(issueComments).where(eq(issueComments.issueId, id));
    const before = await state(heldId);
    expect(before).toMatchObject({ status: "blocked", statusVersion: 3,
      executionRunId: null, checkoutRunId: null, executionLockedAt: null,
      kvLabels: { "tracking-only": "true" } });
    expect(await comments(heldId)).toHaveLength(0);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId: "synthetic-board", companyIds: [companyId] };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback test listener");
      const body = { status, comment: "Synthetic tracker HTTP PATCH" };
      const patch = (id: string) => request(\`http://127.0.0.1:\${address.port}\`)
        .patch(\`/api/issues/\${id}\${suffix}\`).send(body).timeout({ deadline: 5_000 });

      const ordinary = await patch(ordinaryId);
      expect(ordinary.status, JSON.stringify(ordinary.body)).toBe(200);
      expect(await state(ordinaryId)).toMatchObject({ status, statusVersion: 4 });
      expect(await comments(ordinaryId)).toMatchObject([{ body: body.comment }]);

      const held = await patch(heldId);
      expect(held.status, JSON.stringify(held.body)).toBe(409);
      expect(held.body.code).toBe("tracking_only");
      expect(await state(heldId)).toEqual(before);
      expect(await comments(heldId)).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
`;
}

try {
  const [checkout, flag, output, ...extra] = process.argv.slice(2);
  if (!checkout || extra.length || (flag !== undefined && (flag !== '--out' || !output))) {
    throw new Error('Usage: tracker-http-fixture.mjs <patched-disposable-checkout> [--out <new-scratch-file>]');
  }
  const test = generate(checkout);
  if (output) writeFileSync(output, test, { flag: 'wx', mode: 0o600 });
  else process.stdout.write(test);
} catch (error) {
  console.error(`tracker-http-fixture: ${error.message}`);
  process.exitCode = 1;
}