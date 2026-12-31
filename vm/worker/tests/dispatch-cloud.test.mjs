import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CallerIdentityError, canonicalSigningBytes, checkSensitive, dispatch, loadSigningKey, parseArgs, signDispatchPayload, sshArgs, sshRun,
} from "../adapters/dispatch-cloud.mjs";

const clear = () => ({ frozen: false, reason: "" });
const keyDir = () => mkdtempSync(join(tmpdir(), "dispatch-cloud-test-"));
const ring = (dir, extra = {}) => {
  const file = join(dir, "caller-identity.json");
  writeFileSync(file, JSON.stringify({ "paperclip-cloud-test": { secret_hex: "ab".repeat(32), allowed_senders: ["paperclip"], active: true, ...extra } }));
  return file;
};

// ---- the guard refuses what the PC's _dispatch-cloud-api.py refuses

test("guard: every hard pattern blocks, by name", () => {
  const cases = {
    paperclip_token: "use pcp" + "_abcdef",
    bearer_literal: "Authorization: Bear" + "er abcd1234efgh5678ijkl9012",
    notion_token: "ntn_" + "A".repeat(14),
    sk_token: "sk-ant-" + "a".repeat(24),
    xai_token: "xai-" + "x".repeat(20),
    github_pat: "ghp_" + "a".repeat(24),
    pem_private_key: "-----BEGIN RSA PRIVATE KEY-----",
    wa_health_domain: "mail me at someone@health.wa.gov.au",
    patient_umrn: "UMRN 1234567 attended today",
    patient_identifier_medicare: "Medicare number 2123 45678 1",
    patient_ihi: "IHI number 8003 6000",
  };
  for (const [name, text] of Object.entries(cases)) assert.equal(checkSensitive(text), name, name);
  assert.equal(checkSensitive("sk-svcacct-" + "s".repeat(20)), "sk_token");
  assert.equal(checkSensitive("sk-proj-" + "p".repeat(16)), "sk_token");
  assert.equal(checkSensitive("Medicare 2123456781"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare card 2123-45678-1-2"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare 21234567890"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare card number 2123 45678 1"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare card no. 2123 45678 1"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare is 2123 45678 1/2"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare num 2123 45678 1"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare card number: 2123 45678 1"), "patient_identifier_medicare");
  assert.equal(checkSensitive("Medicare 2026-12-27"), null);
  assert.equal(checkSensitive("Medicare 2026-12-27 10:30"), null);
  assert.equal(checkSensitive("Medicare 2026-12-27 12"), null);
  assert.equal(checkSensitive("Medicare 2025-01-02"), null);
  assert.equal(checkSensitive("Medicare 2026-12-27 policy update"), null);
  assert.equal(checkSensitive("Medicare 123456 item reference"), null);
  assert.equal(checkSensitive("Medicare 1234567890"), null);
  assert.equal(checkSensitive("Medicare 1234 56789 0"), null);
  assert.equal(checkSensitive("Medicare 2123\n45678 1"), null);
  assert.equal(checkSensitive("Medicare #123456"), null);
  assert.equal(checkSensitive("Medicare 123456789"), null);
  assert.equal(checkSensitive("Refactor the sidecar and run the tests."), null);
});

test("guard: bearer_literal lets ordinary prose through and still catches a real-looking token", () => {
  const word = "Bear" + "er";
  assert.equal(checkSensitive(`Authorization: ${word} abcd1234efgh5678ijkl9012`), "bearer_literal");
  for (const ok of [`the ${word} header`, `${word} $TOKEN`, `${word} \${API_TOKEN}`, `use ${word} authentication-middleware`,
    `${word} authentication is required`, word, "Please carry the bearer of this letter to reception.",
    `Authorization: ${word} $TOKEN`, `Authorization: ${word} \${API_TOKEN}`]) {
    assert.equal(checkSensitive(ok), null, ok);
  }
  // An explicit authorization header is a credential even when the value is short or has no digit.
  for (const header of [`Authorization: ${word} abcdef`, `Authorization: ${word} abcdefghijklmnop`,
    `Authorization: ${word} abcdefghijklmnopqrstuvwxyz`, `Proxy-Authorization: ${word} abcdefghijklmno1`,
    `{"Authorization":"${word} abcdef"}`, `{"headers":{"Authorization":"${word} abcdefghijklmnopqrstuvwxyz"}}`,
    `"Authorization": "${word} abcdef"`]) {
    assert.equal(checkSensitive(header), "bearer_literal", header);
  }
});

test("guard: a UMRN mention passes unless it is an identifier pattern", () => {
  assert.equal(checkSensitive("No patient content, UMRN or secrets in any report."), null);
  assert.equal(checkSensitive("Never include a UMRN in the summary"), null);
  assert.equal(checkSensitive("Check the UMRN for this patient"), null);
  assert.equal(checkSensitive("Do not share the UMRN of Jane Citizen"), null);
  assert.equal(checkSensitive("Policy rule: never log a patient UMRN or Medicare number in Paperclip comments."), null);
  // an actual identifier still blocks, including inside an exclusion clause that carries data
  assert.equal(checkSensitive("Never include a UMRN such as 1234567"), "patient_umrn");
  assert.equal(checkSensitive("UMRN 1234567 attended today"), "patient_umrn");
  assert.equal(checkSensitive("UMRN: A1234567"), "patient_umrn");
  // other patterns never get the exclusion allowance
  assert.equal(checkSensitive("Never mail anyone@health.wa.gov.au"), "wa_health_domain");
});

test("guard: a UMRN identifier in a structured record still blocks", () => {
  for (const record of [
    '{"umrn": "1234567"}', '{"UMRN":"A1234567"}', "'umrn': '1234567'", 'umrn: "1234567"',
    "| UMRN | 1234567 |", "<umrn>1234567</umrn>", "UMRN,1234567", "umrn -> 1234567",
    '["umrn", "1234567"]', "UMRN/1234567", "umrn_1234567", "mrn=1234567", "UMRN \u201c1234567\u201d",
    '{"umrn": ["1234567"]}', '{"UMRN": [1234567]}', "umrn: [1234567]", '{"umrn":[1234567]}', '{"UMRN": ["A1234567"]}',
    '{"umrn": {"value": "1234567"}}', '{"umrn":{"record":{"value":"1234567"}}}', '{"patient":{"umrn":{"number":1234567}}}',
    `{"umrn":{"note":"${"n".repeat(120)}","value":"1234567"}}`,
  ]) {
    assert.equal(checkSensitive(record), "patient_umrn", record);
  }
  assert.equal(checkSensitive('{"umrn":{"value":"1234567"'), "patient_umrn");
  assert.equal(checkSensitive('{"umrn": {"note": "none"] , "value": "1234567"}}'), "patient_umrn");
  assert.equal(checkSensitive('{"umrn":\n"1234567"}'), "patient_umrn");
  assert.equal(checkSensitive("umrn:\n1234567"), "patient_umrn");
  assert.equal(checkSensitive('umrn:\n"1234567'), "patient_umrn");
  // mentions with no identifier still pass, even when a number appears in a later sentence or a task id
  assert.equal(checkSensitive("The UMRN field is required"), null);
  assert.equal(checkSensitive("The UMRN field. Ticket 1234567 is unrelated"), null);
});

// ---- caller identity matches the PC signer byte for byte

test("signing: the envelope equals the Python signer's (golden vector, non-ASCII body)", () => {
  const dir = keyDir();
  try {
    const key = loadSigningKey("Paperclip (CEO dispatch)", { keyFile: ring(dir), nowMs: 1797200000_000 });
    assert.equal(key.keyId, "paperclip-cloud-test");
    const env = signDispatchPayload({
      sender: "Paperclip (CEO dispatch)", promptText: "hello é world", correlationId: "corr_abc",
      idempotencyKey: "plan-X1", key, nowMs: 1797200000_000, nonce: "nonce_nonce_nonce_1234",
    });
    assert.deepEqual(env, {
      version: "hermes-id-v1", sender: "paperclip", claimed_from: "Paperclip (CEO dispatch)", key_id: "paperclip-cloud-test",
      timestamp: 1797200000, nonce: "nonce_nonce_nonce_1234",
      body_sha256: "294a2968da550fd61f1fa15a9906d7bf698c9d9df4f62d544a8b7fac6b719405",
      target: "hermes-cloud", transport: "ssh-api-8642", correlation_id: "corr_abc", idempotency_key: "plan-X1",
      signature: "c5cd722c45afa554023d99a7478766738d99a5d976a462a91b65aa3b1da0d948",
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("signing: canonical bytes are ASCII-escaped, sorted, compact", () => {
  const text = canonicalSigningBytes({ b: "é", a: 1 }).toString("utf8");
  assert.equal(text, 'HERMES-CALLER-IDENTITY-V1\n{"a":1,"b":"\\u00e9"}');
});

test("signing: fails closed on a missing, revoked, expired or wrong-sender key", () => {
  const dir = keyDir();
  const nowMs = Date.parse("2026-12-27T12:00:00Z");
  try {
    assert.throws(() => loadSigningKey("paperclip", { env: {} }), (e) => e.reason === "missing_caller_key");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: join(dir, "nope.json") }), (e) => e.reason === "missing_keyring_file");
    assert.throws(() => loadSigningKey("codex", { keyFile: ring(dir) }), (e) => e instanceof CallerIdentityError && e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { active: false }) }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: 1 }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2026-12-01T00:00:00Z" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "not-a-date" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2026-02-31T00:00:00Z" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2027-01-10 12:00" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "Dec 27, 2027" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2027-01-10T25:00:00Z" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2027-01-10T12:00:00+25:00" }), nowMs }), (e) => e.reason === "sender_key_not_found");
    assert.equal(loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2027-01-10" }), nowMs }).keyId, "paperclip-cloud-test");
    assert.equal(loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2027-01-10 12:00+08:00" }), nowMs }).keyId, "paperclip-cloud-test");
    assert.equal(loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: "2027-01-10T00:00:00Z" }), nowMs }).keyId, "paperclip-cloud-test");
    assert.equal(loadSigningKey("paperclip", { keyFile: ring(dir, { expires_at: Math.floor(nowMs / 1000) + 60 }), nowMs }).keyId, "paperclip-cloud-test");
    assert.throws(() => loadSigningKey("paperclip", { keyFile: ring(dir, { secret_hex: "abcd" }) }), (e) => e.reason === "invalid_key_format");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the dispatch flow, with ssh, health and ESTOP injected

const base = { from: "Paperclip (CEO dispatch)", planid: "PAPERCLIP-1", wait: true, json: true, timeoutsec: "450" };

function harness(over = {}) {
  const dir = keyDir();
  const sent = [];
  const opts = {
    env: { HERMES_CALLER_KEY_FILE: ring(dir) },
    freezeCheck: clear,
    runSsh: async (payload) => {
      sent.push(payload);
      return { lines: [JSON.stringify({ ok: true, status: "completed", run_id: "run_" + "a".repeat(32), reply: "done" })], stderr: "", accepted: null, rc: 0 };
    },
    ...over,
  };
  return { dir, sent, opts, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("flow: a clean brief is signed and sent once, receipt passes through", async () => {
  const h = harness();
  try {
    const { result, code } = await dispatch({ ...base, prompt: "Summarise the open PRs." }, h.opts);
    assert.equal(code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.status, "completed");
    assert.equal(result.transport, "ssh-api-8642");
    assert.equal(h.sent.length, 1);
    const p = h.sent[0];
    assert.equal(p.mode, "run");
    assert.equal(p.sender, "paperclip");
    assert.equal(p.idempotency_key, "plan-PAPERCLIP-1");
    assert.equal(p.caller_identity.key_id, "paperclip-cloud-test");
    assert.equal(p.wait, true);
    assert.equal(p.route_meta.hops, 1);
    assert.match(p.route_meta.envelope, /^\[HERMES_ROUTE /);
  } finally { h.done(); }
});

test("flow: guard refusal sends nothing and exits 2", async () => {
  const h = harness();
  try {
    const { result, code } = await dispatch({ ...base, prompt: "patient UMRN 7654321 needs a letter" }, h.opts);
    assert.equal(code, 2);
    assert.equal(result.transport, "guard");
    assert.equal(result.blocked, true);
    assert.equal(result.reason, "patient_umrn");
    assert.equal(h.sent.length, 0);
  } finally { h.done(); }
});

test("flow: ESTOP refuses before anything else, exit 10", async () => {
  const h = harness({ freezeCheck: () => ({ frozen: true, reason: "estop_freeze_active", detail: "cloud ESTOP marker present" }) });
  try {
    const { result, code } = await dispatch({ ...base, prompt: "hello there" }, h.opts);
    assert.equal(code, 10);
    assert.equal(result.estop, "active");
    assert.equal(h.sent.length, 0);
  } finally { h.done(); }
});

test("flow: route guard (loop) is refused and sends nothing", async () => {
  const h = harness();
  try {
    const { result, code } = await dispatch({ ...base, from: "hermes-cloud", prompt: "do it" }, h.opts);
    assert.equal(code, 2);
    assert.equal(result.transport, "route-guard");
    assert.equal(result.reason, "self_route_blocked");
    assert.equal(h.sent.length, 0);
  } finally { h.done(); }
});

test("flow: no signing key means no send (caller-identity guard)", async () => {
  const h = harness({ env: {} });
  try {
    const { result, code } = await dispatch({ ...base, prompt: "hello there" }, h.opts);
    assert.equal(code, 2);
    assert.equal(result.transport, "caller-identity");
    assert.equal(result.reason, "missing_caller_key");
    assert.equal(h.sent.length, 0);
  } finally { h.done(); }
});

test("flow: bad arguments are rejected like the ps1", async () => {
  const h = harness();
  try {
    assert.equal((await dispatch({ json: true, from: "Paperclip" }, h.opts)).code, 2);
    assert.equal((await dispatch({ json: true, prompt: "x", from: "ab" }, h.opts)).code, 2);
    assert.equal((await dispatch({ json: true, prompt: "x", from: "Paperclip", planid: "bad id!" }, h.opts)).code, 2);
    assert.equal(h.sent.length, 0);
  } finally { h.done(); }
});

test("flow: a reply carrying a secret marker is redacted before it is returned", async () => {
  const h = harness({
    runSsh: async () => ({ lines: [JSON.stringify({ ok: true, status: "completed", run_id: "run_" + "b".repeat(32), reply: "token ntn_" + "Z".repeat(16) })], stderr: "", accepted: null, rc: 0 }),
  });
  try {
    const { result } = await dispatch({ ...base, prompt: "hello there" }, h.opts);
    assert.match(result.reply, /^\[redacted by local secret\/PHI guard \(notion_token\)\]$/);
  } finally { h.done(); }
});

test("guard: a labelled UMRN No. identifier is not split at the label's period", () => {
  for (const record of ["Patient: Jane Citizen, UMRN No. A1234567, DOB 01/02/1960", "UMRN No. 1234567", "UMRN no.: A1234567",
    "MRN Nr. 7654321", "URN Num. A7654321", "UMRN Nbr. 1234567", "UMRN Nos. 1234567"]) {
    assert.equal(checkSensitive(record), "patient_umrn", record);
  }
  // A real sentence boundary right after the label word still ends the clause.
  assert.equal(checkSensitive("Never include a UMRN. 1234567 is a ticket number."), null);
  assert.equal(checkSensitive("Do not paste the UMRN number. See ticket 1234567 later."), null);
});

test("guard: a name and UMRN in a table, CSV, label line or before the label still block", () => {
  for (const record of [
    "| Name | UMRN |\n|---|---|\n| Jane Citizen | A1234567 |",
    "name,umrn,dob\nJane Citizen,A1234567,01/01/1970",
    "name\tumrn\tdob\nJane Citizen\tA1234567\t01/01/1970",
    "name,umrn,dob\nJane Citizen,1234567,01/01/1970",
    "Name\nJane Citizen\nUMRN\nA1234567",
    "Name\nJane Citizen\nUMRN:\n1234567",
    "Jane Citizen A1234567 (UMRN)",
    "Patient: Jane Citizen, UMRN A123-4567",
    "Patient: Jane Citizen, UMRN A123 4567",
    "Patient: Jane Citizen, UMRN a123 4567",
    "UMRN Jane Head a1234567",
    "jane citizen a1234567 (umrn)",
  ]) {
    assert.equal(checkSensitive(record), "patient_umrn", record);
  }
  // Field names and work text with no identifier still pass.
  for (const prose of [
    "The UMRN field is required",
    "The UMRN field. Ticket 1234567 is unrelated",
    "Fix UMRN detection (commit e6836968) in JOSA-2284",
    "merged e6836968 to fix the umrn check",
    "1. Fix UMRN false alarm\n2. Merge PR 598 at b3a471e\n3. Re-run 1234567 tests",
  ]) {
    assert.equal(checkSensitive(prose), null, prose);
  }
});

test("flow: a status reply holding a CSV patient row is redacted", async () => {
  const run_id = "run_" + "c".repeat(32);
  const h = harness({
    runSsh: async () => ({ lines: [JSON.stringify({ ok: true, status: "completed", run_id,
      reply: "name,umrn,dob\nJane Citizen,A1234567,01/01/1970" })], stderr: "", accepted: null, rc: 0 }),
  });
  try {
    const { result } = await dispatch({ status: run_id, json: true }, h.opts);
    assert.match(result.reply, /^\[redacted by local secret\/PHI guard \(patient_umrn\)\]$/);
  } finally { h.done(); }
});

test("flow: a status reply holding a labelled UMRN No. record is redacted", async () => {
  const run_id = "run_" + "f".repeat(32);
  const h = harness({
    runSsh: async () => ({ lines: [JSON.stringify({ ok: true, status: "completed", run_id,
      reply: "Patient: Jane Citizen, UMRN No. A1234567, DOB 01/02/1960" })], stderr: "", accepted: null, rc: 0 }),
  });
  try {
    const { result } = await dispatch({ status: run_id, json: true }, h.opts);
    assert.match(result.reply, /^\[redacted by local secret\/PHI guard \(patient_umrn\)\]$/);
  } finally { h.done(); }
});

test("flow: after RUN_ACCEPTED a dropped ssh reports the run as still running and never falls back", async () => {
  const dir = keyDir();
  const receipt = join(dir, "receipt.json");
  const h = harness({
    runSsh: async (payload, { onAccepted }) => {
      const acc = { run_id: "run_" + "c".repeat(32), session_id: "s1" };
      onAccepted(acc);
      return { lines: [], stderr: "", accepted: acc, rc: null, timedOut: true };
    },
  });
  try {
    const { result, code } = await dispatch({ ...base, prompt: "long job", receiptfile: receipt }, h.opts);
    assert.equal(code, 1);
    assert.equal(result.status, "running");
    assert.equal(result.run_id, "run_" + "c".repeat(32));
    assert.match(result.error, /post_admission_transport_interrupted/);
    assert.match(result.note, /fallback suppressed/);
    assert.equal(JSON.parse(readFileSync(receipt, "utf8")).status, "running");
  } finally { h.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("flow: a pre-admission failure is reported, not retried through an inbox", async () => {
  const h = harness({ runSsh: async () => ({ lines: [], stderr: "Connection refused", accepted: null, rc: 255 }) });
  try {
    const { result, code } = await dispatch({ ...base, prompt: "hello there", allowinboxfallback: true }, h.opts);
    assert.equal(code, 1);
    assert.equal(result.ok, false);
    assert.match(result.error, /Connection refused/);
    assert.equal(h.sent.length, 0);
  } finally { h.done(); }
});

test("flow: only a local SSH spawn failure writes the plan's no-send receipt", async () => {
  const h = harness();
  const receiptfile = join(h.dir, "receipt.json");
  const args = { ...base, prompt: "hello there", receiptfile };
  try {
    const missing = join(h.dir, "nonexistent-ssh");
    const { result, code } = await dispatch(args, { ...h.opts,
      runSsh: (payload, options) => sshRun(payload, { ...options, env: { HERMES_CLOUD_SSH_EXE: missing } }),
    });
    assert.equal(code, 1);
    assert.equal(result.error, "Local SSH process could not start");
    const marker = { local_failure: "ssh_spawn_failed", plan_id: base.planid };
    assert.deepEqual(JSON.parse(readFileSync(receiptfile, "utf8")), marker);
    rmSync(receiptfile);

    await dispatch(args, { ...h.opts, runSsh: async () => ({ lines: [JSON.stringify(marker)], rc: 255 }) });
    assert.throws(() => readFileSync(receiptfile), { code: "ENOENT" });
    await dispatch(args, { ...h.opts, runSsh: async () => ({ lines: [], timedOut: true, rc: null }) });
    assert.throws(() => readFileSync(receiptfile), { code: "ENOENT" });
  } finally { h.done(); }
});

test("flow: an empty pending_controls list preserves the actual run status", async () => {
  for (const status of ["running", "completed", "failed"]) {
    const run_id = "run_" + "d".repeat(32);
    const receipt = { ok: status !== "failed", status, run_id, pending_controls: [] };
    const h = harness({ runSsh: async () => ({ lines: [JSON.stringify(receipt)], rc: 0 }) });
    try {
      const { result, code } = await dispatch({ status: run_id }, h.opts);
      assert.equal(result.status, status);
      assert.equal(result.needs_approval, undefined);
      assert.equal(code, receipt.ok ? 0 : 1);
    } finally { h.done(); }
  }
});

test("flow: waiting_for_approval is surfaced as ok with the flags the adapter reads", async () => {
  const h = harness({
    runSsh: async () => ({ lines: [JSON.stringify({ ok: false, status: "waiting_for_approval", run_id: "run_" + "d".repeat(32), approval: { request_id: "r1" } })], stderr: "", accepted: null, rc: 0 }),
  });
  try {
    const { result, code } = await dispatch({ ...base, prompt: "hello there" }, h.opts);
    assert.equal(code, 0);
    assert.equal(result.waiting_for_approval, true);
    assert.equal(result.needs_approval, true);
    assert.equal(result.ok, true);
  } finally { h.done(); }
});

test("flow: -Status and -Health use the right payloads", async () => {
  const h = harness({ probeHealth: async () => null });
  try {
    const st = await dispatch({ status: "run_" + "e".repeat(32), json: true }, h.opts);
    assert.deepEqual(h.sent[0], { mode: "status", run_id: "run_" + "e".repeat(32) });
    assert.equal(st.code, 0);
    const hl = await dispatch({ health: true, json: true }, h.opts);
    assert.deepEqual(h.sent[1], { mode: "health" });
    assert.equal(hl.result.mode, "health");
    assert.equal(hl.result.ok, false, "HTTPS unreachable fails the health check even when ssh answers");
    assert.equal(hl.result.ssh_health, "ok");
    assert.equal(hl.result.https_health, "fail");
    const both = await dispatch({ health: true, json: true }, { ...h.opts, probeHealth: async () => ({ ok: true, status: "ok" }) });
    assert.equal(h.sent.length, 3, "HTTPS ok still runs the ssh check with the dedicated key");
    assert.equal(both.result.ok, true);
    assert.equal(both.result.cloud_health, "ok");
    assert.equal(both.result.ssh_health, "ok");
    assert.equal(both.result.https_health, "ok");
    const sshDown = await dispatch({ health: true, json: true }, { ...h.opts, probeHealth: async () => ({ ok: true, status: "ok" }),
      runSsh: async () => ({ lines: [], stderr: "Permission denied (publickey).", accepted: null, rc: 255 }) });
    assert.equal(sshDown.code, 1, "HTTPS ok but ssh denied must not pass");
    assert.equal(sshDown.result.ok, false);
  } finally { h.done(); }
});

test("ssh: with no key file (Tailscale SSH) offers no key, agent or default identity", () => {
  const args = sshArgs({ HERMES_CLOUD_SSH_HOST: "hermes-cloud-pc-persistent.example.ts.net", HERMES_CLOUD_SSH_USER: "hermes", HERMES_CLOUD_SSH_KNOWN_HOSTS: "/etc/paperclip/hermes-cloud.known_hosts" });
  assert.deepEqual(args.slice(-2), ["hermes@hermes-cloud-pc-persistent.example.ts.net", "/opt/data/bin/api-run"]);
  assert.ok(!args.includes("-i"));
  assert.ok(args.includes("PubkeyAuthentication=no") && args.includes("IdentityAgent=none"));
  assert.ok(args.includes("StrictHostKeyChecking=yes") && args.includes("BatchMode=yes"));
});

test("args: PowerShell-style flags parse case-insensitively; unknown flags are rejected", () => {
  assert.deepEqual(parseArgs(["-From", "x y", "-Wait", "-Json", "-TimeoutSec", "450", "-NoFallback"]),
    { from: "x y", wait: true, json: true, timeoutsec: "450", nofallback: true });
  assert.throws(() => parseArgs(["-Bogus"]));
  assert.throws(() => parseArgs(["-From"]));
});

test("ssh: uses only the VM's own key and a pinned known_hosts when configured", () => {
  const args = sshArgs({ HERMES_CLOUD_SSH_HOST: "hermes-cloud", HERMES_CLOUD_SSH_USER: "svc", HERMES_CLOUD_SSH_KEY_FILE: "/run/paperclip-secrets/hermes-cloud-ssh.key", HERMES_CLOUD_SSH_KNOWN_HOSTS: "/etc/paperclip/hermes-cloud.known_hosts" });
  assert.deepEqual(args.slice(-2), ["svc@hermes-cloud", "/opt/data/bin/api-run"]);
  assert.ok(args.includes("IdentitiesOnly=yes") && args.includes("IdentityAgent=none"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("-i") && args.includes("/run/paperclip-secrets/hermes-cloud-ssh.key"));
  assert.ok(args.includes("BatchMode=yes"));
});

test("health url derives from HERMES_CLOUD_SSH_HOST and sshRun caps stderr at 64 KB", async () => {
  const { DEFAULT_HEALTH_URL, defaultHealthUrl, sshRun } = await import("../adapters/dispatch-cloud.mjs");
  const { EventEmitter } = await import("node:events");
  assert.equal(defaultHealthUrl({}), DEFAULT_HEALTH_URL);
  assert.equal(defaultHealthUrl({ HERMES_CLOUD_SSH_HOST: "hermes-cloud" }), DEFAULT_HEALTH_URL);
  assert.equal(defaultHealthUrl({ HERMES_CLOUD_SSH_HOST: "alt-hermes.example.ts.net" }), "https://alt-hermes.example.ts.net/health");
  assert.equal(defaultHealthUrl({ HERMES_CLOUD_SSH_HOST: "svc@alt-hermes.example.ts.net" }), "https://alt-hermes.example.ts.net/health");
  assert.equal(defaultHealthUrl({ HERMES_CLOUD_SSH_HOST: "https://alt-hermes.example.ts.net/" }), "https://alt-hermes.example.ts.net/health");
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { end() {
      child.stderr.emit("data", Buffer.alloc(40 * 1024, "e"));
      child.stderr.emit("data", Buffer.alloc(40 * 1024, "f"));
      child.emit("close", 1);
    } });
    child.kill = () => {};
    return child;
  };
  const res = await sshRun({ mode: "health" }, { timeoutSec: 5, spawnFn });
  assert.equal(res.rc, 1);
  assert.match(res.stderr, /\[stderr truncated at 64 KB\]$/);
  const bodyOnly = res.stderr.replace(/\n\[stderr truncated at 64 KB\]$/, "");
  assert.equal(Buffer.byteLength(bodyOnly, "utf8"), 64 * 1024);
});
