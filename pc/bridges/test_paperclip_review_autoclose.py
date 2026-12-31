"""Unit tests for paperclip-review-autoclose review and proof guards."""
from __future__ import annotations

import json
import contextlib
import importlib.util
import io
import unittest
from pathlib import Path
from unittest import mock

MOD_PATH = Path(__file__).resolve().parent / "paperclip-review-autoclose.py"
SPEC = importlib.util.spec_from_file_location("paperclip_review_autoclose", MOD_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

PROOF = "[PROOF] command=pytest exit_code=0"
ROUTINE = {"title": "Routine check", "description": "Simple check", "kvLabels": {}, "createdByAgentId": "agent-1"}


def decide(issue, comments, project="Agent Ops", **kw):
    return MOD.decide({"createdByAgentId": "agent-1", **issue}, comments, project_name=project, **kw)


class ReviewAutocloseGuardTests(unittest.TestCase):
    def test_closes_routine_task_with_valid_proof(self) -> None:
        issue = {"title": "Update README wording", "description": "Minor typo fix", "kvLabels": {}}
        comments = [{"body": "[PROOF] command=npm-test exit_code=0 verified_at=2026-12-18T00:00:00Z"}]
        d = decide(issue, comments)
        self.assertEqual(d["action"], "close")
        self.assertEqual(d["reasons"], [])

    def test_blocks_on_unresolved_review_changes(self) -> None:
        issue = {"title": "Update README wording", "description": "Minor typo fix", "kvLabels": {}}
        comments = [
            {"body": "[PROOF] command=npm-test exit_code=0"},
            {"body": "REVIEW: CHANGES — missing edge case test"},
        ]
        d = decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("unresolved review changes requested", d["reasons"])

    def test_allows_after_subsequent_review_approve(self) -> None:
        issue = {"title": "Update README wording", "description": "Minor typo fix", "kvLabels": {}}
        comments = [
            {"body": "REVIEW: CHANGES — fix typo"},
            {"body": "[PROOF] command=pytest exit_code=0"},
            {"body": "REVIEW: APPROVE abc1234"},
        ]
        d = decide(issue, comments)
        self.assertEqual(d["action"], "close")

    def test_blocks_owner_only_label(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {"owner_only": "true"}}
        comments = [{"body": "[PROOF] command=pytest exit_code=0"}]
        d = decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("owner_only task", d["reasons"])

    def test_scans_all_comments_for_vital_patterns(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        comments = [
            {"body": "Note: this will DROP TABLE audit_log"},
            {"body": "follow-up 1"},
            {"body": "follow-up 2"},
            {"body": "follow-up 3"},
            {"body": "follow-up 4"},
            {"body": "follow-up 5"},
            {"body": "[PROOF] command=pytest exit_code=0"},
        ]
        d = decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("irreversible delete", d["reasons"])

    def test_merge_deploy_guard_and_token_work_is_not_vital(self) -> None:
        issue = {"title": "Merge guard PR and deploy to production", "description": "Rotate the hook token, run migration", "kvLabels": {}}
        self.assertEqual([
            n for n, p in MOD.VITAL_PATTERNS if p.search(issue["title"] + " " + issue["description"])], [])

    def test_rejects_placeholder_or_self_proof(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        comments = [
            {"body": "[auto-review] Closed\n[PROOF] command=paperclip-review-autoclose exit_code=0"},
            {"body": "[PROOF] command=none exit_code=0"},
        ]
        d = decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("the newest [PROOF] does not pass", d["reasons"])

    def test_no_proof_at_all_escalates(self) -> None:
        self.assertEqual(decide(ROUTINE, [{"body": "all good"}])["reasons"], ["no valid [PROOF] line"])

    def test_rejects_failed_or_unverified_proof(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        for body in (
            "[PROOF] command=pytest exit_code=1 verified_at=2026-12-18T00:00:00Z",
            "[PROOF] command=pytest verified_at=unknown",
            "[PROOF] command=pytest exit_code=10",
            "[PROOF] command=pytest exit_code=unknown verified_at=2026-12-18",
            "[PROOF] command=pytest verified_at=2026-99-99",
            "[PROOF] command=pytest exit_code=0 verified_at=unknown",
            "[PROOF] command=pytest exit_code=0 exit_code=1",
            "[PROOF] command=pytest verified_at=2026-12-18T00:00:00Z/unknown",
            "[PROOF] command=pytest exit_code=0 exit_code=0",
            "[PROOF] command=pytest verified_at=2026-12-18T00:00:00Z verified_at=2026-12-18T00:00:00Z",
            "`[PROOF] command=pytest exit_code=1`",
            "`[PROOF] command=pytest exit_code=00`",
            "`[PROOF] command=pytest exit_code=unknown`",
            "`[PROOF] command=pytest exit_code=`",
            "`[PROOF] command=pytest exit_code=0 exit_code=1`",
            "`[PROOF] command=pytest exit_code=0 exit_code=0`",
            "[PROOF] command=pytest exit_code=`0`",
        ):
            d = decide(issue, [{"body": body}])
            self.assertEqual(d["action"], "escalate", body)
            self.assertIn("the newest [PROOF] does not pass", d["reasons"])

    def test_accepts_dated_proof_without_exit_code(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        d = decide(issue, [{"body": "[PROOF] command=health-check verified_at=2026-12-19"}])
        self.assertEqual(d["action"], "close")

    def test_accepts_dated_proof_in_backticks_or_with_trailing_punctuation(self) -> None:
        for body in (
            "`[PROOF] command=health-check verified_at=2026-12-19T01:02:03.456Z`",
            "`[PROOF] command=health-check exit_code=0 verified_at=2026-12-19T01:02:03Z`.",
            "[PROOF] command=health-check verified_at=2026-12-19T01:02:03+08:00.",
            "`[PROOF] command=pytest exit_code=0`",
            "`[PROOF] command=pytest exit_code=0`.",
        ):
            self.assertEqual(decide(ROUTINE, [{"body": body}])["action"], "close", body)

    def test_full_comment_page_escalates(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        comments = [{"body": "[PROOF] command=pytest exit_code=0"}]
        d = decide(issue, comments, truncated=True)
        self.assertEqual(d["action"], "escalate")


class JoshOnlyTests(unittest.TestCase):
    """josh, 23 Dec 2026: clinical and Josh's own jobs cannot auto-close, even with a good proof."""

    def assertHeld(self, issue, project="Agent Ops", comments=None):
        d = decide({**ROUTINE, **issue}, comments or [{"body": PROOF}], project=project)
        self.assertEqual(d["action"], "escalate", (issue, project))

    def test_control_closes(self) -> None:
        self.assertEqual(decide(ROUTINE, [{"body": PROOF}])["action"], "close")

    def test_clinical_and_private_projects(self) -> None:
        for name in ("PsychSift", "Caring Contacts", "caring-contacts", "Communication", "Ward Flow", "Library", "Medications", "My private tasks"):
            self.assertHeld({}, project=name)

    def test_unknown_project(self) -> None:
        self.assertHeld({}, project=None)

    def test_labels_and_lane(self) -> None:
        for issue in ({"labels": [{"name": "Clinical"}]}, {"labels": ["lane:clinical"]}, {"kvLabels": {"lane": "clinical"}},
                      {"metadata": {"lane": "clinical"}}, {"labels": [{"name": "needs josh"}]}, {"labels": ["on-hold"]},
                      {"kvLabels": {"needs": "josh"}}, {"kvLabels": {"owner_only": True}}, {"needsJosh": True}):
            self.assertHeld(issue)

    def test_created_by_josh(self) -> None:
        self.assertHeld({"createdByAgentId": None, "createdByUserId": MOD.JOSH_USER_ID})

    def test_clinical_words_the_old_check_missed(self) -> None:
        for title in ("Check the doses table", "Fix dosage text", "Update medications page", "Lithium levels chart", "Olanzapine row",
                      "Diazepam taper", "Correct 25 mg entry", "Flowchart 12 text", "Crisis line wording", "Patient letter template"):
            self.assertHeld({"title": title})


class ProofAndObjectionTests(unittest.TestCase):
    def reason(self, *comments, **kw):
        d = decide(ROUTINE, [c if isinstance(c, dict) else {"body": c} for c in comments], **kw)
        self.assertEqual(d["action"], "escalate", comments)
        return d["reasons"]

    def test_later_failed_proof_wins(self) -> None:
        self.assertEqual(self.reason(PROOF, "[PROOF] command=pytest exit_code=1"), ["the newest [PROOF] does not pass"])

    def test_one_failing_line_in_the_newest_proof(self) -> None:
        self.assertEqual(self.reason(PROOF + "\n[PROOF] command=build exit_code=2"), ["the newest [PROOF] does not pass"])

    def test_later_good_proof_replaces_a_failed_one(self) -> None:
        self.assertEqual(decide(ROUTINE, [{"body": "[PROOF] command=pytest exit_code=1"}, {"body": PROOF}])["action"], "close")

    def test_quoted_proof_does_not_count(self) -> None:
        self.assertEqual(self.reason("> " + PROOF), ["no valid [PROOF] line"])

    def test_objections_after_proof(self) -> None:
        for body in ("Please do not close this", "don't close yet", "keep this open", "Not ready",
                     "still in progress", "merged, not live", "Needs Josh", "awaiting deployment", "This is still failing"):
            self.assertEqual(self.reason(PROOF, body), ["a later comment says it is not finished or should stay open"], body)

    def test_unfinished_wording_beside_the_proof(self) -> None:
        for body in ("Merged but not installed.\n" + PROOF, "Rest still in progress\n" + PROOF):
            self.assertEqual(self.reason(body), ["the comment with the proof says the work is not finished"])

    def test_any_later_comment_by_a_person(self) -> None:
        self.assertEqual(self.reason(PROOF, {"body": "Hmm, what about the other page?", "authorUserId": "u1"}), ["a person commented after the proof"])

    def test_later_approval_or_new_proof_still_closes(self) -> None:
        for c in ({"body": "REVIEW: APPROVE abc", "authorUserId": "u1"}, {"body": "## Review: APPROVED\n" + PROOF, "authorAgentId": "a2"},
                  {"body": PROOF, "authorAgentId": "a2"}):
            self.assertEqual(decide(ROUTINE, [{"body": PROOF}, c])["action"], "close", c)

    def test_quoted_approval_does_not_clear_changes(self) -> None:
        self.assertIn("unresolved review changes requested", self.reason("REVIEW: CHANGES fix it", PROOF, "> REVIEW: APPROVE abc"))

    def test_reopened_task_is_not_closed_again(self) -> None:
        self.assertEqual(self.reason(PROOF, "[auto-review] Closed for Josh\n[PROOF] command=paperclip-review-autoclose exit_code=0"),
                         ["reopened since this job last closed it"])

    def test_own_note_does_not_hold_a_task_for_ever(self) -> None:
        note = {"body": "[needs-josh] Left for Josh by the PC review job: spending or billing; no valid [PROOF] line.", "authorUserId": "u1"}
        self.assertEqual(decide(ROUTINE, [note, {"body": PROOF}])["action"], "close")
        self.assertEqual(decide(ROUTINE, [{"body": PROOF}, note])["action"], "close")


class ReviewFixTests(unittest.TestCase):
    """Lane 14 review, section A."""

    def held(self, *comments, issue=None, project="Agent Ops"):
        d = decide({**ROUTINE, **(issue or {})}, [c if isinstance(c, dict) else {"body": c} for c in comments or (PROOF,)], project=project)
        self.assertEqual(d["action"], "escalate", (comments, issue, project))

    def closes(self, *comments, issue=None, project="Agent Ops"):
        d = decide({**ROUTINE, **(issue or {})}, [{"body": c} for c in comments or (PROOF,)], project=project)
        self.assertEqual(d["reasons"], [], (comments, issue, project))

    OBJECTIONS = (
        "Tests fail on main", "This isn't done", "isn't done", "It hasn't been deployed", "hasn't been deployed", "Reverted",
        "Leave this for Josh",
        "Tests are failing on main", "The build failed", "This isn’t **done**", "Has not yet been deployed", "I reverted it",
        "Rolled back after the error", "Leave it for Josh to check", "Please leave this one for the owner", "Doesn't work on the phone",
        "We haven't run the tests", "Still broken", "Josh to decide", "Waiting on Josh", "The page crashes now",
    )

    def test_later_objection(self) -> None:
        for body in self.OBJECTIONS:
            self.held(PROOF, body)
            self.held(PROOF, {"body": body, "authorAgentId": "a2"})
            self.held(PROOF, "REVIEW: APPROVE abc\n" + body)

    def test_objection_beside_the_proof(self) -> None:
        for body in self.OBJECTIONS:
            self.held(body + "\n" + PROOF)

    def test_more_objections_either_place(self) -> None:
        for body in ("CI is red on main", "The fix did not take", "Nope, same bug", "Hold off closing until Friday", "This needs more work",
                     "Only half of it is in", "The deploy never happened", "Missing the migration step", "It works locally only",
                     "Follow-up required before this is finished", "Am stuck on the login", "This is untested",
                     "Closing this would be premature",
                     "Same problem persists", "Undo this please", "Rollback needed", "Please redo the second part", "Tomorrow I will finish it", "Please let Josh look before it closes", "Please don't mark this complete"):
            self.held(PROOF, body)
            self.held(body + "\n" + PROOF)

    def test_any_other_later_comment_holds(self) -> None:
        for body in ("Thanks, noted.", "Done.", "Hmm", "[needs-josh] please look", "[auto-review] no", "> REVIEW: APPROVE abc", ""):
            self.held(PROOF, {"body": body, "authorAgentId": "a2"})

    def test_hold_request_survives_a_newer_proof(self) -> None:
        for body in ("Leave this for Josh", "Do not close this", "Keep it open", "[needs-josh] which colour?", "Waiting for the owner"):
            self.held(PROOF, body, PROOF)
        self.held(issue={"description": "Draft it, then wait for Josh."})

    def test_private_project(self) -> None:
        for name in ("My private tasks", "My Private Tasks", "my-private-tasks", "My private tasks (Josh)", "Private"):
            self.held(project=name)

    def test_wider_project_and_label_matching(self) -> None:
        for name in ("PsychSift V2", "Clinical", "Clinical content", "Ward Flow 2", "Communications", "BedChart", "Josh clinical work"):
            self.held(project=name)
        for label in ("Clinical", "needs:josh", "lane: clinical", "clinical content", "Needs: Josh", "owner only", "Josh decision", "held"):
            self.held(issue={"labels": [{"name": label}]})
        for kv in ({"lane": "clinical content"}, {"needs": "Josh review"}):
            self.held(issue={"kvLabels": kv})

    def test_drug_and_risk_words(self) -> None:
        for title in ("Quetiapine row", "ECT consent page", "Overdose wording", "Overdosing note", "Seclusion form", "Zopiclone entry",
                      "Buprenorphine table", "Mental Health Act summary", "Clinical content tidy", "Clinical flowchart", "Flowchart 3"):
            self.held(issue={"title": title})

    def test_ordinary_finished_reviews_close(self) -> None:
        for title in ("Fix patient filter regex", "Patient-filter tests", "Make flowchart of agents", "Draw a flowchart of the pipeline",
                      "Non-clinical tidy up", "Collect the effect sizes"):
            self.closes(issue={"title": title})
        for body in ("Done. I'll close this now", "No work is still open", "Fixed the 'in progress' badge", "Nothing is outstanding",
                     "12 passed, 0 failed", "No blockers", "Fixed the failing test", "Kept the guard fail-closed",
                     "I will tidy the branch", "Merged and live", "Nothing left to do. Closing is fine.",
                     "Merged PR 12; verified on the VM with no errors.", "Work is complete; no further action needed.",
                     "Review threads: none unresolved.", "Typo corrected and page reloaded fine."):
            self.closes(body + "\n" + PROOF)
        self.closes(issue={"labels": ["non-clinical", "docs"]}, project="Agent Ops")

    def test_everyday_uses_of_clinical_words(self) -> None:
        cases = json.loads((Path(__file__).resolve().parents[2] / "vm/services/fixtures/everyday-clinical-words.json").read_text("utf-8"))
        for title in cases["everyday"]:
            self.closes(issue={"title": title})
            self.held(issue={"title": title, "labels": [{"name": "clinical"}]})
            self.held(issue={"title": title, "description": "Start clozapine tonight."})
        for title in cases["clinical"]:
            self.held(issue={"title": title})
        self.held(issue={"title": "Tidy the page", "description": "A dose of retries"})


class FakeSync:
    def __init__(self, issues, comments, change_after=None):
        self.issues, self.comments, self.change_after, self.writes = issues, comments, change_after or {}, []

    def resolve_paperclip_config(self, *_):
        return "url", "key", "c1"

    def fetch_paperclip_issues(self, *_):
        return [dict(i) for i in self.issues.values()]

    def extract_items(self, body):
        return body

    def paperclip_request(self, _url, _key, method, path, body=None):
        if method != "GET":
            self.writes.append((method, path, body))
            return {}
        if path.endswith("/projects"):
            return [{"id": "p1", "name": "Agent Ops"}, {"id": "p2", "name": "PsychSift"}]
        iid = path.split("/")[2]
        if "/comments" in path:
            rows = list(reversed(self.comments[iid]))
            return rows[:1] if path.endswith("limit=1") else rows
        if self.issues[iid].get("broken"):
            raise RuntimeError("boom")
        got = dict(self.issues[iid])
        self.issues[iid].update(self.change_after.get(iid, {}))
        return got


class RunTests(unittest.TestCase):
    def go(self, change_after=None, apply=True, **over):
        base = {**ROUTINE, "status": "in_review", "assigneeUserId": MOD.JOSH_USER_ID, "projectId": "p1", "statusVersion": 1}
        issues = {k: {"id": k, "identifier": k, **base, **v} for k, v in over.items()}
        fake = FakeSync(issues, {k: [{"id": "c1", "body": PROOF}] for k in issues}, change_after)
        with mock.patch.object(MOD, "load_sync", return_value=fake), contextlib.redirect_stdout(io.StringIO()) as out, \
                contextlib.redirect_stderr(io.StringIO()):
            code = MOD.main(["--apply"] if apply else [])
        return code, fake.writes, out.getvalue()

    def test_unfinished_steps_beside_the_proof_hold(self) -> None:
        for text in ("PR merged, deploy to follow", "Merged. Josh will install it", "Needs a deploy", "Opened PR 14"):
            self.assertTrue(MOD.OBJECTION_RE.search(MOD.GOOD_NEWS_RE.sub(" ", text)), text)

    def test_closes_routine_and_leaves_clinical(self) -> None:
        code, writes, _ = self.go(A={}, B={"projectId": "p2"}, C={"projectId": "gone"})
        self.assertEqual(code, 0)
        self.assertEqual([(m, p) for m, p, b in writes if (b or {}).get("status") == "done"], [("PATCH", "/issues/A")])

    def test_one_broken_task_is_reported_and_the_rest_continue(self) -> None:
        code, writes, _ = self.go(X={"broken": True}, A={})
        self.assertEqual(code, 1)
        self.assertIn("/issues/A", [p for _, p, _ in writes])

    def test_a_change_during_the_check_stops_the_close(self) -> None:
        for change in ({"statusVersion": 2}, {"status": "in_progress"}, {"assigneeUserId": None}):
            self.assertEqual(self.go(change_after={"A": change}, A={})[1], [])

    def test_dry_run_writes_nothing(self) -> None:
        self.assertEqual(self.go(apply=False, A={}, B={"projectId": "p2"})[1], [])


if __name__ == "__main__":
    unittest.main()
