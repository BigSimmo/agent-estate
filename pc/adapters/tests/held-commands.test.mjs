// Package 12: Held commands rule (Option B, Josh 22 Dec 2026).
// Exact 7 AUTO_HOLD rules from ai-rules/scripts/admin-broker/admin-core.mjs:387-395 (zero new hold categories):
// held commands refuse card taps (hard-line-needs-typed-words) and accept valid signed typed approvals;
// ordinary prompts accept both card taps (with matching question) and typed approvals.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  HELD_COMMAND_RULES,
  MARKER_V2,
  RUN_STEP,
  canonicalV2,
  detectHardLine,
  detectHeldCommandReason,
  findOwnerApprovalForRun,
  loadOwnerPublicKeys,
  verifyOwnerApprovalV2,
  withOwnerApprovalLine,
} from "../owner-approval.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(tmpdir(), "held-cmds-"));
const kp = generateKeyPairSync("ed25519");
const rawPub = kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const keyFile = path.join(tmp, "keys.json");
writeFileSync(keyFile, JSON.stringify({ "hc-k1": rawPub }));
const keys = loadOwnerPublicKeys({ path: keyFile });
const ledger = path.join(tmp, "run-ledger.jsonl");
process.env.PAPERCLIP_OWNER_APPROVAL_RUN_LEDGER = ledger;
beforeEach(() => rmSync(ledger, { recursive: true, force: true }));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const ISSUE = { id: "iss-hc-1", identifier: "JOSA-9999" };
const NOW = Date.parse("2026-12-22T01:30:00Z");
const SAID = "2026-12-22T09:00:00+08:00";
const EXP = "2026-12-22T02:00:00+00:00";
const QUESTION = "Run JOSA-9999 command?";

function signRec(over = {}) {
  const rec = {
    v: 1,
    id: "hc-1",
    kind: "typed",
    claude_msg_id: "msg-hc-1",
    said_at: SAID,
    issued_at: "2026-12-22T01:00:30+00:00",
    expires_at: EXP,
    scope: { targets: [ISSUE.identifier], steps: [RUN_STEP] },
    risk: "low",
    key_id: "hc-k1",
    words: "yes, run JOSA-9999",
    ...over,
  };
  if (rec.kind === "card") delete rec.words;
  rec.sig = edSign(null, canonicalV2(rec), kp.privateKey).toString("base64");
  return rec;
}

const mkCard = (over = {}) => signRec({
  id: "hc-card-1",
  kind: "card",
  card: { id: "card-hc-1", question: QUESTION, option: "Yes" },
  ...over,
});

const comment = (rec) => ({ id: "c1", body: `Relayed.\n${MARKER_V2} ${JSON.stringify(rec)}` });

const HELD_CASES = [
  ["Defender", "Set-MpPreference -DisableRealtimeMonitoring $true", "switches off, reconfigures or carves out Microsoft Defender"],
  ["Firewall", "New-NetFirewallRule -DisplayName OpenPort -LocalPort 8080 -Action Allow", "changes the firewall or opens an inbound port"],
  ["Windows accounts", "net localgroup Administrators alice /add", "creates or changes a Windows account or group"],
  ["Disk/BitLocker/Shadow copies", "vssadmin delete shadows /all /quiet", "touches disks, partitions, boot or recovery settings, BitLocker, restore points or shadow copies"],
  ["Remote access", "Enable-PSRemoting -Force", "changes remote access to the PC"],
  ["System folder ACLs", "icacls C:\\ProgramData\\AgentAdminBroker /grant Everyone:F", "changes permissions on a system folder (it could let any process change what runs elevated)"],
  ["Tailscale", "tailscale down", "changes Tailscale, the cloud link to the PC"],
];

const ORDINARY_CASES = [
  "fix a typo in README.md and run unit tests",
  "New-NetFirewallRule -DisplayName OutboundAPI -Direction Outbound -Action Allow",
  "tailscale status",
  "Get-MpComputerStatus",
  "Set-ExecutionPolicy RemoteSigned -Scope CurrentUser",
  "Restart-Computer -Confirm:$false",
];

test("exactly 7 AUTO_HOLD rules are defined (zero new hold categories)", () => {
  assert.equal(HELD_COMMAND_RULES.length, 7);
  assert.equal(HELD_CASES.length, 7);
  // Cross-check verbatim parity against ai-rules admin-core.mjs when present on the host.
  const adminCorePath = "C:\\Users\\joshs\\ai-rules\\scripts\\admin-broker\\admin-core.mjs";
  if (existsSync(adminCorePath)) {
    const src = readFileSync(adminCorePath, "utf8");
    const m = src.match(/const AUTO_HOLD = \[([\s\S]*?)\r?\n\];/);
    assert.ok(m, "AUTO_HOLD block found in admin-core.mjs");
    const lines = m[1].split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith("[/"));
    assert.equal(lines.length, 7);
    for (let i = 0; i < 7; i++) {
      const [re, reason] = HELD_COMMAND_RULES[i];
      assert.equal(lines[i], `[/${re.source}/${re.flags}, '${reason}'],`, `rule ${i} matches admin-core.mjs verbatim`);
    }
  }
});

test("all 7 held command categories refuse card taps and accept typed approvals", () => {
  for (const [label, prompt, expectedReason] of HELD_CASES) {
    assert.equal(detectHeldCommandReason(prompt), expectedReason, `${label} reason`);

    // Card tap (low risk, matching question) -> REFUSED
    const cardLow = findOwnerApprovalForRun([comment(mkCard({ risk: "low" }))], {
      issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: expectedReason,
    });
    assert.equal(cardLow.ok, false, `${label} card(low) refused`);
    assert.equal(cardLow.reason, "hard-line-needs-typed-words", `${label} card(low) code`);

    // Card tap (without question, as in run-openclaw.mjs) -> REFUSED with hard-line-needs-typed-words
    const cardNoQ = findOwnerApprovalForRun([comment(mkCard({ risk: "low" }))], {
      issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, heldCommandReason: expectedReason,
    });
    assert.equal(cardNoQ.ok, false, `${label} card(no question) refused`);
    assert.equal(cardNoQ.reason, "hard-line-needs-typed-words", `${label} card(no question) code`);

    // Card tap (hard_line risk) -> REFUSED
    const cardHard = findOwnerApprovalForRun([comment(mkCard({ risk: "hard_line" }))], {
      issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: expectedReason,
    });
    assert.equal(cardHard.ok, false, `${label} card(hard_line) refused`);
    assert.equal(cardHard.reason, "hard-line-needs-typed-words", `${label} card(hard_line) code`);

    // Typed approval (low risk, mirroring admin-core.mjs:271-276) -> ACCEPTED
    const typedLow = findOwnerApprovalForRun([comment(signRec({ id: `typed-${label}`, risk: "low" }))], {
      issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, heldCommandReason: expectedReason,
    });
    assert.equal(typedLow.ok, true, `${label} typed(low) accepted`);
    assert.equal(typedLow.heldReason, expectedReason);

    // Typed approval (hard_line risk) -> ACCEPTED
    const typedHard = findOwnerApprovalForRun([comment(signRec({ id: `typed-hl-${label}`, risk: "hard_line" }))], {
      issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, heldCommandReason: expectedReason,
    });
    assert.equal(typedHard.ok, true, `${label} typed(hard_line) accepted`);
  }
});

test("ordinary non-held commands return empty reason and accept both card taps and typed approvals", () => {
  for (const prompt of ORDINARY_CASES) {
    assert.equal(detectHeldCommandReason(prompt), "", prompt);
  }
  const cardOk = findOwnerApprovalForRun([comment(mkCard({ risk: "low" }))], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: null,
  });
  assert.equal(cardOk.ok, true, cardOk.reason);
  assert.equal(cardOk.heldReason, null);

  // Without question on ordinary command, card still fails card-question-mismatch (unchanged run-path contract)
  const cardNoQ = findOwnerApprovalForRun([comment(mkCard({ risk: "low" }))], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, heldCommandReason: null,
  });
  assert.equal(cardNoQ.ok, false);
  assert.equal(cardNoQ.reason, "card-question-mismatch");

  const typedOk = findOwnerApprovalForRun([comment(signRec({ id: "ord-typed", risk: "low" }))], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, heldCommandReason: null,
  });
  assert.equal(typedOk.ok, true, typedOk.reason);
});

test("withOwnerApprovalLine integration: ordinary stays unheld, held requires typed approval", () => {
  // Ordinary + card tap with matching question -> ACCEPTED
  const ordCard = withOwnerApprovalLine(ORDINARY_CASES[0], [comment(mkCard())], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION,
  });
  assert.ok(ordCard.line);
  assert.equal(ordCard.reason, null);
  assert.equal(ordCard.heldReason, null);

  // Ordinary + typed -> ACCEPTED
  const ordTyped = withOwnerApprovalLine(ORDINARY_CASES[0], [comment(signRec())], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW,
  });
  assert.ok(ordTyped.line);
  assert.equal(ordTyped.heldReason, null);

  // Held (auto-detected) + card tap -> REFUSED, onRefusal called with hard-line-needs-typed-words
  const refusals = [];
  const heldCard = withOwnerApprovalLine("Please run tailscale down on this PC", [comment(mkCard())], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION,
    onRefusal: (code, id) => refusals.push([code, id]),
  });
  assert.equal(heldCard.line, null);
  assert.equal(heldCard.reason, "hard-line-needs-typed-words");
  assert.equal(heldCard.heldReason, HELD_CASES[6][2]);
  assert.deepEqual(refusals, [["hard-line-needs-typed-words", "hc-card-1"]]);

  // Held (auto-detected) + typed -> ACCEPTED
  const heldTyped = withOwnerApprovalLine("Please run tailscale down on this PC", [comment(signRec({ id: "hc-typed-int" }))], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW,
  });
  assert.ok(heldTyped.line);
  assert.equal(heldTyped.reason, null);
  assert.equal(heldTyped.heldReason, HELD_CASES[6][2]);

  // Explicit heldCommandReason: null suppresses auto-detection (used by run-openclaw.mjs after scanning rawPrompt)
  const suppressed = withOwnerApprovalLine("note: tailscale down", [comment(mkCard())], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: null,
  });
  assert.ok(suppressed.line);
  assert.equal(suppressed.heldReason, null);
});

test("security refusal order is preserved on held commands", () => {
  const held = HELD_CASES[1][2];

  const tampered = mkCard();
  tampered.card.option = "Yes, definitely";
  assert.equal(findOwnerApprovalForRun([comment(tampered)], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: held,
  }).reason, "bad-signature");

  const expired = mkCard({ said_at: "2026-12-20T09:00:00+08:00", expires_at: "2026-12-20T02:00:00+00:00" });
  assert.equal(findOwnerApprovalForRun([comment(expired)], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: held,
  }).reason, "expired");

  const estop = mkCard({ card: { id: "card-e", question: "Release the ESTOP?", option: "Yes" } });
  assert.equal(findOwnerApprovalForRun([comment(estop)], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: "Release the ESTOP?", heldCommandReason: held,
  }).reason, "estop-josh-only");

  // Out-of-scope valid card on held command still refuses with hard-line-needs-typed-words (matching verifyOwnerApprovalV2 order)
  const wrongScope = mkCard({ scope: { targets: ["JOSA-OTHER"], steps: [RUN_STEP] } });
  assert.equal(findOwnerApprovalForRun([comment(wrongScope)], {
    issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION, heldCommandReason: held,
  }).reason, "hard-line-needs-typed-words");

  // V2_HARD_LINES remains closed (matches approval_record.py and owner-record.mjs)
  assert.equal(verifyOwnerApprovalV2(signRec(), { target: ISSUE.identifier, step: RUN_STEP, hard_line: "held-command" }, {
    publicKeys: keys, agent: "openclaw-cloud", now: NOW,
  }).reason, "unknown-hard-line");
});

test("run-openclaw.mjs wires detectHeldCommandReason(rawPrompt) into withOwnerApprovalLine", () => {
  const src = readFileSync(path.join(dir, "..", "run-openclaw.mjs"), "utf8");
  assert.match(src, /import\s*\{[^}]*\bdetectHeldCommandReason\b[^}]*\}\s*from\s*"\.\/owner-approval\.mjs"/);
  assert.match(src, /const\s+hard_line\s*=\s*detectHardLine\(rawPrompt\);/);
  assert.match(src, /const\s+heldCommandReason\s*=\s*detectHeldCommandReason\(rawPrompt\)\s*\|\|\s*null;/);
  const calls = src.match(/withOwnerApprovalLine\([\s\S]*?\}\)/g) || [];
  assert.equal(calls.length, 2, "expected noRecord and comment-lookup calls");
  for (const call of calls) {
    assert.match(call, /\bheldCommandReason\b/, `call passes heldCommandReason: ${call}`);
    assert.match(call, /\bhard_line\b/, `call passes hard_line: ${call}`);
  }
});

// Josh, 22 Dec 2026 (job 29): disk, boot and restore-point tasks are the unrecoverable-delete hard line.
test("disk tasks need a typed record signed as a hard line; the other six held kinds are unchanged", () => {
  const opts = { issue: ISSUE, target: "cloud", publicKeys: keys, now: NOW, question: QUESTION };
  for (const text of [HELD_CASES[3][1], "please run: cmd /c format d: /q /y", "CLEAR-DISK -Number 1", "cmd /c disk^part /s x.txt", "Reset-PhysicalDisk x"]) {
    assert.equal(detectHardLine(text), "unrecoverable-delete", text);
    assert.equal(detectHeldCommandReason(text), HELD_CASES[3][2], text);
    assert.equal(withOwnerApprovalLine(text, [comment(signRec())], opts).reason, "hard-line-needs-hard-line-record", text);
    assert.equal(withOwnerApprovalLine(text, [comment(mkCard({ risk: "hard_line" }))], opts).reason, "hard-line-needs-typed-words", text);
    assert.ok(withOwnerApprovalLine(text, [comment(signRec({ risk: "hard_line", words: "yes, erase disk 1" }))], opts).line, text);
  }
  for (const [label, text] of HELD_CASES.filter((_, i) => i !== 3)) {
    assert.equal(detectHardLine(text), null, label);
    assert.ok(withOwnerApprovalLine(text, [comment(signRec())], opts).line, label);
  }
  for (const text of [...ORDINARY_CASES, "Get-Disk", "Get-Date -Format D", "dotnet format D:\\repo"]) assert.equal(detectHardLine(text), null, text);
});

test("the further disk spellings match the admin helper line for line when it is present", () => {
  const core = process.env.ADMIN_CORE_PATH || "C:\\Users\\joshs\\ai-rules\\scripts\\admin-broker\\admin-core.mjs";
  if (!existsSync(core)) return;
  const pick = file => readFileSync(file, "utf8").split(/\r?\n/).filter(l => /^const (?:DISK_MORE_RE|unquoted) = /.test(l));
  const theirs = pick(core);
  if (!theirs.length) return; // an older helper without these lines
  assert.deepEqual(pick(path.join(dir, "..", "owner-approval.mjs")), theirs);
});
