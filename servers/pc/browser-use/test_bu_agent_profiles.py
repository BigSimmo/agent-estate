import os, sys, tempfile, unittest, io, contextlib
from pathlib import Path
from unittest import mock
os.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bu_agent_profiles as bap
import bu_session


class Args:
    def __init__(self, **kw):
        self.profile = None; self.agent_id = None; self.dry_run = True
        self.__dict__.update(kw)


class AgentIdTests(unittest.TestCase):
    def test_valid_ids(self):
        for i in ("agent-a", "a", "claude-cli", "x1-y2"):
            self.assertEqual(bap.validate_agent_id(i), i)

    def test_unsafe_ids_refused(self):
        for i in ("", "..", "../x", "a/b", "a\\b", "A", "-a", "a-", "a--b", "a b", "a" * 41, "shared", "default", "ephemeral-clean", None, 5):
            with self.assertRaises(bap.AgentProfileError, msg=repr(i)):
                bap.validate_agent_id(i)


class DecisionTests(unittest.TestCase):
    def test_agent_id_gets_own_cloud_profile(self):
        self.assertEqual(bap.cloud_profile_decision("agent-a", {}), ("agent", "josh-agent-agent-a", "agent-a"))
        self.assertEqual(bap.cloud_profile_decision(None, {"BU_AGENT_ID": "agent-b"})[1], "josh-agent-agent-b")

    def test_two_agents_never_share(self):
        self.assertNotEqual(bap.cloud_profile_name("agent-a"), bap.cloud_profile_name("agent-b"))

    def test_compat_default_on_falls_back_to_shared(self):
        self.assertEqual(bap.cloud_profile_decision(None, {})[:2], ("shared", "josh-shared"))

    def test_compat_off_refuses_missing_id(self):
        for v in ("0", "false", "off"):
            with self.assertRaises(bap.AgentProfileError):
                bap.cloud_profile_decision(None, {"BU_AGENT_PROFILE_COMPAT_SHARED": v})

    def test_bad_id_refused_even_with_compat_on(self):
        with self.assertRaises(bap.AgentProfileError):
            bap.cloud_profile_decision("../evil", {})


class LocalDirTests(unittest.TestCase):
    def test_dir_under_root_per_agent(self):
        with tempfile.TemporaryDirectory() as root:
            a = bap.local_profile_dir("agent-a", root, create=True)
            b = bap.local_profile_dir("agent-b", root, create=True)
            self.assertNotEqual(a, b)
            resolved_root = Path(os.path.normpath(os.path.realpath(root)))
            self.assertEqual(Path(os.path.normpath(a.parent)), resolved_root)
            self.assertTrue(a.is_dir())
            self.assertTrue(Path(os.path.normpath(a)).is_relative_to(resolved_root))

    def test_traversal_refused(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(bap.AgentProfileError):
                bap.local_profile_dir("../x", root)

    def test_symlink_escape_refused(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as outside:
            os.symlink(outside, os.path.join(root, "agent-a"))
            with self.assertRaises(bap.AgentProfileError):
                bap.local_profile_dir("agent-a", root)

    def test_sibling_alias_refused(self):
        with tempfile.TemporaryDirectory() as root:
            os.mkdir(os.path.join(root, "agent-b"))
            os.symlink(os.path.join(root, "agent-b"), os.path.join(root, "agent-a"))
            with self.assertRaises(bap.AgentProfileError):
                bap.local_profile_dir("agent-a", root)
            with self.assertRaises(bap.AgentProfileError):
                bap.local_profile_dir("agent-a", root, create=True)
            self.assertEqual(bap.local_profile_dir("agent-b", root).name, "agent-b")

    def test_users_own_browser_profile_root_refused(self):
        with tempfile.TemporaryDirectory() as base:
            bad = os.path.join(base, "Google", "Chrome", "User Data")
            os.makedirs(bad)
            with self.assertRaises(bap.AgentProfileError):
                bap.local_profile_dir("agent-a", bad)

    def test_relative_root_refused(self):
        with self.assertRaises(bap.AgentProfileError):
            bap.local_profile_dir("agent-a", "relative/dir")

    def test_default_root_from_env(self):
        self.assertEqual(
            Path(os.path.normpath(bap.default_root({"BU_AGENT_PROFILE_ROOT": "/x/y"}))),
            Path(os.path.normpath("/x/y")),
        )


class SessionIntegrationTests(unittest.TestCase):
    def setUp(self):
        p = mock.patch.dict(os.environ, {}, clear=False); p.start(); self.addCleanup(p.stop)
        for k in ("BU_AGENT_ID", "BU_AGENT_PROFILE_COMPAT_SHARED", "BU_PROFILE_ID"):
            os.environ.pop(k, None)

    def test_no_agent_id_keeps_shared_profile(self):
        self.assertEqual(bu_session._profile_id_for(Args()), bu_session.PROFILE_ID)

    def test_agent_id_dry_run_uses_own_profile_without_api(self):
        with mock.patch.object(bu_session, "call", side_effect=AssertionError("no API in dry run")):
            self.assertIn("josh-agent-agent-a", bu_session._profile_id_for(Args(agent_id="agent-a")))

    def test_agent_profile_found_by_name_or_created(self):
        with mock.patch.object(bu_session, "call", return_value={"items": [{"name": "josh-agent-agent-a", "id": "pid-a"}], "pageSize": 100, "totalItems": 1}):
            self.assertEqual(bu_session._profile_id_for(Args(agent_id="agent-a", dry_run=False)), "pid-a")
        calls = []
        def fake(method, path, body=None):
            calls.append((method, path, body))
            return {"items": [], "pageSize": 100, "totalItems": 0} if method == "GET" else {"id": "new-id", "name": body["name"]}
        with mock.patch.object(bu_session, "call", side_effect=fake):
            self.assertEqual(bu_session._profile_id_for(Args(agent_id="agent-b", dry_run=False)), "new-id")
        self.assertEqual(calls[-1][2], {"name": "josh-agent-agent-b"})

    def test_agent_id_with_explicit_profile_refused(self):
        with self.assertRaises(SystemExit):
            bu_session._profile_id_for(Args(agent_id="agent-a", profile="josh-shared"))

    def test_env_agent_id_used(self):
        os.environ["BU_AGENT_ID"] = "agent-c"
        self.assertIn("josh-agent-agent-c", bu_session._profile_id_for(Args()))

    def test_invalid_agent_id_refused(self):
        with self.assertRaises(SystemExit):
            bu_session._profile_id_for(Args(agent_id="../x"))

    def test_compat_off_refuses_unless_ephemeral(self):
        os.environ["BU_AGENT_PROFILE_COMPAT_SHARED"] = "0"
        with self.assertRaises(SystemExit):
            bu_session._profile_id_for(Args())
        with self.assertRaises(SystemExit):
            bu_session._profile_id_for(Args(profile="josh-shared"))
        self.assertEqual(bu_session._profile_id_for(Args(profile="ephemeral-clean")), bu_session.PROFILE_CHOICES["ephemeral-clean"])

    def test_module_stores_no_secret_keywords(self):
        src = open(os.path.join(os.path.dirname(__file__), "bu_agent_profiles.py"), encoding="utf-8").read().lower()
        for bad in ("password =", "cookie =", "api_key", "token ="):
            self.assertNotIn(bad, src)


if __name__ == "__main__":
    unittest.main()
