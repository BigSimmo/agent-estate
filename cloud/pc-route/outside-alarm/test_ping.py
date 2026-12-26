import json, os, tempfile, unittest, io, contextlib
import ping

NOW = 1_800_000_000
GOOD = "https://hc-ping.com/11111111-2222-3333-4444-555555555555"


class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.sec = os.path.join(self.d, "s.json")
        self.hp = os.path.join(self.d, "h.json")
        self.sent = []

    def secrets(self, **kw):
        json.dump(kw or {"hermes-cloud": GOOD, "pc": GOOD}, open(self.sec, "w"))

    def health(self, age=60, cf_down=False, ts_down=False):
        e = lambda down: {"misses": 0, "down": down, "checked": NOW - age, "last_ok": NOW - age}
        json.dump({"cloudflare": e(cf_down), "tailscale": e(ts_down)}, open(self.hp, "w"))

    def run_main(self, name, sender=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = ping.main([name], self.sec, self.hp, sender or self.sent.append, NOW)
        return rc, out.getvalue()

    def test_fresh_and_up(self):
        self.secrets(); self.health()
        self.assertEqual(self.run_main("pc"), (0, ""))
        self.assertEqual(self.sent, [GOOD])

    def test_one_route_down_still_pings(self):
        self.secrets(); self.health(cf_down=True)
        self.assertEqual(self.run_main("pc"), (0, ""))
        self.assertEqual(len(self.sent), 1)

    def test_stale(self):
        self.secrets(); self.health(age=13 * 60)
        rc, out = self.run_main("pc")
        self.assertEqual(rc, 1); self.assertEqual(self.sent, []); self.assertIn("stale", out)

    def test_both_down(self):
        self.secrets(); self.health(cf_down=True, ts_down=True)
        rc, out = self.run_main("pc")
        self.assertEqual(rc, 1); self.assertEqual(self.sent, []); self.assertIn("down", out)

    def test_missing_secrets(self):
        self.assertEqual(self.run_main("hermes-cloud"), (0, ""))
        self.assertEqual(self.sent, [])

    def test_bad_url(self):
        self.secrets(**{"hermes-cloud": "https://evil.example/x"})
        rc, out = self.run_main("hermes-cloud")
        self.assertEqual(rc, 1); self.assertEqual(self.sent, []); self.assertNotIn("evil", out)

    def test_network_error_hides_url(self):
        self.secrets()
        def boom(u): raise OSError("failed " + u)
        rc, out = self.run_main("hermes-cloud", boom)
        self.assertEqual(rc, 1); self.assertNotIn("hc-ping", out)

    def test_hermes_cloud_ignores_health(self):
        self.secrets()
        self.assertEqual(self.run_main("hermes-cloud"), (0, ""))
        self.assertEqual(len(self.sent), 1)


class Paperclip(unittest.TestCase):
    def run_it(self, why):
        import contextlib, io, tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".json") as f:
            json.dump({"paperclip-sweeper": GOOD}, f)
            f.flush()
            sent = []
            with contextlib.redirect_stdout(io.StringIO()):
                rc = ping.main(["paperclip-sweeper"], secrets=f.name, sender=sent.append, paperclip=lambda: why)
        return rc, sent

    def test_sent_only_when_paperclip_answers(self):
        self.assertEqual(self.run_it(None), (0, [GOOD]))
        self.assertEqual(self.run_it("down"), (1, []))

    def test_unreachable_is_not_ok(self):
        self.assertIsNotNone(ping.paperclip_ok("http://127.0.0.1:9/none"))


if __name__ == "__main__":
    unittest.main()
