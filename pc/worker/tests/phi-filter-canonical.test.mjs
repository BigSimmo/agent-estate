// JOSA-1095: shared B3 case file (ai-rules f8cacca) verdicts on the Paperclip write tier. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyItem8RoutePolicy,
  checkPaperclipPhiTier,
  OWN_AGENT_ALLOWLIST,
  redactForStoreSend,
} from "../phi-filter.mjs";

// These tests cover the masking itself, so they run with josh's Paperclip patient switch on (its default is off).
const switchDir = fs.mkdtempSync(path.join(os.tmpdir(), "suite-switch-"));
process.env.JOSH_FILTER_SWITCHES_PATH = path.join(switchDir, "filter-switches.json");
fs.writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_privacy_filter: true }));
test.after(() => fs.rmSync(switchDir, { recursive: true, force: true }));

const cases = JSON.parse(fs.readFileSync(new URL("../fixtures/safety-gate-cases.json", import.meta.url), "utf8"));
const internal = cases.filter((c) => c.kind === "patient");
assert.ok(internal.length >= 6);

for (const c of internal) {
  const payload = c.payload ?? c.text;
  test(`B3 ${c.id} (${c.expect})`, () => {
    const r = checkPaperclipPhiTier(payload);
    assert.equal(r.allowed, c.expect !== "must_block");
    if (c.expect === "must_block") assert.equal(r.canonicalBlocked, true, "canonical filter must itself block");
  });
}

// Shared secret cases (ai-rules f8cacca): must_block ones are split into parts; must_pass ones are plain text.
for (const c of cases.filter((x) => x.kind === "secret")) {
  const payload = Array.isArray(c.secret_parts) ? c.secret_parts.join("") : c.text;
  test(`B3 ${c.id} (${c.expect}) on the Paperclip write tier`, () => {
    const r = checkPaperclipPhiTier(payload);
    assert.equal(r.allowed, c.expect !== "must_block");
    if (c.expect === "must_block") assert.equal(r.canonicalBlocked, true, "canonical filter must itself block");
  });
}

test("B3 secret case: redactForStoreSend strips the secret", () => {
  const c = cases.find((x) => x.kind === "secret");
  const text = c.secret_parts.join("");
  assert.ok(!redactForStoreSend(text).includes(c.secret_parts.slice(c.sensitive_from).join("")));
});

test("canonical-only block reports canonicalReasons instead of umrn_and_name_detected", () => {
  const c = cases.find((x) => x.kind === "secret");
  const secretText = c.secret_parts.join("");
  const single = checkPaperclipPhiTier(secretText);
  assert.equal(single.allowed, false);
  assert.equal(single.umrnHits.length, 0);
  assert.equal(single.nameHits.length, 0);
  assert.equal(single.canonicalBlocked, true);
  assert.deepEqual(single.canonicalReasons, ["secret"]);
  assert.equal(single.reason, "secret");

  // Multiple canonical-only reasons (made-up data only)
  const multi = checkPaperclipPhiTier(`${secretText} BSB 012-345`);
  assert.equal(multi.allowed, false);
  assert.equal(multi.canonicalBlocked, true);
  assert.deepEqual([...multi.canonicalReasons].sort(), ["bank_account", "secret"]);

  // Canonical-only UMRN+name block (numeric mrn is skipped by local string collector)
  const numericMrn = checkPaperclipPhiTier({ mrn: 1234567, patient: { name: "Avery Example" } });
  assert.equal(numericMrn.allowed, false);
  assert.equal(numericMrn.umrnHits.length, 0);
  assert.equal(numericMrn.canonicalBlocked, true);
  assert.deepEqual(numericMrn.canonicalReasons, ["paperclip_umrn_and_name"]);
  assert.equal(numericMrn.reason, "paperclip_umrn_and_name");

  // Local UMRN+name block keeps existing reason
  const localAndCanonical = checkPaperclipPhiTier("Patient: Avery Example | UMRN: A1234567");
  assert.equal(localAndCanonical.allowed, false);
  assert.ok(localAndCanonical.umrnHits.length > 0 && localAndCanonical.nameHits.length > 0);
  assert.equal(localAndCanonical.reason, "umrn_and_name_detected");
});

test("redactForStoreSend still redacts existing cases", () => {
  assert.equal(redactForStoreSend("Patient: Avery Example | UMRN: A1234567"), "Patient: Avery Example | UMRN: [patient number hidden]");
  assert.equal(redactForStoreSend("Medicare no: 2123 45678 1"), "Medicare no: [Medicare number hidden]");
  assert.equal(redactForStoreSend("password: Zebra-Quartz-8841"), "password: [password hidden]");
  assert.equal(redactForStoreSend("Admitted to ward 4 under mental health act"), "Admitted to ward 4 under mental health act");
  assert.equal(redactForStoreSend("clozapine review, 12.5 mg nocte"), "clozapine review, 12.5 mg nocte");
  assert.match(redactForStoreSend("key sk-abcdefghijklmnopqrstuvwxyz123456 here"), /\[SECRET_REDACTED\]/);
  assert.equal(redactForStoreSend("hello world"), "hello world");
});

// ai-rules #666: pathological inputs must not trigger slow regex backtracking. Synthetic data only.
test("slow-regex guard: 100 KB whitespace after UMRN: and 100 KB of a-b- finish under 500 ms", () => {
  for (const text of [`UMRN:${" ".repeat(100 * 1024)}`, "a-b-".repeat(25 * 1024)]) {
    const t0 = performance.now();
    redactForStoreSend(text);
    checkPaperclipPhiTier(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
  }
});

test("malformed canonical filter result fails closed with canonical_filter_malformed", () => {
  for (const bad of [null, undefined, {}, { blocked: "yes" }, { blocked: 1 }, "blocked"]) {
    const r = checkPaperclipPhiTier("harmless text", { canonicalCheck: () => bad });
    assert.equal(r.allowed, false, `malformed ${JSON.stringify(bad)} must block`);
    assert.equal(r.canonicalBlocked, true);
    assert.deepEqual(r.canonicalReasons, ["canonical_filter_malformed"]);
    assert.equal(r.reason, "canonical_filter_malformed");
  }
  // A well-formed non-blocking result still allows the write.
  const ok = checkPaperclipPhiTier("harmless text", { canonicalCheck: () => ({ blocked: false, reasons: [] }) });
  assert.equal(ok.allowed, true);
  assert.equal(ok.reason, "ok");
});

test("Item 8: 1 synthetic record across 5 callers — only listed signed-in own agent gets masked text", () => {
  const nowMs = Date.parse("2026-12-22T03:00:00Z");
  const future = nowMs + 60 * 60 * 1000;
  const past = nowMs - 60 * 60 * 1000;
  const record = {
    note: "Patient: Test Person UMRN: Z9999999. Follow up plan unchanged.",
  };
  assert.ok(OWN_AGENT_ALLOWLIST.includes("hermes-cloud"));

  const ok = applyItem8RoutePolicy(record, {
    verified: true,
    verificationMethod: "bearer_token",
    agentId: "hermes-cloud",
    expiresAt: future,
  }, { nowMs });
  assert.equal(ok.allowed, true);
  assert.equal(ok.hidden, false);
  assert.equal(ok.masked, true);
  assert.equal(ok.outcome, "masked_own_agent");
  assert.ok(ok.value.note.includes("Follow up plan unchanged."));
  assert.ok(!ok.value.note.includes("Z9999999"));
  assert.ok(!ok.value.note.includes("Test Person"));

  const unlisted = applyItem8RoutePolicy(record, {
    verified: true,
    verificationMethod: "bearer_token",
    agentId: "external-unlisted-bot",
    expiresAt: future,
  }, { nowMs });
  assert.equal(unlisted.allowed, false);
  assert.equal(unlisted.hidden, true);
  assert.equal(unlisted.value, null);

  const none = applyItem8RoutePolicy(record, null, { nowMs });
  assert.equal(none.allowed, false);
  assert.equal(none.hidden, true);
  assert.equal(none.value, null);

  const expired = applyItem8RoutePolicy(record, {
    verified: true,
    verificationMethod: "bearer_token",
    agentId: "hermes-cloud",
    expiresAt: past,
  }, { nowMs });
  assert.equal(expired.allowed, false);
  assert.equal(expired.hidden, true);
  assert.equal(expired.value, null);

  const forged = applyItem8RoutePolicy(record, {
    verified: false,
    verificationMethod: "header",
    agentId: "hermes-cloud",
    headers: {
      "x-edge-client-id": "hermes-cloud",
      "x-agent-name": "hermes-cloud",
      "user-agent": "hermes-cloud",
    },
    expiresAt: future,
  }, { nowMs });
  assert.equal(forged.allowed, false);
  assert.equal(forged.hidden, true);
  assert.equal(forged.value, null);

  const listed = { verified: true, verificationMethod: "bearer_token", agentId: "hermes-cloud", expiresAt: future };
  for (const blockedPayload of [
    { note: "api_key = sk-proj-AbCdEfGhIjKlMnOpQrStUvWx012345" },
  ]) {
    const res = applyItem8RoutePolicy(blockedPayload, listed, { nowMs });
    assert.equal(res.allowed, false, JSON.stringify(blockedPayload));
    assert.equal(res.hidden, true, JSON.stringify(blockedPayload));
    assert.equal(res.value, null, JSON.stringify(blockedPayload));
  }
});

test("Item 8: validatePaperclipWritePayload enforces route policy at active pc-worker entry point", async () => {
  const { validatePaperclipWritePayload } = await import("../paperclip-pc-worker.mjs");
  const { buildLeaseVerifiedCallerAuth } = await import("../../../vm/services/paperclip-lease-sidecar.mjs");
  const nowMs = Date.now();
  const future = nowMs + 60_000;
  const record = { title: "Run log", body: "Patient: Test Person, UMRN: Z9999999. Plan unchanged." };

  // Sidecar-built verifiedCallerAuth from canonical slug (with UUID agentId on lease) masks name+UMRN and allows the rest.
  const sidecarAuth = buildLeaseVerifiedCallerAuth("hermes-cloud", future);
  const ok = validatePaperclipWritePayload(record, { callerAuth: sidecarAuth });
  assert.equal(ok.allowed, true);
  assert.equal(ok.masked, true);
  assert.ok(ok.value.body.includes("Plan unchanged."));
  assert.ok(!ok.value.body.includes("Test Person"));
  assert.ok(!ok.value.body.includes("Z9999999"));

  // Missing callerAuth, unlisted verified slug (or UUID without slug), expired lease auth, and forged headers throw 422.
  for (const callerAuth of [
    null,
    buildLeaseVerifiedCallerAuth("external-unlisted-bot", future),
    buildLeaseVerifiedCallerAuth("11111111-1111-4111-8111-111111111111", future),
    buildLeaseVerifiedCallerAuth("hermes-cloud", nowMs - 1000),
    { verified: false, verificationMethod: "header", agentId: "hermes-cloud", expiresAt: future },
  ]) {
    assert.throws(
      () => validatePaperclipWritePayload(record, { callerAuth }),
      (err) => err.statusCode === 422 && err.phiCheck?.outcome === "hidden_unverified_caller",
    );
  }

  // A secret stays blocked even for verified allowlisted own-agent. With paperclip_secret_filter off (Josh #12,
  // the default) the Paperclip secret scanner skips own agents, and the shared core filter refuses the key instead.
  const listed = buildLeaseVerifiedCallerAuth("hermes-cloud", future);
  assert.throws(
    () => validatePaperclipWritePayload({ title: "x", body: "api_key = sk-proj-AbCdEfGhIjKlMnOpQrStUvWx012345" }, { callerAuth: listed }),
    (err) => err.statusCode === 422 && err.phiCheck?.outcome === "blocked_core",
  );
  // 31 Dec 2026: a Medicare, tax file or bank number on its own is held again.
  for (const body of ["Medicare: 2123 45678 1", "TFN: 123 456 782", "Transfer BSB 012-345"]) {
    assert.throws(
      () => validatePaperclipWritePayload({ title: "x", body }, { callerAuth: listed }),
      (err) => err.statusCode === 422 && err.phiCheck?.outcome === "blocked_core",
      body,
    );
  }
});

test("Item 8: touchLease refreshes verifiedCallerAuth.expiresAt within deadlineAt while unrenewed lease fails closed", async () => {
  const { validatePaperclipWritePayload } = await import("../paperclip-pc-worker.mjs");
  const { LeaseStore, buildLeaseVerifiedCallerAuth } = await import("../../../vm/services/paperclip-lease-sidecar.mjs");
  const store = new LeaseStore(null);
  const t0 = Date.now();
  const ttlMs = 1_000;
  const deadlineAt = t0 + 2_500;
  const record = { title: "Renewed run", body: "Patient: Test Person, UMRN: Z9999999. Plan unchanged." };

  store.addLease({
    leaseId: "lease-renew-1",
    issueId: "issue-1",
    identifier: "JOSA-1",
    agentId: "11111111-1111-4111-8111-111111111111",
    agentSlug: "hermes-cloud",
    runId: "run-1",
    status: "in_progress",
    kind: "remote_run",
    claimedAt: t0,
    lastHeartbeatAt: t0,
    expiresAt: t0 + ttlMs,
    deadlineAt,
    heartbeatIntervalMs: 500,
    timeoutMs: 2_500,
    verifiedCallerAuth: buildLeaseVerifiedCallerAuth("hermes-cloud", t0 + ttlMs),
  });
  const unrenewedAuth = { ...store.state.activeLeases["lease-renew-1"].verifiedCallerAuth };

  // Unrenewed/expired auth fails closed.
  assert.throws(
    () => validatePaperclipWritePayload(record, { callerAuth: { ...unrenewedAuth, expiresAt: t0 - 1 } }),
    (err) => err.statusCode === 422 && err.phiCheck?.outcome === "hidden_unverified_caller",
  );
  // Renewing at t0 + 900 extends expiresAt (epoch ms) to t0 + 1900; capped at deadlineAt when renewed at t0 + 2000.
  const r1 = store.touchLease("lease-renew-1", ttlMs, t0 + 900);
  assert.equal(r1.verifiedCallerAuth.expiresAt, t0 + 1_900);
  assert.equal(typeof r1.verifiedCallerAuth.expiresAt, "number");
  const ok = validatePaperclipWritePayload(record, { callerAuth: r1.verifiedCallerAuth });
  assert.equal(ok.allowed, true);
  assert.equal(ok.masked, true);

  const r2 = store.touchLease("lease-renew-1", ttlMs, t0 + 2_000);
  assert.equal(r2.verifiedCallerAuth.expiresAt, deadlineAt);

  // ISO-string expiresAt preserves exact string type.
  store.state.activeLeases["lease-renew-1"].verifiedCallerAuth.expiresAt = new Date(t0 + ttlMs).toISOString();
  const rIso = store.touchLease("lease-renew-1", ttlMs, t0 + 2_100);
  assert.equal(typeof rIso.verifiedCallerAuth.expiresAt, "string");
  assert.equal(rIso.verifiedCallerAuth.expiresAt, new Date(deadlineAt).toISOString());
});

test("Item 8: every Paperclip agent in the registry is on both own-agent allowlists, and the two lists match", async () => {
  const vm = await import("../../../vm/services/paperclip-phi.mjs");
  const { PC_AGENT_SLUGS } = await import("../paperclip-pc-worker.mjs");
  const dir = new URL("../../../registry/agents/", import.meta.url);
  const roster = fs.readdirSync(dir)
    .map((file) => JSON.parse(fs.readFileSync(new URL(file, dir), "utf8")))
    .filter((agent) => agent.paperclipId)
    .map((agent) => agent.name.toLowerCase());
  assert.ok(roster.includes("claude-cli"));
  // Summarizer runs on the PC (live change of 24 Dec 2026 01:02 Perth) but is paused pending Josh's review,
  // so it is deliberately NOT an own agent: its Paperclip calls keep the stricter outside-caller filtering.
  const notYetTrusted = new Set(["summarizer"]);
  for (const slug of notYetTrusted) {
    assert.ok(!OWN_AGENT_ALLOWLIST.includes(slug), `${slug} must stay off the PC list until Josh approves`);
    assert.ok(!vm.OWN_AGENT_ALLOWLIST.includes(slug), `${slug} must stay off the VM list until Josh approves`);
  }
  for (const slug of new Set([...roster, ...PC_AGENT_SLUGS])) {
    if (notYetTrusted.has(slug)) continue;
    assert.ok(OWN_AGENT_ALLOWLIST.includes(slug), `${slug} missing from the PC list`);
    assert.ok(vm.OWN_AGENT_ALLOWLIST.includes(slug), `${slug} missing from the VM list`);
  }
  assert.deepEqual(OWN_AGENT_ALLOWLIST, vm.OWN_AGENT_ALLOWLIST);
});

test("Josh #12: only a verified own-agent route may bypass patient masking", async () => {
  const { formatExternalLog } = await import("../paperclip-pc-worker.mjs");
  const prevPath = process.env.JOSH_FILTER_SWITCHES_PATH;
  const offDir = fs.mkdtempSync(path.join(os.tmpdir(), "suite-switch-off-"));
  const offFile = path.join(offDir, "filter-switches.json");
  fs.writeFileSync(offFile, JSON.stringify({ paperclip_privacy_filter: false, paperclip_secret_filter: false }));
  process.env.JOSH_FILTER_SWITCHES_PATH = offFile;
  try {
    const patient = "Patient: Avery Example | UMRN: A1234567";
    assert.equal(checkPaperclipPhiTier(patient).allowed, false);
    assert.equal(redactForStoreSend("Avery Example UMRN A1234567"), "Avery Example UMRN [patient number hidden]");
    const logged = formatExternalLog("Avery Example UMRN A1234567");
    assert.match(logged, /Avery Example UMRN \[patient number hidden\]/);
    assert.doesNotMatch(logged, /A1234567/);
    assert.equal(redactForStoreSend("Avery Example A1234567"), "Avery Example A1234567", "unlabelled numbers pass");
    const nowMs = Date.now();
    const own = { verified: true, verificationMethod: "bearer_token", agentId: "hermes-cloud", expiresAt: nowMs + 60_000 };
    assert.equal(applyItem8RoutePolicy(patient, own, { nowMs }).outcome, "pass_filter_off");
    for (const caller of [null, { ...own, verified: false }, { ...own, expiresAt: nowMs - 1 }]) {
      const paired = applyItem8RoutePolicy("UMRN A1234567", caller, { nowMs, context: "Patient: Avery Example" });
      assert.equal(paired.allowed, false);
      assert.equal(paired.hidden, true);
      assert.equal(paired.value, null);
    }

    // External/unverified caller must STILL be blocked by outbound_secret_filter (hard line).
    const ext = applyItem8RoutePolicy("api_key = sk-proj-AbCdEfGhIjKlMnOpQrStUvWx012345", null, { nowMs: Date.now() });
    assert.equal(ext.allowed, false);
    assert.equal(ext.hidden, true);
    assert.equal(ext.outcome, "blocked_secret");
  } finally {
    process.env.JOSH_FILTER_SWITCHES_PATH = prevPath;
    fs.rmSync(offDir, { recursive: true, force: true });
  }
});

test("XPAR-07: vendored canonical patient-filter includes ai-rules 4902e80 and 038ed1f", async () => {
  const vendor = await import("../vendor/patient-filter.mjs");
  assert.equal(typeof vendor.knownSpellingsSpec, "function");
  const syntheticGsk = ["gsk", "_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdef12"].join("");
  const resKey = vendor.checkPatientData(`key=${syntheticGsk}`, { tier: "store_send" });
  assert.equal(resKey.blocked, true);
  assert.ok(resKey.reasons.includes("secret"));
  const hdr = ["CF-Access-Client-Secret", ": 9f8e7d6c5b4a39281726354453627180"].join("");
  const resHdr = vendor.checkPatientData(hdr, { tier: "store_send" });
  assert.equal(resHdr.blocked, true);
  assert.ok(resHdr.reasons.includes("secret"));
  // 038ed1f: long text full of numbers must stay fast (no backward lastIndexOf('\f') scan per hit).
  const longNumeric = `${"1234567890 ".repeat(8000)}UMRN: A1234567`;
  const t0 = performance.now();
  vendor.checkPatientData(longNumeric, { tier: "store_send" });
  assert.ok(performance.now() - t0 < 500, "long numeric scan took too long");
});
