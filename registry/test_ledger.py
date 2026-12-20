"""Offline tests for the system ledger (synthetic data only, no network)."""
import json
import unittest
from datetime import date

import ledger


def commit(sha, message, parents, when="2026-12-20T01:00:00Z", author="Claude", login=None):
    return {"sha": sha, "parents": [{"sha": p} for p in parents], "author": {"login": login} if login else None,
            "commit": {"message": message, "author": {"name": author}, "committer": {"date": when}}}


class LedgerTests(unittest.TestCase):
    def test_first_parent_walk_counts_each_landed_change_once(self):
        commits = [
            commit("m3", "Fix the thing (#12)\n\nCo-Authored-By: Codex <x>", ["m2"], login="BigSimmo", author="BigSimmo"),
            commit("m2", "Merge pull request #11 from BigSimmo/duet/josa-1285-note\n\nAdd watch note JOSA-1285", ["m1", "t1"],
                   author="BigSimmo"),
            commit("t1", "inner commit", ["m1"]),
            commit("m1", "Merge PR 10: B16 save-this", ["m0", "t0"], author="BigSimmo"),
            commit("t0", "inner\n\nClaude-Session: https://claude.ai/code/session_x", ["m0"]),
            commit("m0", "chore: direct push", ["old"], author="BigSimmo"),
        ]
        recs = ledger.records_from_commits("BigSimmo", "agent-estate", "system", "m3", commits)
        self.assertEqual([r["id"] for r in recs], ["agent-estate#12", "agent-estate#11", "agent-estate#10", "agent-estate@m0"])
        by = {r["id"]: r for r in recs}
        self.assertEqual(by["agent-estate#12"]["agent"], "codex")
        self.assertEqual(by["agent-estate#12"]["title"], "Fix the thing")
        self.assertEqual(by["agent-estate#11"]["agent"], "claude-duet")
        self.assertEqual(by["agent-estate#11"]["title"], "Add watch note JOSA-1285")
        self.assertEqual(by["agent-estate#11"]["tasks"], ["JOSA-1285"])
        self.assertEqual(by["agent-estate#10"]["agent"], "claude-code-cloud")
        self.assertEqual(by["agent-estate#10"]["title"], "B16 save-this")
        self.assertEqual(by["agent-estate@m0"]["kind"], "push")
        self.assertEqual(by["agent-estate@m0"]["agent"], "unattributed")
        self.assertEqual(by["agent-estate#12"]["date"], "2026-12-20T09:00:00+08:00")

    def test_backup_pushes_and_dependabot_are_automation(self):
        commits = [commit("b1", "nightly backup", [], author="BigSimmo"),
                   commit("d1", "Merge pull request #5 from BigSimmo/dependabot/npm/x\n\nbump x", ["b1"], author="BigSimmo")]
        backup = ledger.records_from_commits("BigSimmo", "agent-backups", "backup", "b1", commits)
        self.assertEqual((backup[0]["kind"], backup[0]["agent"]), ("backup", "automation"))
        deps = ledger.records_from_commits("BigSimmo", "x", "system", "d1", commits)
        self.assertEqual(deps[0]["agent"], "automation")

    def test_titles_drop_addresses_long_numbers_and_tokens(self):
        text = ledger.clean_text("mail someone@example.org about 12345678 ghp_abcdefghijklmnop")
        self.assertNotIn("@", text)
        self.assertNotIn("12345678", text)
        self.assertNotIn("ghp_", text)
        bad = {"id": "x#1", "date": "2026-12-20T09:00:00+08:00", "kind": "pr", "where": "x", "ref": "#1",
               "title": "someone@example.org", "agent": "codex", "tasks": []}
        self.assertTrue(ledger.validate([bad]))

    def test_estate_edits_map_actors_and_skip_rolled_back(self):
        lines = [
            json.dumps({"id": "EE-1", "date_awst": "2026-12-19 15:28 AWST", "actor": "Cloud Hermes", "machine": "cloud",
                        "summary": "restart gateway", "task_ids": ["JOSA-7"], "status": "applied"}),
            json.dumps({"id": "EE-2", "date_awst": "2026-12-19T10:00:00+08:00", "actor": "codex", "machine": "pc",
                        "summary": "x", "task_ids": [], "status": "rolled_back"}),
            json.dumps({"id": "EE-3", "date_awst": "2026-12-19T10:00:00+08:00", "actor": "ex-w2-foo", "machine": "pc",
                        "summary": "y", "task_ids": [], "status": "verified"}),
        ]
        recs = ledger.records_from_edits(lines)
        self.assertEqual([r["id"] for r in recs], ["edit:EE-1", "edit:EE-3"])
        self.assertEqual(recs[0]["agent"], "hermes-cloud")
        self.assertEqual(recs[0]["date"], "2026-12-19T15:28:00+08:00")
        self.assertEqual(recs[1]["agent"], "unattributed")

    def test_paperclip_tasks_use_roster_ids_and_for_label(self):
        issues = [
            {"identifier": "JOSA-1", "title": "review", "status": "done", "completedAt": "2026-12-20T00:00:00Z",
             "assigneeAgentId": "u-codex"},
            {"identifier": "JOSA-2", "title": "duet job", "status": "done", "completedAt": "2026-12-20T00:00:00Z",
             "kvLabels": {"for": "claude-duet"}},
            {"identifier": "JOSA-3", "title": "open", "status": "todo"},
        ]
        recs = ledger.records_from_tasks(issues, {"u-codex": "codex", "u-duet": "claude-duet"})
        self.assertEqual([(r["ref"], r["agent"]) for r in recs], [("JOSA-1", "codex"), ("JOSA-2", "claude-duet")])
        self.assertFalse(ledger.validate(recs))

    def test_view_lists_every_roster_agent_and_flags_unknown_names(self):
        roster = {"codex": {"name": "codex", "status": "active", "paperclip": True},
                  "gone": {"name": "Gone", "status": "retired", "paperclip": False}}
        recs = [{"id": "x#1", "date": "2026-12-19T09:00:00+08:00", "kind": "pr", "where": "x", "ref": "#1",
                 "title": "t", "agent": "codex", "tasks": []},
                {"id": "x#2", "date": "2026-12-19T10:00:00+08:00", "kind": "pr", "where": "x", "ref": "#2",
                 "title": "t2", "agent": "mystery-bot", "tasks": []}]
        md, compact = ledger.render(recs, roster, date(2026, 12, 20), {"repos": [{"name": "x"}]})
        self.assertIn("| codex (`codex`) | active | yes | 2026-12-19 | 1 | 1 | x |", md)
        self.assertIn("Gone (`gone`) | retired", md)
        self.assertIn("`mystery-bot`", md)
        self.assertEqual(compact["unregistered"], ["mystery-bot"])
        self.assertEqual(render_again(recs, roster), md)

    def test_reimporting_edits_drops_ones_later_rolled_back(self):
        import tempfile, pathlib
        with tempfile.TemporaryDirectory() as tmp:
            work, src = pathlib.Path(tmp) / "work.jsonl", pathlib.Path(tmp) / "edits.jsonl"
            old_work = ledger.WORK
            ledger.WORK = work
            try:
                pr = {"id": "x#1", "date": "2026-12-19T09:00:00+08:00", "kind": "pr", "where": "x", "ref": "#1",
                      "title": "t", "agent": "codex", "tasks": []}
                ledger.save_work([pr], work)
                entry = {"id": "EE-9", "date_awst": "2026-12-19T10:00:00+08:00", "actor": "codex", "machine": "pc",
                         "summary": "s", "task_ids": [], "status": "applied"}
                src.write_text(json.dumps(entry) + "\n", encoding="utf-8")
                args = type("A", (), {"source": str(src), "via": "http"})
                ledger.cmd_import_edits(args)
                self.assertEqual({r["id"] for r in ledger.load_work(work)}, {"x#1", "edit:EE-9"})
                src.write_text(json.dumps({**entry, "status": "rolled_back"}) + "\n", encoding="utf-8")
                ledger.cmd_import_edits(args)
                self.assertEqual({r["id"] for r in ledger.load_work(work)}, {"x#1"})
            finally:
                ledger.WORK = old_work

    def test_committed_ledger_is_valid_and_maps_name_real_agents(self):
        self.assertEqual(ledger.cmd_check(None), 0)


def render_again(recs, roster):
    return ledger.render(recs, roster, date(2026, 12, 20), {"repos": [{"name": "x"}]})[0]


if __name__ == "__main__":
    unittest.main()
