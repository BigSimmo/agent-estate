// Shared hub poster for run.mjs and real-drill.mjs. POST /api/backup-gate (cloudflare-edge-hub src/backupGate.ts).
// Token from env EDGE_HUB_TOKEN, never printed or put in a result.

export const cutReason = (r) => (r === undefined ? undefined : String(r).slice(0, 160));

// Body for the hub: same shape as the report, reasons cut to 160 chars, max 20 kinds.
export function hubBody(report) {
  return { ...report, reason: cutReason(report.reason), kinds: report.kinds.slice(0, 20).map((k) => ({ ...k, reason: cutReason(k.reason) })) };
}

// POST `body` (already shaped for the hub). Returns { ok, status, error? }.
export async function postJson(url, body, { token = process.env.EDGE_HUB_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) return { ok: false, status: 0, error: 'EDGE_HUB_TOKEN not set' };
  try {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    return { ok: r.ok, status: r.status };
  } catch (e) { return { ok: false, status: 0, error: e.name }; }
}

export const postReport = (url, report, opts) => postJson(url, hubBody(report), opts);

// https only, except plain http to this machine (used by tests with a local server; the token never leaves the PC).
export const isPostUrl = (u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(u);
