import json, os, tempfile, unittest, io, contextlib
import ping

NOW = 1_800_000_000
GOOD = "https://hc-ping.com/11111111-2222-3333-4444-555555555555"


class T(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.d = self._tmp.name
        self.sec = os.path.join(self.d, "s.json")
        self.hp = os.path.join(self.d, "h.json")
        self.sent = []

    def secrets(self, mode=0o600, **kw):
        with open(self.sec, "w") as f:
            json.dump(kw or {"hermes-cloud": GOOD, "pc": GOOD}, f)
        os.chmod(self.sec, mode)

    def health(self, age=60, cf_down=False, ts_down=False, cf_age=None):
        e = lambda down, a: {"misses": 0, "down": down, "checked": NOW - a, "last_ok": NOW - a}
        with open(self.hp, "w") as f:
            json.dump({"cloudflare": e(cf_down, age if cf_age is None else cf_age), "tailscale": e(ts_down, age)}, f)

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

    def test_one_route_stale_withholds_ping(self):
        self.secrets(); self.health(age=60, cf_age=13 * 60)
        rc, out = self.run_main("pc")
        self.assertEqual(rc, 1); self.assertEqual(self.sent, []); self.assertIn("stale", out)

    def test_both_down(self):
        self.secrets(); self.health(cf_down=True, ts_down=True)
        rc, out = self.run_main("pc")
        self.assertEqual(rc, 1); self.assertEqual(self.sent, []); self.assertIn("down", out)

    def test_missing_secrets(self):
        self.assertEqual(self.run_main("hermes-cloud"), (0, ""))
        self.assertEqual(self.sent, [])

    def test_unsafe_secrets_mode_refused(self):
        self.secrets(mode=0o644)
        rc, out = self.run_main("hermes-cloud")
        self.assertEqual(rc, 1); self.assertEqual(self.sent, []); self.assertIn("permissions unsafe", out)

    def test_bad_url(self):
        for bad in (
            "https://evil.example/x",
            "https://hc-ping.com/../evil",
            "https://hc-ping.com/11111111-2222-3333-4444-555555555555?x=1",
            "https://hc-ping.com/not-a-uuid",
        ):
            with self.subTest(bad=bad):
                self.secrets(**{"hermes-cloud": bad})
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


if __name__ == "__main__":
    unittest.main()
