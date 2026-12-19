import unittest
from urllib.parse import urlparse

import exists_check as ec


class FakeClock:
    def __init__(self):
        self.now = 1000.0
        self.sleeps = []

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def registry():
    return {
        "agents": [
            {"id": "a1", "name": "A1", "source": "https://github.com/BigSimmo/ai-rules/blob/abc/x.md"},
            {"id": "a2", "name": "A2", "source": "https://github.com/BigSimmo/ai-rules/blob/abc/y.md"},
            {"id": "a3", "name": "A3", "source": "https://github.com/BigSimmo/gone-repo/blob/abc/y.md"},
            {"id": "a4", "name": "A4", "source": "Paperclip company inventory"},
            {"id": "a5", "name": "A5", "source": "https://github.com/Other/repo/blob/abc/y.md"},
        ],
        "connections": [
            {"id": "c1", "name": "C1", "source": "manual", "url": "https://example.com/mcp"},
            {"id": "c2", "name": "C2", "source": "manual", "url": "http://insecure.example/mcp"},
        ],
        "servers": [{"id": "s1", "name": "S1", "source": "manual", "url": "https://down.example/"}],
    }


class Harness:
    def __init__(self, responses=None):
        self.calls = []
        self.responses = responses or {}
        self.clock = FakeClock()

    def fetch(self, method, url, headers, timeout):
        self.calls.append((method, url, dict(headers), timeout))
        result = self.responses.get(url, 200)
        if isinstance(result, Exception):
            raise result
        return result

    def run(self, reg=None, env=None):
        return ec.run(reg if reg is not None else registry(), fetch=self.fetch, sleep=self.clock.sleep,
                      clock=self.clock.time, env=env or {})


class ExistsCheckTests(unittest.TestCase):
    def test_classification_and_output_shape(self):
        h = Harness({
            "https://api.github.com/repos/BigSimmo/gone-repo": 404,
            "https://down.example/": ConnectionError("boom"),
            "https://example.com/mcp": 503,
        })
        out = h.run(env={"GITHUB_TOKEN": "t0k"})
        self.assertEqual(set(out), {"checkedAt", "ok", "gone", "unknown"})
        self.assertEqual(out["ok"], ["agents:a1", "agents:a2"])
        self.assertEqual(out["gone"], [{"id": "agents:a3", "target": "https://api.github.com/repos/BigSimmo/gone-repo", "status": 404}])
        unknown = {u["id"]: u["reason"] for u in out["unknown"]}
        self.assertEqual(set(unknown), {"connections:c1", "servers:s1"})
        self.assertIn("503", unknown["connections:c1"])
        self.assertIn("boom", unknown["servers:s1"])

    def test_repo_404_without_token_is_unknown(self):
        h = Harness({"https://api.github.com/repos/BigSimmo/private-repo": 404})
        out = h.run({"agents": [{"id": "a1", "source": "https://github.com/BigSimmo/private-repo/x"}]})
        self.assertEqual(out["gone"], [])
        self.assertEqual([u["id"] for u in out["unknown"]], ["agents:a1"])

    def test_network_error_and_odd_status_are_never_gone(self):
        for result in (TimeoutError("t"), 500, 403, 429):
            h = Harness({"https://api.github.com/repos/BigSimmo/ai-rules": result})
            out = h.run({"agents": [{"id": "a1", "source": "https://github.com/BigSimmo/ai-rules/x"}]})
            self.assertEqual(out["gone"], [])
            self.assertEqual([u["id"] for u in out["unknown"]], ["agents:a1"])

    def test_dedupes_repo_targets_and_skips_non_matching(self):
        h = Harness()
        h.run()
        urls = [c[1] for c in h.calls]
        self.assertEqual(urls.count("https://api.github.com/repos/BigSimmo/ai-rules"), 1)
        self.assertNotIn("https://api.github.com/repos/Other/repo", urls)
        self.assertNotIn("http://insecure.example/mcp", urls)
        self.assertEqual(len(urls), len(set(urls)))

    def test_head_for_urls_get_for_github_and_timeout(self):
        h = Harness()
        h.run()
        methods = {c[1]: c[0] for c in h.calls}
        self.assertEqual(methods["https://example.com/mcp"], "HEAD")
        self.assertEqual(methods["https://api.github.com/repos/BigSimmo/ai-rules"], "GET")
        self.assertTrue(all(c[3] == 10 for c in h.calls))

    def test_token_only_sent_to_api_github(self):
        h = Harness()
        h.run(env={"GITHUB_TOKEN": "tok-secret"})
        self.assertTrue(h.calls)
        for method, url, headers, _ in h.calls:
            auth = {k.lower(): v for k, v in headers.items()}.get("authorization")
            if urlparse(url).hostname == "api.github.com":
                self.assertEqual(auth, "Bearer tok-secret")
            else:
                self.assertIsNone(auth)
                self.assertNotIn("tok-secret", repr(headers))
        self.assertNotIn("tok-secret", repr(h.run(env={"GITHUB_TOKEN": "tok-secret"})))

    def test_no_token_no_header(self):
        h = Harness()
        h.run()
        for call in h.calls:
            self.assertNotIn("authorization", {k.lower() for k in call[2]})

    def test_rate_limit_one_per_second(self):
        h = Harness()
        h.run()
        n = len(h.calls)
        self.assertGreaterEqual(n, 3)
        self.assertEqual(len(h.clock.sleeps), n - 1)
        self.assertTrue(all(abs(s - 1.0) < 1e-9 for s in h.clock.sleeps))

    def test_rate_limit_accounts_for_elapsed_time(self):
        clock = FakeClock()
        def slow_fetch(method, url, headers, timeout):
            clock.now += 0.4
            return 200
        reg = {"agents": [{"id": "a", "source": "https://github.com/BigSimmo/r1/x"},
                          {"id": "b", "source": "https://github.com/BigSimmo/r2/x"}]}
        ec.run(reg, fetch=slow_fetch, sleep=clock.sleep, clock=clock.time, env={})
        self.assertEqual(len(clock.sleeps), 1)
        self.assertAlmostEqual(clock.sleeps[0], 0.6)


if __name__ == "__main__":
    unittest.main()
