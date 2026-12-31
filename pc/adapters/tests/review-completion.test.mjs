import assert from "node:assert/strict";
import test from "node:test";
import { assignmentCompletionEvidence, assignmentEvidencePlan, reviewVerdict } from "../../../vm/services/paperclip-completion-evidence.mjs";
import { statedOutcome } from "../run-hermes-cloud.mjs";

const SHA = "50e69b102f41126470fbc9c9d4c5a419fcfc6f85";
const PROOF = "[PROOF] command=\"node --test fixture.mjs\" exit_code=0 scope=assignment";
// Shortened from a real assignment and reply that were left blocked on 31 Dec 2026.
const ISSUE = {
  id: "i1", checkoutRunId: "r1", startedAt: "2026-12-31T11:00:00Z",
  title: "Independent review of agent-estate PR 633 at 50e69b1 (operator tools emergency-stop check)",
  description: `Review only. Do not merge, install, deploy or change anything.\n\nPR: https://github.com/BigSimmo/agent-estate/pull/633\nHead: ${SHA}\nVERDICT-ONLY: https://github.com/BigSimmo/agent-estate/pull/633 ${SHA}\n\nPlease check:\n1. Whether any state is lost.\n2. Whether expiry rules are unchanged.\n3. Run the test file on both.\n4. Whether CI runs this test file at all.`,
};
const reply = (verdict, body, extra = "") => `Status: done\nREVIEW: ${verdict} ${SHA}\nREVIEWER: hermes-cloud\nCOVERAGE: complete\n${extra}\n${body}`;
const FAULTS = "The PR fixes dangling links, but still reports no stop when a parent is a dangling link. A minimal export initially failed one test on each revision. Josh’s exact typed approval is still required before merge.";
const ONE_CHECK = { ...ISSUE, description: ISSUE.description.replace(/\n\nPlease check:[\s\S]*$/, "") };
const closes = (text, issue = ONE_CHECK) => Boolean(assignmentCompletionEvidence(`${text}\n${PROOF}`, issue));

test("a finished review closes whatever its verdict", () => {
  assert.equal(closes(reply("CHANGES", FAULTS)), true);
  assert.equal(closes(reply("APPROVE", "All 9 tests passed.")), true);
  assert.equal(statedOutcome(reply("CHANGES", FAULTS), ISSUE), "done");
});

test("the adapter's own header lines do not hide the verdict", () => {
  assert.equal(closes(`[hermes-cloud] Cloud run run_1 completed:\n${reply("CHANGES", FAULTS)}`), true);
  assert.equal(closes(`[hermes-cloud] Cloud run run_1 returned a diagnostic receipt (not task completion):\n${reply("CHANGES", FAULTS)}`), false);
});

test("a real review task with a longer answer format still counts", () => {
  const issue = { title: "Independent review of agent-estate PR 653 at its new head (coverage line)", description: `Review only. AUTHOR-AGENT: claude.\n\nPR: https://github.com/BigSimmo/agent-estate/pull/653\nVERDICT-ONLY: https://github.com/BigSimmo/agent-estate/pull/653 ${SHA}\n\nDoes the whole PR weaken any approval, patient-detail, secret or emergency-stop check?\n\nRead only: don't edit, push, merge, install, delegate or post on GitHub. Answer once, here, with these lines at the left margin:\nStatus: done\nREVIEW: APPROVE ${SHA} (or REVIEW: CHANGES with the same head, then the must-fix points)\nREVIEWER: claude-cli\nCOVERAGE: complete (this line only if you read everything asked for)` };
  assert.equal(reviewVerdict(reply("CHANGES", FAULTS), issue), "CHANGES");
  assert.equal(statedOutcome(reply("CHANGES", FAULTS), issue), "done");
});

test("a proof line is still needed", () => {
  assert.equal(assignmentCompletionEvidence(reply("CHANGES", FAULTS), ONE_CHECK), undefined);
  assert.equal(Boolean(assignmentCompletionEvidence(`${reply("CHANGES", FAULTS)}\n[PROOF] command="node --test x" exit_code=1 scope=assignment`, ONE_CHECK)), false);
});

test("an approval that reads as unfinished stays open", () => {
  for (const body of [FAULTS, "I have not run the tests yet.", "Two tests failed."]) assert.equal(closes(reply("APPROVE", body)), false, body);
});

test("missing, doubled or contradicting lines stay open", () => {
  const good = reply("CHANGES", FAULTS);
  for (const [name, text] of Object.entries({
    noStatus: good.replace("Status: done\n", ""),
    inReview: good.replace("Status: done", "Status: in_review"),
    twoStatuses: `${good}\nStatus: blocked`,
    twoVerdicts: `${good}\nREVIEW: APPROVE ${SHA}`,
    noReviewer: good.replace("REVIEWER: hermes-cloud\n", ""),
    shortSha: good.replace(SHA, "50e69b1"),
    noCoverage: good.replace("COVERAGE: complete\n", ""),
    partCoverage: good.replace("COVERAGE: complete", "COVERAGE: partial"),
    hedgedCoverage: good.replace("COVERAGE: complete", "COVERAGE: complete except the Windows tests"),
    twoCoverages: `${good}\nCOVERAGE: partial`,
    otherCommit: good.replace(SHA, "a".repeat(40)),
    finalStatus: `${good}\nFinal status: blocked`,
    outcome: `${good}\nOutcome: blocked`,
    template: `I am still reading the diff. When finished I will post:\n\`\`\`\n${good}\n\`\`\``,
    blockedLine: `${good}\nBlocked: no access`,
    dashCoverage: `${good}\nCOVERAGE - partial`,
    windowsCoverage: `${good}\nCOVERAGE (Windows): partial`,
    blockedOn: `${good}\nBlocked on: Windows access`,
    result: `${good}\nResult: incomplete`,
    linesAtTheEnd: `${FAULTS}\n${good}`,
  })) assert.equal(closes(text), false, name);
});

test("only a review-only assignment about one change gets this", () => {
  const good = reply("CHANGES", FAULTS);
  for (const [name, change] of Object.entries({
    alsoFix: { title: "Review and fix agent-estate PR 633" },
    notReview: { title: "Check agent-estate PR 633" },
    noReviewOnly: { description: ONE_CHECK.description.replace("Review only.", "Review it, then merge.") },
    clinical: { title: "Review of clinical dose table PR 633" },
    clinicalInBrackets: { title: "Independent review of agent-estate PR 633 (clinical content)" },
    clinicalInText: { description: `${ONE_CHECK.description}\nIt changes the lithium 400 mg table.` },
    undeclared: { description: ONE_CHECK.description.replace(/VERDICT-ONLY.*/, "") },
    declaredTwice: { description: `${ONE_CHECK.description}\nVERDICT-ONLY: https://github.com/BigSimmo/agent-estate/pull/634 ${SHA}` },
    declaredTwiceInAList: { description: `${ONE_CHECK.description}\n2. VERDICT-ONLY: https://github.com/BigSimmo/agent-estate/pull/634 ${SHA}` },
    declaredForAnotherCommit: { description: ONE_CHECK.description.replace(/(VERDICT-ONLY.* ).*/, `$1${"b".repeat(40)}`) },
    declaredLoosely: { description: ONE_CHECK.description.replace(/(VERDICT-ONLY.*)/, "$1 and then merge it") },
    declaredInProse: { description: ONE_CHECK.description.replace("VERDICT-ONLY", "Treat as VERDICT-ONLY") },
  })) {
    assert.equal(reviewVerdict(good, { ...ONE_CHECK, ...change }), undefined, name);
    assert.equal(closes(good, { ...ONE_CHECK, ...change }), false, name);
    assert.equal(statedOutcome(good, { ...ONE_CHECK, ...change }), "unclear", name);
  }
});

test("without the coverage line, a review is judged by the ordinary rules", () => {
  for (const body of [FAULTS, "I didn't get to the tests.", "I couldn't get the tests to run.", "I had to stop early.", "Tests still to run.",
    "I will run the tests later.", "Checks not completed.", "The second half of the diff is unreviewed.", "The tests failed to run.",
    "I ran out of time; only the first file was reviewed.", "I couldn't run the second test."]) {
    const text = reply("CHANGES", body).replace("COVERAGE: complete\n", "");
    assert.equal(reviewVerdict(text, ONE_CHECK), undefined, body);
    assert.equal(closes(text), closes(text, { ...ONE_CHECK, title: "Check agent-estate PR 633" }), body);
    assert.equal(statedOutcome(text, ONE_CHECK), statedOutcome(text), body);
  }
});

test("a fault in the change is not mistaken for work the reviewer left undone", () => {
  for (const body of [
    "The adapter does not check the checksum before it installs the file.", "It installs the file without verifying its checksum.",
    "The checksum is never verified.", "The adapter timed out after an hour and lost the reply.", "The helper stops after the first file.",
    "Only one retry is allowed, so a second failure is lost.", "The hash check is skipped when the file is missing.", "The new path is untested; please add a test.",
    "Only the first file is checked by the adapter.", "Timed out requests are not retried.", "It reports success even though the tests timed out.",
    "We need to check the reply before closing.",
    "Requests remain pending when the check fails.", "I confirmed the adapter never checks the hash.", "The tests do not cover an expired key.",
    "Incomplete reviews can close. A synthetic reply that said a required test had not run was classified as done and its receipt was accepted.",
    "Keep review findings distinct from unfinished reviewer work.",
    "It counts a wrapper timeout as a missed check, and pending is reported when the history read fails. No live adapter, merge, install or deployment was run.",
  ]) assert.equal(closes(reply("CHANGES", `${body} 9 passed, 0 skipped.`)), true, body);
});

test("a task with several listed checks still needs a proof line for each", () => {
  const good = reply("CHANGES", FAULTS);
  const { criteria, digest } = assignmentEvidencePlan(ISSUE);
  assert.equal(criteria.length, 4);
  assert.equal(closes(good, ISSUE), false);
  const each = criteria.map((_, i) => `[PROOF] command="node --test check-${i + 1}.mjs" exit_code=0 assignment_sha256=${digest} criterion=${i + 1} scope=assignment`).join("\n");
  assert.equal(Boolean(assignmentCompletionEvidence(`${good}\n${each}`, ISSUE)), true);
});
