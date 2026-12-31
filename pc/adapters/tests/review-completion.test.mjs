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
  description: `Review only. Do not merge, install, deploy or change anything.\n\nPR: https://github.com/BigSimmo/agent-estate/pull/633\nHead: ${SHA}\n\nPlease check:\n1. Whether any state is lost.\n2. Whether expiry rules are unchanged.\n3. Run the test file on both.\n4. Whether CI runs this test file at all.`,
};
const reply = (verdict, body, extra = "") => `Status: done\nREVIEW: ${verdict} ${SHA}\nREVIEWER: hermes-cloud\n${extra}\n${body}`;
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

test("a proof line is still needed", () => {
  assert.equal(assignmentCompletionEvidence(reply("CHANGES", FAULTS), ONE_CHECK), undefined);
  assert.equal(Boolean(assignmentCompletionEvidence(`${reply("CHANGES", FAULTS)}\n[PROOF] command="node --test x" exit_code=1 scope=assignment`, ONE_CHECK)), false);
});

test("an approval that reads as unfinished stays open", () => {
  for (const body of [FAULTS, "I have not run the tests yet.", "Two tests failed."]) assert.equal(closes(reply("APPROVE", body)), false, body);
});

test("a review cut short stays open", () => {
  for (const body of ["I could not finish the review.", "This is a partial review.", "The review is incomplete.", "I did not review the last file.", "Interim verdict: more to come."]) {
    assert.equal(closes(reply("CHANGES", body)), false, body);
  }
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
    otherCommit: good.replace(SHA, "a".repeat(40)),
  })) assert.equal(closes(text), false, name);
});

test("only a review-only assignment about one change gets this", () => {
  const good = reply("CHANGES", FAULTS);
  for (const [name, change] of Object.entries({
    alsoFix: { title: "Review and fix agent-estate PR 633" },
    notReview: { title: "Check agent-estate PR 633" },
    noReviewOnly: { description: ONE_CHECK.description.replace("Review only.", "Review it, then merge.") },
    twoPrs: { description: `${ONE_CHECK.description}\nAlso PR 634.` },
    clinical: { title: "Review of clinical dose table PR 633" },
  })) {
    assert.equal(reviewVerdict(good, { ...ONE_CHECK, ...change }), undefined, name);
    assert.equal(closes(good, { ...ONE_CHECK, ...change }), false, name);
  }
});

test("a review with checks still to do stays open", () => {
  for (const body of ["A required test has not run.", "I couldn't run the second test.", "The Windows tests were never run.", "One test was skipped.",
    "Could not run the sweeper tests.", "I still need to check the installer.", "Tests are pending.", "Test run timed out.",
    "I ran out of time; only the first file was reviewed.", "Only two of the five files were checked.", "I reviewed only the first file.",
    "The review was interrupted.", "Token budget exhausted.", "I hit the turn limit.", "The remaining files were not reviewed."]) {
    assert.equal(closes(reply("CHANGES", `${FAULTS} ${body}`)), false, body);
    assert.equal(reviewVerdict(reply("CHANGES", body), ONE_CHECK), undefined, body);
  }
  assert.equal(closes(reply("CHANGES", `${FAULTS} 9 passed, 0 skipped.`)), true);
});

test("a fault in the change is not mistaken for work the reviewer left undone", () => {
  for (const body of [
    "The adapter does not check the checksum before it installs the file.", "It installs the file without verifying its checksum.",
    "The checksum is never verified.", "The adapter timed out after an hour and lost the reply.", "The helper stops after the first file.",
    "Only one retry is allowed, so a second failure is lost.", "The hash check is skipped when the file is missing.", "The new path is untested; please add a test.",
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
