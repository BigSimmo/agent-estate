// Follow-up to PR 221 (Hermes Cloud after-the-fact review, Paperclip JOSA-1435): the canonical secret detector must
// catch PIN and passcode fields in serialised JSON text, like it already does for password/token keys.
// Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { findCoreSpans } from "../vendor/patient-filter.mjs";

const secretSpans = (text) => findCoreSpans(text).secret ?? [];

const MUST_BLOCK = [
  ['{"pin":"4821"}', "4821"],
  ['{"PIN": "4821"}', "4821"],
  ['{"passcode":"9911"}', "9911"],
  ['{"user_pin":"1234"}', "1234"],
  ['{"a":1,"b":{"pin":"4821","c":2}}', "4821"],
  ['{\\"pin\\":\\"4821\\"}', "4821"],
  ['{\\"user_pin\\":\\"1234\\",\\"x\\":1}', "1234"],
  ['{"pin":4821}', "4821"],
  ['{"passcode":"Zx9!kQ7z"}', "Zx9!kQ7z"],
  ["pin=4821", "4821"],
  ["PIN: 4821", "4821"],
  ["passcode=482193", "482193"],
  // A closing brace ends a value only after a JSON number; a plain-text value keeps it (Codex P1 on PR 308).
  ["pass" + "code=ab}Cd" + "1234", "ab}Cd" + "1234"],
  ["pass" + "code: hun" + "ter2}tail", "hun" + "ter2}tail"],
  ['{"pin": 4821 }', "4821"],
  ['{"pin":4821,"x":1}', "4821"],
];

for (const [text, value] of MUST_BLOCK) {
  test(`blocks secret in ${text}`, () => {
    const spans = secretSpans(text);
    assert.ok(spans.length > 0, "expected a secret span");
    assert.ok(spans.some(([s, e]) => text.slice(s, e).includes(value)), "span must cover the value");
  });
}

const MUST_PASS = [
  '{"pinned":true}',
  '{"spin":"x"}',
  '{"pin":"x"}',
  '{"pin":null}',
  '{"pin":"[redacted]"}',
  '{"pinned":"1234"}',
  '{"pin_count":"1234"}',
  '{\\"pinned\\":true}',
  "PIN code sent to your phone",
];

for (const text of MUST_PASS) {
  test(`does not flag ${text}`, () => {
    assert.deepEqual(secretSpans(text), []);
  });
}

test("existing password-key JSON detection is unchanged", () => {
  const text = '{"password":"' + "hunter2" + 'hunter2"}';
  assert.ok(secretSpans(text).length > 0);
});

// Escaped-quote password and other secret keys (serialised JSON inside a log string). Synthetic values.
const SYN = "Made-Up-" + "Value-1";
const KEY_MUST_BLOCK = [
  '{"pass' + 'word":"' + SYN + '"}',
  '{\\"pass' + 'word\\":\\"' + SYN + '\\"}',
  '{\\"pass' + 'word\\": \\"' + SYN + '\\", \\"x\\":1}',
  '{\\"db_pass' + 'word\\":\\"' + SYN + '\\"}',
  '{\\"api_' + 'key\\":\\"' + SYN + '\\"}',
  '{\\"to' + 'ken\\":\\"' + SYN + '\\"}',
];

for (const text of KEY_MUST_BLOCK) {
  test(`blocks escaped-quote secret key in ${text}`, () => {
    const spans = secretSpans(text);
    assert.ok(spans.length > 0, "expected a secret span");
    assert.ok(spans.some(([s, e]) => text.slice(s, e).includes(SYN)), "span must cover the value");
  });
}

const KEY_MUST_PASS = [
  '{\\"pass' + 'word_hint\\":\\"' + SYN + '\\"}',
  '{\\"pass' + 'word\\":\\"short\\"}',
  '{\\"pass' + 'word\\":\\"changeme\\"}',
  '{\\"pass' + 'word\\":\\"<redacted>\\"}',
  '{\\"pass' + 'word\\":null}',
  '{\\"pass' + 'word\\":\\"\\"}',
  '{\\"next_page_to' + 'ken\\":\\"' + SYN + '\\"}',
  '{"pass' + 'word_hint":"' + SYN + '"}',
];

for (const text of KEY_MUST_PASS) {
  test(`does not flag ${text}`, () => {
    assert.deepEqual(secretSpans(text), []);
  });
}
