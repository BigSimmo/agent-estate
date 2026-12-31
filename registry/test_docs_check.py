"""Tests for the documentation register and freshness check. Synthetic repositories only."""
from datetime import date
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import docs_check  # noqa: E402

ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@example.invalid", "PATH": "/usr/bin:/bin:/usr/local/bin"}


def commit(repo, files, when):
    for rel, text in files.items():
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).write_text(text, encoding="utf-8")
    env = {**ENV, "GIT_AUTHOR_DATE": f"{when}T12:00:00+00:00", "GIT_COMMITTER_DATE": f"{when}T12:00:00+00:00"}
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True, env=env)
    subprocess.run(["git", "-C", str(repo), "commit", "-qm", "c"], check=True, env=env)


def area(**over):
    base = {"name": "Hub", "source": "test", "owner": "claude-duet", "purpose": "p", "maxAgeDays": 30,
            "docs": [{"repo": "agent-estate", "path": "HUB.md", "kind": "guide", "watches": ["src"]}]}
    base.update(over)
    return base


class RegisterTests(unittest.TestCase):
    def load(self, records):
        with tempfile.TemporaryDirectory() as tmp:
            for name, rec in records.items():
                Path(tmp, f"{name}.json").write_text(json.dumps(rec), encoding="utf-8")
            return docs_check.load_areas(Path(tmp))

    def test_committed_register_loads_and_every_area_has_docs_or_a_gap(self):
        areas = docs_check.load_areas()
        self.assertGreaterEqual(len(areas), 20)
        for a in areas:
            self.assertTrue(a["docs"] or a.get("gap"), a["id"])

    def test_committed_map_is_current(self):
        committed = (docs_check.HERE / "views" / "docs-map.md").read_text(encoding="utf-8")
        self.assertEqual(committed, docs_check.docs_map(docs_check.load_areas()),
                         "regenerate: python registry/docs_check.py map --output registry/views/docs-map.md")

    def test_register_holds_no_private_paths(self):
        for a in docs_check.load_areas():
            text = json.dumps(a)
            for bad in ("C:\\\\", "/Users/", "/home/", "@"):
                self.assertNotIn(bad, text, a["id"])

    def test_validation_failures(self):
        bad = {
            "unknown field": area(extra=1),
            "bad repo": area(docs=[{"repo": "elsewhere", "path": "a.md", "kind": "guide"}]),
            "absolute path": area(docs=[{"repo": "agent-estate", "path": "/etc/a.md", "kind": "guide"}]),
            "parent path": area(docs=[{"repo": "agent-estate", "path": "../a.md", "kind": "guide"}]),
            "windows path": area(docs=[{"repo": "agent-estate", "path": "C:\\a.md", "kind": "guide"}]),
            "bad kind": area(docs=[{"repo": "agent-estate", "path": "a.md", "kind": "poem"}]),
            "empty without gap": area(docs=[]),
            "bad date": area(checkedOn="20 Dec"),
            "bad age": area(maxAgeDays=0),
            "notion with watches": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "watches": ["x"]}]),
            "notion bad id": area(docs=[{"repo": "notion", "path": "Atlas home", "kind": "guide"}]),
            "notion uppercase id": area(docs=[{"repo": "notion", "path": "4387889E8A228148ADF1EF72BE3B782D", "kind": "guide"}]),
            "notion short id": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782", "kind": "guide"}]),
            "notion long id": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d0", "kind": "guide"}]),
            "notion bad kind": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "poem"}]),
            "title on git doc": area(docs=[{"repo": "agent-estate", "path": "a.md", "kind": "guide", "title": "A"}]),
            "empty title": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "title": " "}]),
            "title with at": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "title": "a@b"}]),
            "title link injection": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "title": "a](https://evil.example) [b"}]),
            "title newline": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "title": "a\nb"}]),
            "title too long": area(docs=[{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "title": "a" * 81}]),
            "duplicate doc": area(docs=[{"repo": "agent-estate", "path": "a.md", "kind": "guide"}] * 2),
        }
        for label, rec in bad.items():
            with self.subTest(label), self.assertRaises(ValueError):
                self.load({"hub": rec})
        with self.assertRaises(ValueError):
            self.load({"Bad_Name": area()})

    def test_gap_area_and_optional_checked_on_load(self):
        areas = self.load({"money": area(docs=[], gap="not written yet"), "hub": area(checkedOn="2026-12-01")})
        self.assertEqual([a["id"] for a in areas], ["hub", "money"])


class RepoCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.repo = self.root / "agent-estate"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)

    def tearDown(self):
        self.tmp.cleanup()

    def run_report(self, areas, as_of="2026-12-20"):
        loaded = [{"id": f"a{i}", **a} for i, a in enumerate(areas)]
        return docs_check.report(loaded, self.root, date.fromisoformat(as_of))


class ReportTests(RepoCase):
    def test_behind_when_watched_code_changes_after_doc_and_check(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        commit(self.repo, {"src/a.ts": "2"}, "2026-12-10")
        r = self.run_report([area(checkedOn="2026-12-05")])
        self.assertEqual(r["areas"][0]["status"], "behind")
        self.assertEqual(r["nudges"][0]["key"], "docs:a0:behind")

    def test_a_later_check_clears_behind(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        commit(self.repo, {"src/a.ts": "2"}, "2026-12-10")
        r = self.run_report([area(checkedOn="2026-12-12")])
        self.assertEqual(r["areas"][0]["status"], "ok")
        self.assertEqual(r["nudges"], [])

    def test_never_checked_and_overdue_are_review_due(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        r = self.run_report([area(), area(checkedOn="2026-10-01")])
        self.assertEqual([a["status"] for a in r["areas"]], ["review-due", "review-due"])
        self.assertIn("never checked", r["areas"][0]["reasons"][0])

    def test_missing_file_broken_link_gap_and_unchecked_repo(self):
        commit(self.repo, {"HUB.md": "see [x](docs/none.md) and [y](https://example.invalid/)\n", "src/a.ts": "1"}, "2026-12-01")
        r = self.run_report([
            area(checkedOn="2026-12-15"),
            area(checkedOn="2026-12-15", docs=[{"repo": "agent-estate", "path": "GONE.md", "kind": "guide"}]),
            area(checkedOn="2026-12-15", docs=[], gap="nothing yet"),
            area(checkedOn="2026-12-15", docs=[{"repo": "ai-rules", "path": "a.md", "kind": "guide"}]),
        ])
        self.assertEqual([a["status"] for a in r["areas"]], ["broken-links", "missing", "gap", "unchecked"])
        self.assertIn("docs/none.md", r["areas"][0]["docs"][0]["reasons"][0])
        self.assertEqual(r["uncheckedRepos"], ["ai-rules"])
        self.assertEqual(r["counts"]["unchecked"], 1)
        self.assertNotIn("docs:a3:unchecked", [n["key"] for n in r["nudges"]])


    def test_partly_checked_area_is_never_ok(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        mixed = area(checkedOn="2026-12-15", docs=[
            {"repo": "agent-estate", "path": "HUB.md", "kind": "guide"},
            {"repo": "ai-rules", "path": "a.md", "kind": "guide"}])
        r = self.run_report([mixed])
        self.assertEqual(r["areas"][0]["status"], "unchecked")
        self.assertEqual(r["counts"]["ok"], 0)

    def test_missing_watch_path_and_unreadable_history(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        (self.repo / "NEW.md").write_text("# untracked\n", encoding="utf-8")
        r = self.run_report([
            area(checkedOn="2026-12-15", docs=[{"repo": "agent-estate", "path": "HUB.md", "kind": "guide", "watches": ["nope"]}]),
            area(checkedOn="2026-12-15", docs=[{"repo": "agent-estate", "path": "NEW.md", "kind": "guide"}]),
        ])
        self.assertEqual([a["status"] for a in r["areas"]], ["missing", "unchecked"])

    def test_future_checked_on_is_review_due(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        r = self.run_report([area(checkedOn="2027-01-05")])
        self.assertEqual(r["areas"][0]["status"], "review-due")

    def test_links_in_code_blocks_and_encoded_names(self):
        commit(self.repo, {"HUB.md": "```\n[x](nowhere.md)\n```\n[y](my%20file.md)\n", "my file.md": "y"}, "2026-12-01")
        r = self.run_report([area(checkedOn="2026-12-15", docs=[{"repo": "agent-estate", "path": "HUB.md", "kind": "guide"}])])
        self.assertEqual(r["areas"][0]["status"], "ok")

    def test_checkin_is_counts_only(self):
        commit(self.repo, {"HUB.md": "# hub\n", "src/a.ts": "1"}, "2026-12-01")
        body = docs_check.checkin(self.run_report([area()]), "abc1234")
        self.assertEqual((body["agent"], body["kind"], body["version"], body["status"], body["interval_min"]),
                         ("docs-register", "source", "abc1234", "warn", 1440))
        note = json.loads(body["note"])
        self.assertEqual(note["areas"], 1)
        self.assertRegex(note["asOf"], r"^\d{4}-\d{2}-\d{2}$")
        self.assertEqual(note["review-due"], 1)
        self.assertNotIn("HUB.md", json.dumps(body))


    def test_notion_pages_are_external_and_rest_on_checked_on(self):
        commit(self.repo, {"HUB.md": "# hub\n"}, "2026-12-01")
        notion = [{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide"}]
        r = self.run_report([area(docs=notion), area(docs=notion, checkedOn="2026-12-18")])
        self.assertEqual([a["status"] for a in r["areas"]], ["review-due", "ok"])
        self.assertEqual(r["areas"][0]["docs"][0]["status"], "external")

    def test_notion_page_cannot_hide_a_git_doc_problem(self):
        commit(self.repo, {"HUB.md": "# hub\n"}, "2026-12-01")
        commit(self.repo, {"src/a.ts": "2"}, "2026-12-10")
        mixed = [{"repo": "agent-estate", "path": "HUB.md", "kind": "guide", "watches": ["src"]},
                 {"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide"}]
        missing = [{"repo": "agent-estate", "path": "GONE.md", "kind": "guide"},
                   {"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide"}]
        r = self.run_report([area(docs=mixed, checkedOn="2026-12-05"), area(docs=missing, checkedOn="2026-12-18")])
        self.assertEqual([a["status"] for a in r["areas"]], ["behind", "missing"])

    def test_map_links_notion_pages_with_title_or_id(self):
        docs = [{"repo": "notion", "path": "4387889e8a228148adf1ef72be3b782d", "kind": "guide", "title": "Atlas home"},
                {"repo": "notion", "path": "4387889e8a228136990ac557ceca5650", "kind": "guide"}]
        text = docs_check.docs_map([{"id": "hub", **area(docs=docs)}])
        self.assertIn("- [Notion: Atlas home](https://app.notion.com/p/4387889e8a228148adf1ef72be3b782d) - guide", text)
        self.assertIn("- [Notion: 4387889e8a228136990ac557ceca5650](https://app.notion.com/p/4387889e8a228136990ac557ceca5650) - guide", text)


class DatedTests(RepoCase):
    """Dates written in the document, cross-repository watches and the hub rows."""
    LINE = "_Last updated: {} by Claude. Last checked: {}._"

    def doc(self, updated, checked):
        return "# Hub guide\n\n" + self.LINE.format(updated, checked) + "\n"

    def one(self, areas=None, as_of="2026-12-20"):
        return self.run_report(areas or [area()], as_of)["areas"][0]["docs"][0]

    def test_stamp_reads_dates_partly_and_not_yet(self):
        d = date
        self.assertEqual(docs_check.stamp(self.doc("2026-12-01", "2026-12-02 by josh (partly: live install)")),
                         (d(2026, 12, 1), d(2026, 12, 2), True))
        self.assertEqual(docs_check.stamp(self.doc("2026-12-01", "not yet")), (d(2026, 12, 1), None, False))
        self.assertEqual(docs_check.stamp("---\nid: hub\nchecked: 2026-12-05\n---\n# Hub\n"), (None, d(2026, 12, 5), False))
        for bad in ("# Hub\n", self.doc("2026-13-01", "not yet"), "---\nid: hub\n---\nchecked: 2026-12-05\n"):
            self.assertEqual(docs_check.stamp(bad), (None, None, False))

    def test_moving_only_the_dates_forward_does_not_hide_a_change(self):
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-01 by Claude")}, "2026-12-01")
        commit(self.repo, {"src/a.ts": "2"}, "2026-12-10")
        self.assertEqual(self.one()["status"], "behind")
        self.assertEqual(self.one()["behindSince"], "2026-12-10")
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-12 by Claude")}, "2026-12-12")
        self.assertEqual(self.one()["status"], "ok")

    def test_contents_changed_without_the_date_and_future_dates_are_flagged(self):
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-01 by Claude") + "new\n"}, "2026-12-15")
        plain = [area(docs=[{"repo": "agent-estate", "path": "HUB.md", "kind": "guide"}])]
        self.assertIn("says last updated", " ".join(self.one(plain)["reasons"]))
        commit(self.repo, {"HUB.md": "# x\n\ntext\n"}, "2026-11-01")
        commit(self.repo, {"HUB.md": "# x\n\n" + self.LINE.format("2026-11-01", "not yet") + "\n\ntext\n"}, "2026-12-15")
        self.assertEqual(self.one(plain)["reasons"], [])  # adding only the dates line is not a change of contents
        commit(self.repo, {"HUB.md": self.doc("2027-02-01", "2027-02-01 by Claude")}, "2026-12-16")
        self.assertEqual(self.one(plain)["status"], "review-due")

    def test_part_check_is_due_again_within_30_days(self):
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-01 by Claude (partly: the live install)")}, "2026-12-01")
        self.assertEqual(self.one([area(maxAgeDays=90)])["reviewDue"], "2026-12-31")

    def test_register_date_covers_files_without_a_line(self):
        commit(self.repo, {"HUB.md": "# hub\n"}, "2026-12-01")
        docs = [{"repo": "agent-estate", "path": "HUB.md", "kind": "rules", "checkedOn": "2026-12-18"}]
        self.assertEqual(self.one([area(docs=docs)])["checkedOn"], "2026-12-18")

    def test_watch_in_another_repository(self):
        other = self.root / "ai-rules"
        other.mkdir()
        subprocess.run(["git", "-C", str(other), "init", "-q"], check=True)
        commit(other, {"rules.json": "1"}, "2026-12-10")
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-01 by Claude")}, "2026-12-01")
        docs = [{"repo": "agent-estate", "path": "HUB.md", "kind": "guide", "watches": ["ai-rules//rules.json"]}]
        self.assertEqual(self.one([area(docs=docs)])["status"], "behind")
        docs[0]["watches"] = ["edge-platform//src"]
        self.assertEqual(self.one([area(docs=docs)])["status"], "unchecked")

    def test_hub_rows_never_show_undated_or_missing_as_fine(self):
        commit(self.repo, {"HUB.md": "# The `hub`\n"}, "2026-12-01")
        docs = [{"repo": "agent-estate", "path": "HUB.md", "kind": "guide"},
                {"repo": "agent-estate", "path": "GONE.md", "kind": "guide", "checkedOn": "2026-12-19"}]
        rows = {r["source_path"]: r for r in docs_check.hub_rows(self.run_report([area(docs=docs)]))}
        self.assertEqual(rows["agent-estate/HUB.md"]["title"], "The hub")
        self.assertIsNone(rows["agent-estate/HUB.md"]["last_verified"])
        self.assertEqual(rows["agent-estate/HUB.md"]["review_by"], "2026-12-20")
        self.assertEqual(rows["agent-estate/GONE.md"]["review_by"], "2026-12-19")

    def test_a_behind_document_goes_out_of_date_after_a_week(self):
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-01 by Claude")}, "2026-12-01")
        commit(self.repo, {"src/a.ts": "2"}, "2026-12-10")
        self.assertEqual(docs_check.hub_rows(self.run_report([area(maxAgeDays=90)]))[0]["review_by"], "2026-12-17")
        commit(self.repo, {"src/a.ts": "3"}, "2026-12-16")  # a later change must not restart the week
        self.assertEqual(docs_check.hub_rows(self.run_report([area(maxAgeDays=90)]))[0]["review_by"], "2026-12-17")

    def test_a_recheck_does_not_excuse_a_wrong_updated_date(self):
        commit(self.repo, {"HUB.md": self.doc("2026-12-01", "2026-12-15 by Claude") + "new\n"}, "2026-12-15")
        plain = [area(docs=[{"repo": "agent-estate", "path": "HUB.md", "kind": "guide"}])]
        self.assertIn("says last updated", " ".join(self.one(plain)["reasons"]))


class PrTests(unittest.TestCase):
    def test_warns_only_when_watched_paths_change_without_the_doc(self):
        areas = [{"id": "hub", **area()}]
        self.assertEqual(len(docs_check.pr_warnings(areas, ["src/a.ts"])), 1)
        self.assertEqual(docs_check.pr_warnings(areas, ["src/a.ts", "HUB.md"]), [])
        self.assertEqual(docs_check.pr_warnings(areas, ["srcx/a.ts", "README.md"]), [])
        self.assertEqual(docs_check.pr_warnings(areas, ["src/a.ts", "registry/docs/hub.json"]), [])
        other = [{"id": "x", **area(docs=[{"repo": "ai-rules", "path": "HUB.md", "kind": "guide", "watches": ["src"]}])}]
        self.assertEqual(docs_check.pr_warnings(other, ["src/a.ts"]), [])


    def test_changed_file_option(self):
        with tempfile.TemporaryDirectory() as tmp:
            listing = Path(tmp, "changed.txt")
            listing.write_text("-odd name.md\nREADME.md\n", encoding="utf-8")
            self.assertEqual(docs_check.main(["pr", "--changed-file", str(listing)]), 0)


if __name__ == "__main__":
    unittest.main()
