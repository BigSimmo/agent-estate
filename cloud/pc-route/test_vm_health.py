import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import vm_health


class T(unittest.TestCase):
    def test_two_misses_alert_once_then_recovery_once(self):
        state, lines = {}, []
        for now, ok in enumerate((True, False, False, False, True, True)):
            state, line = vm_health.update(state, ok, now)
            lines.append(line)
        self.assertEqual([bool(x) for x in lines], [False, False, True, False, True, False])
        self.assertIn("is down", lines[2])
        self.assertIn("is back", lines[4])


if __name__ == "__main__":
    unittest.main()
