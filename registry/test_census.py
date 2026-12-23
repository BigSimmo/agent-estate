import datetime
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import census
import observe_github

NOW = datetime.datetime(2026, 12, 22, 12, 0, tzinfo=datetime.timezone.utc)  # a Tuesday


def job(cron, last=None, created="2026-01-01T00:00:00Z", **extra):
    return {"cron": [cron], "lastRunAt": last, "createdAt": created, "enabled": True, "lastResult": "worked", **extra}


class Census(unittest.TestCase):
    def due(self, cron):
        return next(census.due_times(cron, NOW)).astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M")

    def test_due_times(self):
        for cron, expected in (
            ("*/15 * * * *", "2026-12-22T12:00"), ("0 1 * * *", "2026-12-22T01:00"), ("50 22 * * 0", "2026-12-20T22:50"),
            ("50 22 * * 7", "2026-12-20T22:50"), ("45 21 * * mon-fri", "2026-12-21T21:45"), ("55 8 1 * *", "2026-12-01T08:55"),
            ("0 0 1 * 1", "2026-12-21T00:00"), ("0 23,1,3 * * *", "2026-12-22T03:00"), ("0 9-17/4 * * *", "2026-12-22T09:00"),
            ("CRON_TZ=Australia/Perth 30 7 * * *", "2026-12-21T23:30"), ("CRON_TZ=Australia/Perth 58 6 * * 1", "2026-12-20T22:58"),
        ):
            self.assertEqual(self.due(cron), expected, cron)
        for bad in ("61 * * * *", "* * *", "@daily", "0 0 L * *", "CRON_TZ=Europe/Paris 0 1 * * *", "*/0 * * * *", "5-1 * * * *"):
            with self.assertRaises(ValueError, msg=bad):
                next(census.due_times(bad, NOW))

    def test_lateness_follows_the_schedule(self):
        late = lambda *args, **extra: census.is_late(job(*args, **extra), NOW)
        self.assertFalse(late("0 1 * * *", "2026-12-21T01:20:00Z"))  # due 11 h ago: still inside the usual delay
        self.assertTrue(late("0 1 * * *", "2026-12-20T01:20:00Z"))
        self.assertFalse(late("0 9 * * 1", "2026-12-21T09:10:00Z"))
        self.assertTrue(late("0 9 * * 1", "2026-12-14T09:10:00Z"))
        self.assertTrue(late("0 9 * * 1"))  # never ran although it is old enough
        self.assertFalse(late("0 9 * * 1", created="2026-12-21T10:00:00Z"))  # not due since it was made
        self.assertTrue(late("*/15 * * * *", "2026-12-22T06:00:00Z"))
        self.assertTrue(late("0 9 * * 1", created="2026-12-21T08:58:00Z"))  # made two minutes before it was due
        self.assertTrue(late("0 9 29 2 *", created="2023-01-01T00:00:00Z"))  # leap day, never ran

    def build(self, claude=None, keys=frozenset(), cloudflare=None, cloudflare_keys=frozenset(), **github):
        github = {"jobs": [], "unclaimed": [], "vanished": [], "unreadable": {}, **github}
        return census.payload(github, {"Claude": claude, "Cloudflare": cloudflare}, {}, NOW,
                              {"Claude": set(keys), "Cloudflare": set(cloudflare_keys)})

    def test_problems_per_job(self):
        run = dict(repo="O/R", workflow="A")
        data = self.build(jobs=[job("0 1 * * *", "2026-12-22T01:00:00Z", **run),
                                job("0 1 * * *", "2026-01-02T01:00:00Z", **{**run, "workflow": "b"}, enabled=False),
                                job("0 1 * * *", "2026-12-10T01:00:00Z", **{**run, "workflow": "c"}) | {"lastResult": "failed"},
                                job("@odd", None, **{**run, "workflow": "d"}),
                                job("0 1 * * *", "2026-01-02T01:00:00Z", **{**run, "workflow": "e"}, enabled=False, stoppedByGitHub=True)],
                          unclaimed=["r/a"])
        self.assertEqual({row["id"]: row["problems"] for row in data["jobs"]},
                         {"gha-r-a": ["unlisted"], "gha-r-b": [], "gha-r-c": ["failed", "late"], "gha-r-d": ["schedule not understood"],
                          "gha-r-e": ["switched off by GitHub"]})

    def test_a_claude_id_never_looks_like_a_secret_to_the_paperclip_filter(self):
        patterns = json.loads((Path(__file__).parents[1] / "pc/worker/vendor/sensitive-patterns.json").read_text(encoding="utf-8"))
        jobs = census.claude_jobs([{"id": "trig_01AbCdEfGhJkLmNpQrStUvWx", "name": "n", "cron": "0 1 * * *", "enabled": True}])
        for token in patterns["secret_tokens"]["provider_tokens"]:
            self.assertIsNone(re.search(token["regex"], jobs[0]["id"]), token["name"])

    def test_claude_tasks_are_compared_and_a_missing_list_never_makes_them_vanish(self):
        tasks = census.claude_jobs([{"id": "trig_Ab1", "name": "n", "cron": "0 1 * * *", "enabled": True,
                                     "lastRunAt": "2026-12-22T01:00:00Z", "lastResult": "started"}])
        data = self.build(tasks, {"claude-routine-trig_old"})
        self.assertEqual((data["jobs"][0]["problems"], data["vanished"]), (["unlisted"], ["claude-routine-trig_old"]))
        data = self.build(None, {"claude-routine-trig_old"})
        self.assertEqual(data["vanished"], [])
        self.assertEqual({source["name"]: source["problem"] for source in data["sources"]},
                         {"GitHub": None, "Claude": "list missing: not supplied", "Cloudflare": "list missing: not supplied"})
        for rows in ([], [{"id": "x", "name": "n", "cron": "0 1 * * *", "enabled": True}],
                     [{"id": "trig_a", "name": "n", "cron": "0 1 * * *", "enabled": True, "lastResult": "fine"}]):
            with self.assertRaises(ValueError):
                census.claude_jobs(rows)

    def test_cloudflare_timers_are_compared_but_never_called_late(self):
        workers = census.cloudflare_jobs([{"name": "Hub", "cron": ["*/5 * * * *", "0 1 * * *"]}, {"name": "site", "cron": []}])
        data = self.build(cloudflare=workers, cloudflare_keys={"cloudflare-worker-gone"})
        self.assertEqual([(row["id"], row["schedule"], row["problems"]) for row in data["jobs"]],
                         [("cloudflare-worker-hub", "*/5 * * * * + 0 1 * * *", ["unlisted"])])
        self.assertEqual(data["vanished"], ["cloudflare-worker-gone"])
        self.assertEqual(self.build(cloudflare=workers, cloudflare_keys={"cloudflare-worker-hub"})["jobs"][0]["problems"], [])
        for rows in ([], [{"name": "a", "cron": []}, {"name": "A", "cron": []}], [{"name": "a", "cron": "0 1 * * *"}], [{"name": "a", "cron": [""]}]):
            with self.assertRaises(ValueError):
                census.cloudflare_jobs(rows)

    def test_a_record_marked_removed_no_longer_counts_as_listed(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "automations").mkdir()
            for name, record in (("cloudflare-worker-a", {}), ("cloudflare-worker-b", {"deletion": "already-removed"}),
                                 ("hub", {"checker": {"aliases": ["cloudflare-worker-C"]}}), ("claude-routine-x", {})):
                (Path(folder) / "automations" / f"{name}.json").write_text(json.dumps(record), encoding="utf-8")
            self.assertEqual(census.registered("cloudflare-worker-", Path(folder)), {"cloudflare-worker-a", "cloudflare-worker-c"})

    def test_a_changed_copy_is_refused(self):
        data = self.build(jobs=[job("0 1 * * *", "2026-12-22T01:00:00Z", repo="o/r", workflow="é · a")])
        text = census.render(data)
        self.assertEqual(census.read(text), data)
        with self.assertRaises(ValueError):
            census.read(text.replace('"enabled": true', '"enabled": false'))

    def test_weekly_drill_jobs_are_caught_by_the_ordinary_checks(self):
        github = {"jobs": [], "unclaimed": [], "vanished": [], "unreadable": {}}
        data = census.payload(census.with_drill(github, NOW), {}, {}, NOW, {})
        self.assertEqual({row["id"]: row["problems"] for row in data["jobs"]},
                         {"gha-tracker-drill-unlisted": ["unlisted"], "gha-tracker-drill-overdue": ["unlisted", "late"]})

    def test_repository_list_must_be_complete(self):
        found = {"total_count": 3, "items": [{"full_name": "o/a"}, {"full_name": "o/B", "archived": True}]}
        pages = {"1": found, "2": {"total_count": 3, "items": [{"full_name": "o/c"}]}}
        self.assertEqual(census.find_repos({"b"}, lambda path: pages[path[-1]]), (["o/a", "o/c"], {"o/B"}))
        for bad in ({"total_count": 0, "items": []}, {**found, "incomplete_results": True}):
            with self.assertRaises(observe_github.Unreadable):
                census.find_repos(set(), lambda path: bad)
        with self.assertRaises(observe_github.Unreadable):  # a page short of the promised total
            census.find_repos(set(), lambda path: found if path.endswith("page=1") else {"total_count": 3, "items": []})


if __name__ == "__main__":
    unittest.main()
