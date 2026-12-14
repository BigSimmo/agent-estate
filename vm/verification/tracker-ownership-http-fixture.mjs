// Offline generator; no database, server, dependency installation or subprocess.
// node tracker-ownership-http-fixture.mjs <patched-disposable-checkout> [--out <new-scratch-file>]
// Run the generated test under server/src/__tests__/ in a disposable, dependency-complete
// checkout with a clean environment, no credentials, and outbound network disabled.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const revision = '89c6e38ad182962d6deb99f58580b822131316f2';
const reference = 'server/src/__tests__/issue-update-lock-contention-postgres.test.ts';
const pins = {
  'server/src/services/index.ts': 'cc516e31ae6c8c3f9d99d6e91a14b1d3baa3e2e8fc65564b671f95ab9c97d114',
  [reference]: '32724b90b827901652a87f407779941c089888ec1b1809ffce24c6e96ffcb8f1',
  'server/src/routes/issues.ts': '1914ee547d46950f532a80c4c33a9e1ab869e19b7264b3a3a8c71407118ff2cc',
  'server/src/services/issues.ts': '370f4c26cf885fe609f7c76fc4c3d88cd8c1f82d6bd91dfac316750af57b55ff',
  'server/src/services/cross-issue-influence-limit.ts': '865a502df986581113cbb373a37980532441e82e2c14e79771edbd6b57089ca2',
  'server/src/middleware/error-handler.ts': '2e8715a2a4d9e6b19719f8d512ef959ca2bd5b412ab9bbc682ec887205c704aa',
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function generate(checkout) {
  for (const [path, hash] of Object.entries(pins)) {
    if (sha256(readFileSync(join(checkout, path))) !== hash) throw new Error(`${path} pin mismatch (${revision} with tracker-ownership.patch and tracker-conflict.patch)`);
  }
  const runtimePins = Object.fromEntries(Object.entries(pins).filter(([path]) => path !== reference));
  return `// Synthetic JOSA-543 HTTP fixture against ${revision} + tracker-ownership.patch and tracker-conflict.patch. Do not commit.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

async function timed<T>(label: string, action: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let outcome = "failed";
  try {
    const result = await action();
    outcome = "ok";
    return result;
  } finally {
    console.info("[J543 HTTP] %s %s %dms", label, outcome, Math.round(performance.now() - start));
  }
}

describe("guarded assignment completion via real issue PATCH and embedded PostgreSQL", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_POSTGRES_ADMIN_URL || process.env.DATABASE_URL) {
      throw new Error("Assignment HTTP fixture refuses configured PostgreSQL URLs");
    }
    for (const [path, hash] of Object.entries(${JSON.stringify(runtimePins)})) {
      const file = new URL("../../../" + path, import.meta.url);
      if (createHash("sha256").update(readFileSync(file)).digest("hex") !== hash) {
        throw new Error("Assignment HTTP fixture runtime pin mismatch: " + path);
      }
    }
    const support = await getEmbeddedPostgresTestSupport();
    if (!support.supported) throw new Error("Embedded PostgreSQL is required; no fallback or skip");
    temporary = await timed("embedded postgres startup", () => startEmbeddedPostgresTestDatabase("paperclip-j543-assignment-http-"));
    if (new URL(temporary.connectionString).hostname !== "127.0.0.1") throw new Error("Expected disposable loopback PostgreSQL");
    db = createDb(temporary.connectionString);
  }, 90_000);

  afterAll(async () => {
    try { await db?.$client.end(); } finally { await temporary?.cleanup(); }
  });

  it.each(["matching", "stale-version", "stale-lock", "native-finish-required"] as const)("%s", async kind => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const runId = randomUUID(), otherRunId = randomUUID();
    // Upstream deliberately refuses direct status mutation from a running native-mode
    // lock owner. The positive runs through the native server route using legacy mode.
    const runtimeMode = kind === "native-finish-required" || kind === "stale-version" ? "native" : "legacy";
    const statusVersion = 7;
    await timed(kind + " seed", async () => {
      await db.insert(companies).values({ id: companyId, name: "Synthetic assignment", issuePrefix: "J" + companyId.slice(0, 7) });
      await db.insert(agents).values({ id: agentId, companyId, name: "Synthetic owner", role: "engineer", adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: false } }, permissions: {} });
      await db.insert(issues).values({ id: issueId, companyId, title: "Synthetic assignment target", status: "in_progress", statusVersion, assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue", status: "running", runtimeMode, contextSnapshot: { issueId } });
      if (kind === "stale-lock") {
        await db.insert(heartbeatRuns).values({ id: otherRunId, companyId, agentId, issueId, scopeKind: "issue", status: "succeeded", runtimeMode, contextSnapshot: { issueId } });
      }
      await db.update(issues).set({ executionRunId: kind === "stale-lock" ? otherRunId : runId, checkoutRunId: runId, executionLockedAt: new Date() }).where(eq(issues.id, issueId));
    });

    const snapshot = async () => ({
      issue: (await db.select().from(issues).where(eq(issues.id, issueId)))[0],
      comments: await db.select().from(issueComments).where(eq(issueComments.issueId, issueId)).orderBy(issueComments.id),
      activity: await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)).orderBy(activityLog.id),
      wakeups: await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)).orderBy(agentWakeupRequests.id),
      runs: await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId)).orderBy(heartbeatRuns.id),
    });
    const before = await timed(kind + " baseline", snapshot);
    expect(before.issue).toMatchObject({ status: "in_progress", statusVersion, assigneeAgentId: agentId, assigneeUserId: null, checkoutRunId: runId, executionRunId: kind === "stale-lock" ? otherRunId : runId });
    expect(before.comments).toHaveLength(0);
    const body = { status: "done", comment: "Synthetic guarded completion", expectedAssignment: { companyId, issueId, agentId, runId, statusVersion: kind === "stale-version" ? statusVersion - 1 : statusVersion } };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "agent", source: "agent_key", companyId, agentId, runId };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback HTTP listener");
      const response = await timed(kind + " PATCH (deadline 5000ms)", () => request("http://127.0.0.1:" + address.port)
        .patch("/api/issues/" + issueId).send(body).timeout({ deadline: 5_000 }));
      console.info("[J543 HTTP] %s status=%d", kind, response.status);
      if (kind === "matching") {
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        const after = await timed(kind + " readback", snapshot);
        expect(after.issue).toMatchObject({ status: "done", statusVersion: statusVersion + 1, assigneeAgentId: agentId, assigneeUserId: null, checkoutRunId: null, executionRunId: null, executionLockedAt: null });
        expect(after.comments).toMatchObject([{ body: body.comment, authorAgentId: agentId, createdByRunId: runId }]);
      } else {
        expect(response.status, JSON.stringify(response.body)).toBe(409);
        expect(response.body.code).toBe(kind === "native-finish-required" ? "native_run_status_reported_by_finish" : "issue_assignment_changed");
        expect(await timed(kind + " readback", snapshot)).toEqual(before);
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  }, 20_000);
});
`;
}

try {
  const [checkout, flag, output, ...extra] = process.argv.slice(2);
  if (!checkout || extra.length || (flag !== undefined && (flag !== '--out' || !output))) {
    throw new Error('Usage: tracker-ownership-http-fixture.mjs <patched-disposable-checkout> [--out <new-scratch-file>]');
  }
  const test = generate(checkout);
  if (output) writeFileSync(output, test, { flag: 'wx', mode: 0o600 });
  else process.stdout.write(test);
} catch (error) {
  console.error(`tracker-ownership-http-fixture: ${error.message}`);
  process.exitCode = 1;
}