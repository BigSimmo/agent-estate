import base64
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import observe_github as og

WORKFLOW = """name: x
on:
  push:
  schedule:
    # - cron: '9 9 9 9 9'
    - cron: '0 1 * * *' # nightly
    - cron: "5 2 * * 1"
  workflow_dispatch:
jobs:
  a:
    steps:
      - cron: 'not a trigger'
"""


def fake(files, runs=(), fail=None):
    def get(path):
        if fail and fail in path:
            raise og.Unreadable("HTTP 403")
        if "/runs?" in path:
            return {"workflow_runs": list(runs)}
        if path.endswith("/contents"):
            return []
        if "/contents/" in path:
            name = path.rsplit("/", 1)[1]
            if files[name] is None:
                raise og.Unreadable("HTTP 404")
            return {"content": base64.b64encode(files[name].encode()).decode()}
        return {"total_count": len(files), "workflows": [{"id": i, "path": f".github/workflows/{name}", "state": "active"} for i, name in enumerate(files)]}
    return get


class ObserveGithub(unittest.TestCase):
    def test_reads_only_real_schedule_lines(self):
        self.assertEqual(og.crons(WORKFLOW), ["0 1 * * *", "5 2 * * 1"])
        self.assertEqual(og.crons("on:\n  schedule:\n  - cron: '1 1 * * *'\n"), ["1 1 * * *"])
        self.assertEqual(og.crons("on: push\njobs: {}\n"), [])
        zoned = "on:\n  schedule:\n    - cron: '0 9 * * *'\n      timezone: Australia/Perth\n    - timezone: \"UTC\"\n      cron: '1 1 * * *'\n    - cron: '2 2 * * *'\n"
        self.assertEqual(og.crons(zoned), ["CRON_TZ=Australia/Perth 0 9 * * *", "CRON_TZ=UTC 1 1 * * *", "2 2 * * *"])

    def test_a_partial_answer_makes_the_repository_unreadable(self):
        get = fake({"a.yml": WORKFLOW, "gone.yml": None})
        def short(path):
            return {"total_count": 3, "workflows": [] if path.endswith("page=2") else get(path)["workflows"]} if "/workflows?" in path else get(path)
        def hidden(path):
            if path.endswith("/contents"):
                raise og.Unreadable("HTTP 404")
            return get(path)
        for answer, why in ((short, "list incomplete"), (hidden, "HTTP 404")):
            out = og.observe(["o/r"], answer, {("r", "gone"): "rec-gone"})
            self.assertEqual((out["jobs"], out["vanished"], out["unreadable"]), ([], [], {"o/r": why}))
        self.assertEqual(og.observe(["o/r"], get, {("r", "gone"): "rec-gone"})["vanished"], ["rec-gone"])

    def test_result_is_worked_failed_or_unknown(self):
        for conclusion, expected in (("success", "worked"), ("failure", "failed"), ("cancelled", "unknown"), ("skipped", "unknown")):
            [job] = og.observe_repo("o/r", fake({"a.yml": WORKFLOW}, [{"conclusion": conclusion, "created_at": "2026-12-22T00:00:00Z"}]))
            self.assertEqual(job["lastResult"], expected)
        [never] = og.observe_repo("o/r", fake({"a.yml": WORKFLOW}))
        self.assertEqual((never["lastRunAt"], never["lastResult"]), (None, "unknown"))

    def test_a_workflow_github_switched_off_is_told_from_one_a_person_switched_off(self):
        for state, enabled, stopped in (("active", True, False), ("disabled_manually", False, False), ("disabled_inactivity", False, True)):
            get = fake({"a.yml": WORKFLOW})
            listed = {"total_count": 1, "workflows": [{"id": 0, "path": ".github/workflows/a.yml", "state": state}]}
            [job] = og.observe_repo("o/r", lambda path: listed if "/workflows?" in path else get(path))
            self.assertEqual((job["enabled"], job["stoppedByGitHub"]), (enabled, stopped))

    def test_unlisted_and_vanished_jobs_are_reported(self):
        out = og.observe(["o/r"], fake({"a.yml": WORKFLOW, "b.yml": WORKFLOW, "gone.yml": None}),
                         {("r", "a"): "rec-a", ("r", "old"): "rec-old", ("other", "x"): "rec-x"})
        self.assertEqual((out["unclaimed"], out["vanished"]), (["r/b"], ["rec-old"]))
        out = og.observe(["o/r"], fake({"b.yml": WORKFLOW}), {("", "gha-r-b"): "gha-r-b"})
        self.assertEqual(out["unclaimed"], [])

    def test_a_job_listed_only_by_its_label_can_still_vanish(self):
        keys = {("", "gha-r-b"): "rec-b", ("", "gha-r-x-c"): "rec-c", ("", "gha-elsewhere-d"): "rec-d"}
        out = og.observe(["o/r", "o/r-x"], fake({"a.yml": WORKFLOW}), keys)
        self.assertEqual(out["vanished"], ["rec-b", "rec-c"])
        # An unreadable repository keeps its own jobs; they are never blamed on a shorter name.
        out = og.observe(["o/r", "o/r-x"], fake({"b.yml": WORKFLOW}, fail="/o/r-x/"), keys)
        self.assertEqual((out["vanished"], out["unreadable"]), ([], {"o/r-x": "HTTP 403"}))

    def test_a_private_job_is_listed_without_naming_it(self):
        keys = {("", og.private_id("R", "A")): "private-a", ("", og.private_id("r", "old")): "private-old"}
        out = og.observe(["o/r"], fake({"a.yml": WORKFLOW, "b.yml": WORKFLOW}), keys)
        self.assertEqual((out["unclaimed"], out["vanished"]), (["r/b"], ["private-old"]))
        # Only a repository that was read can lose a job: not one left out, and not one that failed.
        self.assertEqual(og.observe(["o/x"], fake({"a.yml": WORKFLOW}), keys)["vanished"], [])
        self.assertEqual(og.observe(["o/r", "o/x"], fake({"a.yml": WORKFLOW}, fail="/o/r/"), keys)["vanished"], [])
        # Another repository's trouble does not hide it.
        self.assertEqual(og.observe(["o/r", "o/x"], fake({"a.yml": WORKFLOW}, fail="/o/x/"), keys)["vanished"], ["private-old"])

    def test_only_known_public_repositories_are_named(self):
        public = {"agent-estate", "ai-rules", "edge-platform", "hermes-agent", "psychsift", "ward-flow"}
        allowed = public | {"private repository", "medications"}
        for file in (og.ROOT / "automations").glob("*.json"):
            host = json.loads(file.read_text(encoding="utf-8")).get("host") or ""
            if host.startswith("GitHub · "):
                self.assertIn(host[len("GitHub · "):].lower(), allowed, f"{file.name}: use observe_github.private_id for a private repository")

    def test_jobs_listed_in_an_archived_repo_have_vanished(self):
        out = og.observe(["o/r"], fake({"a.yml": WORKFLOW}), {("r", "a"): "rec-a"}, archived={"o/r"})
        self.assertEqual((out["jobs"], out["vanished"]), ([], ["rec-a"]))

    def test_a_removed_or_paused_job_is_not_reported_as_vanished(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "automations").mkdir()
            job = {"host": "GitHub · a", "name": "gone"}
            for name, record in (("gone", job), ("removed", {**job, "name": "old", "deletion": "already-removed"}),
                                 ("resting", {**job, "name": "rest", "checker": {"id": "resting", "status": "paused"}})):
                (root / "automations" / f"{name}.json").write_text(json.dumps(record), encoding="utf-8")
            data = og.observe(["BigSimmo/a"], archived={"BigSimmo/a"}, root=root)
        self.assertEqual(data["vanished"], ["gone"])

    def test_an_unreadable_repo_never_makes_jobs_vanish(self):
        for part in ("/workflows?", "/contents/", "/runs?"):
            out = og.observe(["o/r"], fake({"a.yml": WORKFLOW}, fail=part), {("r", "old"): "rec-old"})
            self.assertEqual((out["jobs"], out["vanished"], out["unreadable"]), ([], [], {"o/r": "HTTP 403"}))


if __name__ == "__main__":
    unittest.main()
