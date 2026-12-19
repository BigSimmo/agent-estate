// JOSA-1095: shared B3 case file (ai-rules fccb28f) verdicts on the Paperclip write tier. Synthetic data only.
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

test("B3 secret case: write tier does not claim it, store_send redaction does", () => {
  const c = cases.find((x) => x.kind === "secret");
  const text = c.secret_parts.join("");
  assert.ok(!redactForStoreSend(text).includes(c.secret_parts.slice(c.sensitive_from).join("")));
});

test("redactForStoreSend still redacts existing cases", () => {
  assert.equal(redactForStoreSend("Patient: Avery Example | UMRN: A1234567"), STORE_SEND_REDACTION_STUB);
  assert.equal(redactForStoreSend("Admitted to ward 4 under mental health act"), STORE_SEND_REDACTION_STUB);
  assert.equal(redactForStoreSend("clozapine review"), STORE_SEND_REDACTION_STUB);
  assert.match(redactForStoreSend("key sk-abcdefghijklmnopqrstuvwxyz123456 here"), /\[SECRET_REDACTED\]/);
  assert.equal(redactForStoreSend("hello world"), "hello world");
});
