import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import health

class T(unittest.TestCase):
    def play(self, *steps):
        s, out = {}, []
        for i, (c, t) in enumerate(steps):
            s, l = health.update(s, {"cloudflare": c, "tailscale": t}, i); out.append(l)
        return s, out
    def test_quiet_when_well(self):
        self.assertEqual(self.play((1, 1), (1, 1))[1], [[], []])
    def test_one_miss_is_quiet(self):
        self.assertEqual(self.play((0, 1), (1, 1))[1], [[], []])
    def test_two_misses_alert_once_then_recovery_once(self):
        o = self.play((0, 1), (0, 1), (0, 1), (1, 1), (1, 1))[1]
        self.assertEqual([len(x) for x in o], [0, 1, 0, 1, 0]); self.assertIn("Tailscale is carrying", o[1][0]); self.assertIn("back", o[3][0])
    def test_both_down_is_one_message(self):
        o = self.play((0, 0), (0, 0), (0, 0))[1]
        self.assertEqual([len(x) for x in o], [0, 1, 0]); self.assertIn("Neither", o[1][0])
    def test_second_route_failing_later(self):
        o = self.play((0, 1), (0, 1), (0, 0), (0, 0))[1]
        self.assertEqual([len(x) for x in o], [0, 1, 0, 1]); self.assertIn("Neither", o[3][0])

    def test_probe_default_timeout_and_atomic_write(self):
        import inspect, tempfile
        self.assertEqual(inspect.signature(health.probe).parameters["timeout"].default, 35)
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "health.json")
            health._write_atomic(target, '{"ok":true}')
            with open(target) as f:
                self.assertEqual(f.read(), '{"ok":true}')
            self.assertEqual(os.listdir(tmp), ["health.json"])

if __name__ == "__main__":
    unittest.main()
