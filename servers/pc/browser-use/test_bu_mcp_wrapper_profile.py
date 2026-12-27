import os, subprocess, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))

# The wrapper reads BU_AGENT_ID at import, so each case runs in a fresh interpreter.
CODE = """
import sys
sys.path.insert(0, %r)
import bu_mcp_wrapper as w
calls = []
ns = {"start_remote_daemon": lambda name="remote", profileName=None, **kw: calls.append((profileName, kw.get("profileId")))}
exec(w.PATCH_CELL, ns)
f = ns["start_remote_daemon"]
for kw in ARGS:
    # Simulate a separate wrapper-authorised start for each profile case.
    ns["_bu_wrap_allow_start"] = True
    try:
        f("x", **kw)
        print("ok", calls[-1])
    except RuntimeError as e:
        print("refused")
    assert not ns["_bu_wrap_allow_start"]
"""


def run(env_extra, args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("BU_")}
    env.update(env_extra)
    env["BU_TEST_NO_SIDE_EFFECTS"] = "1"
    code = "ARGS = %r\n" % (args,) + CODE % HERE
    out = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=60)
    out.check_returncode()
    return out.stdout.split("\n")[:-1], out.stderr


class WrapperProfileTests(unittest.TestCase):
    def test_agent_id_rejects_other_profile_name_and_id(self):
        lines, err = run({"BU_AGENT_ID": "agent-a"}, [
            {"profileName": "josh-shared"}, {"profileId": "p-123"},
            {"profileName": "josh-agent-agent-b"}, {}, {"profileName": "josh-agent-agent-a"}])
        self.assertEqual(lines[:3], ["refused"] * 3, err)
        self.assertEqual(lines[3], "ok ('josh-agent-agent-a', None)")
        self.assertEqual(lines[4], "ok ('josh-agent-agent-a', None)")

    def test_no_agent_id_unchanged(self):
        lines, err = run({}, [{"profileName": "other"}, {"profileId": "p-1"}, {}])
        self.assertEqual(lines[0], "ok ('other', None)", err)
        self.assertEqual(lines[1], "ok (None, 'p-1')")
        self.assertEqual(lines[2], "ok ('josh-shared', None)")


if __name__ == "__main__":
    unittest.main()
