// Optional, single-process Paperclip maintenance delegation. No persistent authority.
import { randomUUID } from "node:crypto";

const path = "/instance/maintenance-approval";
const origin = "https://paperclip.joshsimpson.me";
const scope = "JOSA-2309 / PR 627 / ea508881fc54a3603323d8ae05ef825a48038a74";
const lifetime = 300_000;
const duration = 1_800_000;
const id = /^[a-zA-Z0-9_-]{1,100}$/;

export function registerMaintenance(router, { admin, transition, status, start, forbidden, conflict },
  env = process.env, now = Date.now) {
  const [owner, company, agent, key] = ["OWNER", "COMPANY", "AGENT", "KEY_ID"]
    .map(k => env["PAPERCLIP_DRAIN_" + k]);
  if (![owner, company, agent, key].every(v => typeof v === "string" && id.test(v))) return () => {};
  let grant = null;
  let active = null;
  let form = null;
  const invalidate = () => { grant = null; form = null; active = null; };
  function board(req) {
    admin(req);
    if (!req.actor.sessionId || req.actor.source !== "session" || req.actor.userId !== owner || req.actor.isInstanceAdmin !== true)
      throw forbidden("Configured owner session required");
  }
  function idle() {
    if (status()?.draining !== false) throw conflict("Maintenance unavailable or already active");
  }
  router.get(path, (req, res) => {
    board(req);
    const current = status();
    form = { session: req.actor.sessionId, nonce: randomUUID(), until: now() + lifetime };
    res.set("Cache-Control", "no-store");
    const scriptNonce = randomUUID();
    res.set("Content-Security-Policy", `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-${scriptNonce}'`);
    res.set("Referrer-Policy", "no-referrer");

    const pending = grant && grant.until > now();
    res.type("html").send(`<!doctype html><meta charset="utf-8"><title>Paperclip maintenance</title>
      <h1>Paperclip maintenance</h1><p>${scope}</p>
      <p>Company ${company} Ãƒâ€šÃ‚Â· agent ${agent}</p>
      <p>Pause new work across the entire instance for 30 minutes. Running jobs continue.
      This does not install software or restart services.</p>
      <p>${current?.draining === true ? "Hold active" : current?.draining === false ? "No active hold" : "Status unavailable"}</p>
      <p>Active runs: ${Number.isSafeInteger(current?.activeRuns) ? current.activeRuns : 'unknown'}</p>
      <p>${pending ? "One approval pending until " + new Date(grant.until).toISOString() : "No pending approval"}</p>
      <form id="approval">
      <input type="hidden" name="nonce" value="${form.nonce}">
      ${pending ? '<button name="action" value="cancel">Cancel unused approval</button>' :
        current?.draining === false ? '<button name="action" value="approve">Approve one start within 5 minutes</button>' : ""}
      </form><p role="status"></p>
      <script nonce="${scriptNonce}">
      document.querySelector("form").onsubmit = async event => {
        event.preventDefault();
        const button = event.submitter;
        if (!button || button.disabled) return;
        button.disabled = true;
        try {
          const result = await fetch("/api${path}", {
            method: "POST", mode: "same-origin", redirect: "error",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ nonce: event.target.elements.nonce.value, action: button.value })
          });
          if (result.status === 204) { location.reload(); return; }
        } catch {}
        document.querySelector("[role=status]").textContent = "Decision unconfirmed. Reload to check before trying again.";
      };
      </script>`);
  });

  router.post(path, async (req, res) => {
    board(req);
    if (req.get("origin") !== origin) throw forbidden("Owner origin required");
    await transition(async () => {
      if (!form || form.session !== req.actor.sessionId || form.until <= now() || req.body?.nonce !== form.nonce)
        throw forbidden("Reload the approval page");
      form = null;
      if (req.body.action === "cancel") { grant = null; return; }
      if (req.body.action !== "approve" || (grant && grant.until > now())) throw conflict("Invalid approval");
      idle();
      grant = { id: randomUUID(), until: now() + lifetime, owner, scope, approvedAt: now() };
    });
    res.status(204).end();
  });

  function designated(req) {
    const a = req.actor;
    if (a.type !== "agent" || a.source !== "agent_key" || a.companyId !== company ||
        a.agentId !== agent || a.keyId !== key || a.onBehalfOfUserId !== owner)
      throw forbidden("Designated agent required");
  }
  function time(value) { return new Date(value).getTime(); }
  router.get(path + "/status", (req, res) => {
    designated(req);
    const state = status();
    if (!active || state?.draining !== true || active.end <= now() ||
        time(state.startedAt) !== active.start || time(state.expiresAt) !== active.end ||
        !Number.isSafeInteger(state.activeRuns) || state.activeRuns < 0)
      throw forbidden("No matching active hold");
    res.set("Cache-Control", "no-store").json({ draining: true, activeRuns: state.activeRuns,
      startedAt: state.startedAt, expiresAt: state.expiresAt });
  });
  router.post(path + "/activate", async (req, res) => {
    designated(req);
    if (req.body?.scope !== scope || Object.keys(req.body).length !== 1)
      throw forbidden("Exact maintenance scope required");
    const expected = grant;
    if (!expected) throw forbidden("No approval");
    const result = await transition(async () => {
      if (grant !== expected || expected.until <= now()) throw forbidden("Approval unavailable");
      grant = null; // A failed or ambiguous attempt requires fresh consent.
      idle();
      const result = await start(req, duration, expected);
      active = { start: time(result.startedAt), end: time(result.expiresAt) };
      return result;
    });
    res.set("Cache-Control", "no-store").json({ startedAt: result.startedAt, expiresAt: result.expiresAt });
  });
  return invalidate;
}
