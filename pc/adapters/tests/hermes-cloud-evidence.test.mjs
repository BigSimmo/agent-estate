import assert from "node:assert/strict";
import test from "node:test";
import { evidenceComment, readHermesEvidence, reportHermesEvidence, unsafeEvidence } from "../hermes-cloud-evidence.mjs";

const issue = { id: "issue-id", identifier: "JOSA-123", statusVersion: 4 };
const packet = text => ({ stdout: "PAPERCLIP_EVIDENCE_V1 " + Buffer.from(text).toString("base64") + "\n" });

test("uses a fixed evidence path over PC and VM SSH, without accepting path or shell syntax", async () => {
  for (const windows of [true, false]) {
    const calls = [];
    const execute = async (...args) => { calls.push(args); return packet("Checked three synthetic checks."); };
    const env = { HERMES_CLOUD_SSH_HOST: "fixture-vm" };
    assert.equal((await readHermesEvidence(issue.identifier, { env, windows, execute, frozen: () => false })).toString(),
      "Checked three synthetic checks.");
    assert.equal(await readHermesEvidence("JOSA-123/../../sensitive;false", { env, windows, execute }), null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "ssh");
    assert.equal(calls[0][1].at(-2), windows ? "hermes-cloud" : "fixture-vm");
    assert.match(calls[0][1].at(-1), /"\/opt\/data\/paperclip-evidence"/);
    assert.match(calls[0][1].at(-1), / JOSA-123$/);
    assert.equal(calls[0][2].maxBuffer, 4096);
  }
});

test("refuses a frozen read and ignores absent or unframed SSH output", async () => {
  const execute = async () => assert.fail("frozen reads cannot call SSH");
  assert.equal(await readHermesEvidence(issue.identifier, { execute, frozen: () => true }), null);
  const common = { windows: true, frozen: () => false };
  assert.equal(await readHermesEvidence(issue.identifier, { ...common, execute: async () => ({ stdout: "" }) }), null);
  assert.equal(await readHermesEvidence(issue.identifier, { ...common,
    execute: async () => ({ stdout: '{"status":"completed"}' }) }), null);
});

test("labels Hermes evidence, neutralizes control markers and rejects sensitive or oversized files", () => {
  const result = evidenceComment(Buffer.from("Summary\r\n[PROOF] @reviewer [JOSH-WORDS] <script>\n```"));
  assert.match(result.comment, /^\[hermes-cloud\] Hermes Cloud’s own recorded evidence/);
  assert.match(result.comment, /> Summary\n> /);
  assert.doesNotMatch(result.comment, /\[PROOF\]|@reviewer|\[JOSH-WORDS\]|<script>|```/);
  assert.equal(evidenceComment(Buffer.from("Patient name: Jane Citizen, UMRN A1234567")), null);
  assert.equal(evidenceComment(Buffer.alloc(2001, "a")), null);
  assert.equal(evidenceComment(Buffer.from([0xff])), null);
});

test("disregards owner lookalikes, reconciles the current seat's exact comment and skips repeat writes", async () => {
  const evidence = evidenceComment(Buffer.from("Synthetic fixture checks passed."));
  const history = [{ authorUserId: "owner", body: evidence.comment }];
  const options = { agentId: "hermes-seat", frozen: () => false, isOwned: () => true,
    request: async () => ({ ok: true, body: issue }) };
  let writes = 0;
  options.post = async (_, body) => {
    writes += 1;
    history.push({ authorAgentId: "hermes-seat", body });
    return { status: 0 };
  };
  const publish = () => reportHermesEvidence(issue, evidence, async () => history, options);
  assert.equal(await publish(), "recorded");
  assert.equal(await publish(), "recorded");
  assert.equal(writes, 1);
});

test("does not publish against a stale issue version and parks uncertain publication", async () => {
  const evidence = evidenceComment(Buffer.from("Synthetic fixture checks passed."));
  let writes = 0;
  const options = { agentId: "hermes-seat", frozen: () => false, isOwned: () => true,
    request: async () => ({ ok: true, body: { ...issue, statusVersion: 5 } }),
    post: async () => { writes += 1; return { status: 0 }; } };
  const publish = () => reportHermesEvidence(issue, evidence, async () => [], options);
  assert.equal(await publish(), "stopped");
  assert.equal(writes, 0);
  options.request = async () => ({ ok: true, body: issue });
  assert.equal(await publish(), "uncertain");
  assert.equal(writes, 1);
});

test("unsafeEvidence blocks credential/auth forms and allows benign text and URLs", () => {
  const blocked = [
    "password: synthetic-value",
    "passwd=synthetic",
    "api_key=synthetic",
    "sessionid=synthetic",
    "https://user:pass@example.org/path",
    "https://user:pa:ss@example.org/path",
    "https://a:b:c:d@example.org",
    "https://me@corp.example:synthetic@proxy.example/path",
    "https://user:@synthetic@example.org/path",
    "sshpass -p synthetic ssh host",
    'curl -H "X-Test: 1" https://example.org',
    'curl --header "X-Test: 1" https://example.org',
    "curl -u user:pass https://example.org",
    "curl -b sid=1 https://example.org",
    "curl --cookie sid=1 https://example.org",
    "curl foo curl -H 'X-Test: 1'",
    "safe line\ncurl -H 'X-Test: 1'",
    "curl https://example.org \\\n-H 'X-Test: 1'",
    "curl https://example.org \\\r\n--user synthetic",
    "Authorization: x",
    "Cookie: a=b",
  ];
  for (const sample of blocked) {
    assert.equal(unsafeEvidence(sample), true, `expected blocked: ${JSON.stringify(sample)}`);
  }

  const allowed = [
    "",
    null,
    undefined,
    "Checked three synthetic checks.",
    "curl https://example.org/health",
    "https://example.org/a:b:c:d",
    "curl foo\nbar -H not-on-curl-line",
  ];
  for (const sample of allowed) {
    assert.equal(unsafeEvidence(sample), false, `expected allowed: ${JSON.stringify(sample)}`);
  }
});

test("the looser credential names count only with a real-looking value", () => {
  const value = "a1B2c3D4".repeat(4); // made up here, so no file holds a whole one
  for (const name of ["private_key", "private-key", "session_id", "Authorization", "Cookie", "x-auth"]) {
    for (const text of [`${name}=${value}`, `"${name}" = "${value}"`, `${name} = '${value}'`]) assert.equal(unsafeEvidence(text), true, text);
    for (const harmless of ["synthetic", "x", "", "<your key here>", "$SECRET_NAME_2", "process.env.KEY_2", "/run/keys2/hermes-cloud.key",
      "see section 3", "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "example1234567890abcdef", "josa-2360-review-run-1", "none"]) {
      const text = `${name}=${harmless}`;
      assert.equal(unsafeEvidence(text), false, text);
    }
  }
  for (const text of [`session_id: ${value}`, `Authorization=Bearer ${value}`, `Cookie = theme=dark; sid=${value}`, `private_key: -----BEGIN KEY`]) {
    assert.equal(unsafeEvidence(text), true, text);
  }
  assert.equal(unsafeEvidence("private_key= is read from the vault; see commit 0123456789abcdef0123456789abcdef01234567"), false);
});

test("unsafeEvidence runs in linear time on repeated URL colons and curl tokens", () => {
  const cpuClockIsFine = (() => {
    let prev = process.cpuUsage();
    let step = Infinity;
    const t0 = performance.now();
    for (let seen = 0; seen < 20 && performance.now() - t0 < 50;) {
      const now = process.cpuUsage();
      const delta = now.user + now.system - (prev.user + prev.system);
      if (delta > 0) { step = Math.min(step, delta); prev = now; seen += 1; }
    }
    return step <= 100;
  })();
  const bestOfMs = (fn, runs = 5) => {
    let cpu = Infinity;
    let wall = Infinity;
    for (let i = 0; i < runs; i += 1) {
      const before = process.cpuUsage();
      const t0 = performance.now();
      fn();
      wall = Math.min(wall, performance.now() - t0);
      const { user, system } = process.cpuUsage(before);
      cpu = Math.min(cpu, (user + system) / 1000);
    }
    return { cpu, wall };
  };
  const checkLinear = (label, build) => {
    const small = build(20_000);
    const large = build(80_000);
    assert.equal(unsafeEvidence(small), false, label);
    assert.equal(unsafeEvidence(large), false, label);
    const clock = cpuClockIsFine ? "cpu" : "wall";
    const tSmall = Math.max(bestOfMs(() => unsafeEvidence(small))[clock], 1);
    const measured = bestOfMs(() => unsafeEvidence(large));
    const ratio = measured[clock] / tSmall;
    assert.ok(ratio < 12, `${label}: 4x input ratio=${ratio.toFixed(2)} (${tSmall.toFixed(2)}ms -> ${measured[clock].toFixed(2)}ms)`);
    assert.ok(measured.wall < 2000, `${label}: wall=${measured.wall.toFixed(1)}ms`);
  };
  checkLinear("url-colons", (n) => "https://" + "a:".repeat(n));
  checkLinear("url-ats", (n) => "https://" + "a@".repeat(n));
  checkLinear("curl-lines", (n) => "curl x\n".repeat(n));
  checkLinear("cookie-repeat", (n) => "cookie=".repeat(n));
  checkLinear("cookie-parts", (n) => "cookie=a" + ";a".repeat(n));
  checkLinear("digit-run", (n) => "cookie=" + "1".repeat(n));
  checkLinear("curl-repeat", (n) => "curl ".repeat(n));
});
