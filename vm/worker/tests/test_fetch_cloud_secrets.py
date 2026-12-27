"""Exercise fetch-cloud-secrets.sh with a stub op CLI and fake Telegram server. No network."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

WORKER = Path(__file__).resolve().parents[1]
SCRIPT = WORKER / "fetch-cloud-secrets.sh"


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux command-line tools")
class FetchCloudSecretsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dest = self.root / "secrets"
        self.dest.mkdir()
        self.map_file = self.root / "cloud-secrets.map"
        self.token_file = self.root / "op.token"
        self.token_file.write_text("fake-op-token\n")
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.op = self.bin_dir / "op"
        self.op.write_text(
            "#!/bin/bash\n"
            'printf "%s" "${OP_STDERR:-}" >&2\n'
            'if [ "${OP_EXIT:-0}" -ne 0 ]; then exit "$OP_EXIT"; fi\n'
            'printf "%s" "${OP_STDOUT-fresh-secret}"\n'
        )
        self.op.chmod(0o755)
        self.chown = self.bin_dir / "chown"
        self.chown.write_text("#!/bin/sh\nexit 0\n")
        self.chown.chmod(0o755)
        self.install = self.bin_dir / "install"
        self.install.write_text(
            "#!/bin/bash\n"
            'args=()\n'
            'while [ $# -gt 0 ]; do\n'
            '  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac\n'
            'done\n'
            'exec /usr/bin/install "${args[@]}"\n'
        )
        self.install.chmod(0o755)

        self.alerts = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("content-length", "0"))
                test.alerts.append(self.rfile.read(length).decode())
                self.send_response(200)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.notify = self.root / "notify.env"
        self.notify.write_text("PAPERCLIP_NOTIFY_TELEGRAM_TOKEN=made-up-token\nPAPERCLIP_NOTIFY_TELEGRAM_CHAT=42\n")

        self.env = {
            "PATH": f"{self.bin_dir}:{os.environ['PATH']}",
            "CLOUD_SECRETS_MAP": str(self.map_file),
            "OP_SERVICE_ACCOUNT_TOKEN_FILE": str(self.token_file),
            "CLOUD_SECRETS_DIR": str(self.dest),
            "CLOUD_SECRETS_GROUP": str(os.getgid()),
            "CLOUD_SECRETS_OWNER": str(os.getuid()),
            "CLOUD_SECRETS_NOTIFY_ENV": str(self.notify),
            "CLOUD_SECRETS_NOTIFY_API": f"http://127.0.0.1:{server.server_port}",
            "CLOUD_SECRETS_MAX_CACHE_AGE_SEC": "3600",
        }

    def run_fetch(self, **over):
        return subprocess.run(
            ["bash", str(SCRIPT)],
            env={**self.env, **over},
            capture_output=True,
            text=True,
            timeout=15,
        )

    def write_cached(self, name="alpha.key", value="cached-secret", mode=0o400, age_sec=60):
        path = self.dest / name
        if path.exists() or path.is_symlink():
            path.unlink()
        path.write_text(value)
        path.chmod(mode)
        ts = time.time() - age_sec
        os.utime(path, (ts, ts))
        return path, path.stat().st_mtime

    def test_reads_final_line_without_trailing_newline(self):
        self.map_file.write_text("alpha.key op://vault/item/field")
        res = self.run_fetch(OP_STDOUT="fresh-val")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual((self.dest / "alpha.key").read_text(), "fresh-val")
        self.assertEqual((self.dest / "alpha.key").stat().st_mode & 0o777, 0o400)
        self.assertIn("wrote 1 secret file(s)", res.stdout)

    def test_refuses_cache_reuse_on_auth_not_found_and_unknown_errors(self):
        self.map_file.write_text("alpha.key op://vault/item/field\n")
        for label, rc, stderr in [
            ("401 auth", "1", "HTTP 401 unauthorized token-marker-secret"),
            ("403 forbidden", "1", "HTTP 403 forbidden permission denied"),
            ("invalid token", "1", "invalid service account token"),
            ("not found", "1", "isn't an item in vault"),
            ("404", "1", "404 could not find item"),
            ("auth beats 429", "1", "401 unauthorized rate limit 429"),
            ("unknown", "1", "unexpected boom raw-secret-marker"),
        ]:
            with self.subTest(label=label):
                self.write_cached()
                res = self.run_fetch(OP_EXIT=rc, OP_STDERR=stderr)
                self.assertNotEqual(res.returncode, 0)
                self.assertNotIn("token-marker-secret", res.stdout + res.stderr)
                self.assertNotIn("raw-secret-marker", res.stdout + res.stderr)
                self.assertEqual(len(self.alerts), 0)

    def test_reuses_fresh_cached_secret_only_on_transient_errors_and_alerts(self):
        self.map_file.write_text("alpha.key op://vault/item/field\n")
        for label, rc, stderr in [
            ("rate limit 429", "1", "HTTP 429 Too Many Requests: daily limit exceeded"),
            ("network reset", "1", "dial tcp: connection reset by peer"),
            ("timeout", "124", ""),
        ]:
            with self.subTest(label=label):
                self.alerts.clear()
                cached, before_mtime = self.write_cached(age_sec=120)
                res = self.run_fetch(OP_EXIT=rc, OP_STDERR=stderr)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(cached.read_text(), "cached-secret")
                self.assertAlmostEqual(cached.stat().st_mtime, before_mtime, delta=0.01)
                self.assertIn("WARNING: reusing cached alpha.key", res.stderr)
                self.assertEqual(len(self.alerts), 1)
                self.assertIn("alpha.key", self.alerts[0])

    def test_reuses_fresh_cached_secret_when_notify_env_missing_or_unreadable(self):
        self.map_file.write_text("alpha.key op://vault/item/field\n")
        cases = [
            ("missing", str(self.root / "missing-notify.env")),
            ("directory", str(self.root)),
        ]
        if os.geteuid() != 0:
            unreadable = self.root / "unreadable-notify.env"
            unreadable.write_text("PAPERCLIP_NOTIFY_TELEGRAM_TOKEN=made-up-token\nPAPERCLIP_NOTIFY_TELEGRAM_CHAT=42\n")
            unreadable.chmod(0o000)
            self.addCleanup(lambda: unreadable.chmod(0o600))
            cases.append(("unreadable", str(unreadable)))
        for label, notify_path in cases:
            with self.subTest(label=label):
                self.alerts.clear()
                cached, before_mtime = self.write_cached(age_sec=120)
                res = self.run_fetch(
                    OP_EXIT="1",
                    OP_STDERR="HTTP 429 Too Many Requests: rate limit",
                    CLOUD_SECRETS_NOTIFY_ENV=notify_path,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(cached.read_text(), "cached-secret")
                self.assertAlmostEqual(cached.stat().st_mtime, before_mtime, delta=0.01)
                self.assertIn("WARNING: reusing cached alpha.key", res.stderr)
                self.assertEqual(len(self.alerts), 0)

    def test_refuses_stale_bad_mode_or_symlink_cache_even_on_429(self):
        self.map_file.write_text("alpha.key op://vault/item/field\n")
        cached, _ = self.write_cached(age_sec=7200)
        res = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res.returncode, 0)
        cached.unlink()

        self.write_cached(mode=0o644, age_sec=60)
        res = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res.returncode, 0)
        cached.unlink()

        target = self.root / "real.key"
        target.write_text("cached-secret")
        target.chmod(0o400)
        cached.symlink_to(target)
        res = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res.returncode, 0)

    def test_refuses_empty_secret_without_reusing_cache(self):
        self.map_file.write_text("alpha.key op://vault/item/field\n")
        self.write_cached()
        res = self.run_fetch(OP_EXIT="0", OP_STDOUT="")
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("empty secret", res.stderr)


if __name__ == "__main__":
    unittest.main()
