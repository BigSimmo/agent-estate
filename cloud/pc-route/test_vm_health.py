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


    def test_greeting_default_limit_and_atomic_write(self):
        import inspect, tempfile
        self.assertEqual(inspect.signature(vm_health.greeting).parameters["limit"].default, 35)
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "vm-health.json")
            vm_health._write_atomic(target, '{"ok":true}')
            with open(target) as f:
                self.assertEqual(f.read(), '{"ok":true}')
            self.assertEqual(os.listdir(tmp), ["vm-health.json"])


if __name__ == "__main__":
    unittest.main()
