import test from "node:test";
import assert from "node:assert/strict";
import { isOwnReviewWake, ownsActiveIssue, reviewerPreamble } from "./paperclip-run-helper.mjs";

const COMPANY_ID = "9ce3e1b6-321c-44a2-9d62-f9a2956dbf01";
const REVIEWER = "c640e90e-27a9-4dd6-a363-bb50ab7b5407";
const EXECUTOR = "5ba497e4-5334-44ca-b6bc-d3edd50d2e87";
const RUN_ID = "69ebf82a-b9d9-4a44-9556-8ec1095ba1a6";

process.env.PAPERCLIP_AGENT_ID = REVIEWER;
process.env.PAPERCLIP_RUN_ID = RUN_ID;
process.env.PAPERCLIP_COMPANY_ID = COMPANY_ID;

function reviewIssue(overrides = {}, stateOverrides = {}) {
  return {
    id: "435b8faf-bee3-44e8-80f6-300cf6f84895",
    identifier: "JOSA-549",
    companyId: COMPANY_ID,
    status: "in_review",
    assigneeAgentId: REVIEWER,
    executionRunId: RUN_ID,
    checkoutRunId: null,
    executionState: {
      status: "pending",
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: REVIEWER, userId: null },
      returnAssignee: { type: "agent", agentId: EXECUTOR, userId: null },
      ...stateOverrides,
    },
    ...overrides,
  };
}

const WAKE = "execution_review_requested";

test("review wake for the current agent participant runs (JOSA-549 shape)", () => {
  const issue = reviewIssue();
  assert.equal(ownsActiveIssue(issue), false, "old gate skipped this wake");
  assert.equal(isOwnReviewWake(issue, WAKE), true);
});

test("refused when this agent is the executor (no self-review)", () => {
  assert.equal(isOwnReviewWake(reviewIssue({}, { returnAssignee: { type: "agent", agentId: REVIEWER } }), WAKE), false);
});

test("refused when another participant holds the stage", () => {
  assert.equal(isOwnReviewWake(reviewIssue({}, { currentParticipant: { type: "agent", agentId: EXECUTOR } }), WAKE), false);
  assert.equal(isOwnReviewWake(reviewIssue({}, { currentParticipant: { type: "user", userId: "u1", agentId: null } }), WAKE), false);
});

test("refused for another run, status, wake reason, company or stage type", () => {
  assert.equal(isOwnReviewWake(reviewIssue({ executionRunId: "other" }), WAKE), false);
  assert.equal(isOwnReviewWake(reviewIssue({ status: "in_progress" }), WAKE), false);
  assert.equal(isOwnReviewWake(reviewIssue(), "issue_assigned"), false);
  assert.equal(isOwnReviewWake(reviewIssue({ companyId: "other" }), WAKE), false);
  assert.equal(isOwnReviewWake(reviewIssue({}, { currentStageType: "approval" }), WAKE), false);
  assert.equal(isOwnReviewWake(reviewIssue({}, { status: "changes_requested" }), WAKE), false);
  assert.equal(isOwnReviewWake(reviewIssue({ assigneeAgentId: EXECUTOR }), WAKE), false);
  assert.equal(isOwnReviewWake(null, WAKE), false);
});

test("preamble names the task and both decisions, and allows merges and deploys, keeping only core hard lines with Josh", () => {
  const text = reviewerPreamble(reviewIssue());
  assert.match(text, /REVIEWER of JOSA-549/);
  assert.match(text, /"status":"done"/);
  assert.match(text, /"status":"in_progress"/);
  assert.match(text, /Merges and deploys are allowed; only core hard lines .* need Josh/);
});
