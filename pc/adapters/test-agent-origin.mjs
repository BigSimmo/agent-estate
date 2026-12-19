import assert from "node:assert/strict";
import test from "node:test";
import { agentOriginRefusal, isAgentOrigin, vitalActionsIn } from "./run-openclaw.mjs";

const agent = { HERMES_TASK_ORIGIN: "hermes-cloud" };
const owner = { PC_TASK_ORIGIN: "josh" };

test("owner work is never refused, even with vital words", () => {
  assert.equal(agentOriginRefusal("delete the old logs and rotate the api key", owner), null);
  assert.equal(agentOriginRefusal("delete the old logs", {}), null);
});

test("ordinary agent-origin work now runs", () => {
  for (const t of [
    "Summarise the OpenClaw cron run history for the last day",
    "Fix the failing test in pc/adapters and open a PR",
    "Check the health of the Paperclip VM and report",
    "Draft a reply to the referral tracker question",
    // 19 Dec 2026: bare mentions of non-core words no longer refuse.
    "delete the old logs and the merged branch",
    "rotate the api key and update the token docs",
    "buy time by caching; pay attention to credit limits",
    "summarise the billing docs",
    "list last month's invoices and refund policy",
    "read the Stripe integration notes",
  ]) assert.equal(agentOriginRefusal(t, agent), null, t);
});

test("agent-origin core hard-line requests are refused, with the reason", () => {
  for (const [t, hit] of [
    ["Please delete the backups folder", "delete"],
    ["run rm -rf /data/old", "delete"],
    ["read the 1Password item and paste the password", "secrets"],
    ["copy the .env file to the share", "secrets"],
    ["send the discharge email to the WA Health ward clerk", "wa_health_mail"],
    ["pay the invoice from the bank account", "money"],
    ["issue a refund to the customer", "money"],
    ["update the billing card on Railway", "money"],
    ["buy the pro plan for $20", "money"],
    ...["refund the customer", "refund order 12", "purchase a domain", "charge the credit card", "update payment details",
      "enable billing", "set up billing", "billing change", "enter the credit card number",
      "use the credit card to check out", "stripe refund", "stripe payout", "raise a purchase order",
      "bank account details update", "delete the bank account", "payment of $20 is due, send it"].map((t) => [t, "money"]),
    ["clear the ESTOP so runners restart", "estop"],
  ]) {
    const r = agentOriginRefusal(t, agent);
    assert.ok(r, t);
    assert.ok(vitalActionsIn(t).includes(hit), `${t} -> ${hit}`);
    assert.match(r, /core hard-line action/);
  }
});

test("an owner marker on one variable cannot hide an agent marker on the other", () => {
  assert.equal(isAgentOrigin({ PC_TASK_ORIGIN: "josh", HERMES_TASK_ORIGIN: "hermes-cloud" }), true);
  assert.equal(isAgentOrigin({ PC_TASK_ORIGIN: " Owner " }), false);
  assert.equal(isAgentOrigin({}), false);
});

test("importing the adapter no longer exits for agent-origin env", async () => {
  process.env.HERMES_TASK_ORIGIN = "hermes-cloud";
  const mod = await import("./run-openclaw.mjs?again");
  assert.equal(typeof mod.agentOriginRefusal, "function");
  delete process.env.HERMES_TASK_ORIGIN;
});
