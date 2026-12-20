// JOSA-1095: shared B3 case file (ai-rules f8cacca) verdicts on the Paperclip write tier. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { checkPaperclipPhiTier, redactForStoreSend, STORE_SEND_REDACTION_STUB } from "../phi-filter.mjs";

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
  assert.deepEqual(multi.canonicalReasons, ["secret", "bank_account"]);
  assert.equal(multi.reason, "secret,bank_account");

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
  assert.equal(redactForStoreSend("Patient: Avery Example | UMRN: A1234567"), STORE_SEND_REDACTION_STUB);
  assert.equal(redactForStoreSend("Admitted to ward 4 under mental health act"), STORE_SEND_REDACTION_STUB);
  assert.equal(redactForStoreSend("clozapine review"), STORE_SEND_REDACTION_STUB);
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
