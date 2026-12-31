"""Exercise fetch-cloud-secrets.sh with a stub op CLI and fake Telegram server. No network."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import hashlib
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

    def write_cached(
        self,
        name="alpha.key",
        value="cached-secret",
        mode=0o400,
        age_sec=60,
        ref="op://vault/item/field",
        write_meta=True,
        meta_mode=0o600,
    ):
        path = self.dest / name
        if path.exists() or path.is_symlink():
            path.unlink()
        path.write_text(value)
        path.chmod(mode)
        ts = time.time() - age_sec
        os.utime(path, (ts, ts))
        meta = self.dest / f".{name}.ref.sha256"
        if meta.exists() or meta.is_symlink():
            meta.unlink()
        if write_meta:
            digest = hashlib.sha256(ref.encode("utf-8")).hexdigest()
            meta.write_text(f"{digest}\n")
            meta.chmod(meta_mode)
        return path, path.stat().st_mtime

    def test_reads_final_line_without_trailing_newline(self):
        self.map_file.write_text("alpha.key op://vault/item/field")
        res = self.run_fetch(OP_STDOUT="fresh-val")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual((self.dest / "alpha.key").read_text(), "fresh-val")
        self.assertEqual((self.dest / "alpha.key").stat().st_mode & 0o777, 0o400)
        meta = self.dest / ".alpha.key.ref.sha256"
        self.assertTrue(meta.is_file() and not meta.is_symlink())
        self.assertEqual(meta.stat().st_mode & 0o777, 0o600)
        expected_fp = hashlib.sha256(b"op://vault/item/field").hexdigest()
        self.assertEqual(meta.read_text().strip(), expected_fp)
        self.assertNotIn("fresh-val", meta.read_text())
        self.assertNotIn("op://", meta.read_text())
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

    def test_refuses_cache_reuse_after_map_ref_rotation_or_fingerprint_tampering(self):
        # 1. Populate cache cleanly via real fetch for old ref; same ref reuses cache on transient 429.
        self.map_file.write_text("alpha.key op://vault/item/old-field\n")
        ok = self.run_fetch(OP_STDOUT="old-credential")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        same_ref = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 Too Many Requests: rate limit")
        self.assertEqual(same_ref.returncode, 0, same_ref.stderr)
        self.assertEqual((self.dest / "alpha.key").read_text(), "old-credential")

        # 2. Rotate map entry to a new 1Password ref; transient failures MUST refuse stale credential.
        self.alerts.clear()
        self.map_file.write_text("alpha.key op://vault/item/new-field\n")
        for label, rc, stderr in [
            ("429", "1", "HTTP 429 Too Many Requests: rate limit"),
            ("network", "1", "dial tcp: connection reset by peer"),
            ("timeout", "124", ""),
        ]:
            with self.subTest(rotation_error=label):
                res = self.run_fetch(OP_EXIT=rc, OP_STDERR=stderr)
                self.assertNotEqual(res.returncode, 0)
                self.assertIn("reference changed", res.stderr)
                self.assertEqual(len(self.alerts), 0)

        # 3. Missing fingerprint file refuses reuse even when secret file is fresh & 0400.
        self.map_file.write_text("alpha.key op://vault/item/new-field\n")
        self.write_cached(ref="op://vault/item/new-field", write_meta=False)
        res_missing = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res_missing.returncode, 0)

        # 4. Tampered fingerprint content refuses reuse.
        self.write_cached(ref="op://vault/item/new-field")
        meta = self.dest / ".alpha.key.ref.sha256"
        meta.write_text("0" * 64 + "\n")
        meta.chmod(0o600)
        res_tampered = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res_tampered.returncode, 0)

        # 5. Unsafe permissions on fingerprint file refuse reuse.
        self.write_cached(ref="op://vault/item/new-field", meta_mode=0o644)
        res_bad_mode = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res_bad_mode.returncode, 0)

        # 6. Symlinked fingerprint file pointing to a valid hash refuses reuse.
        self.write_cached(ref="op://vault/item/new-field", write_meta=False)
        fp_target = self.root / "real.sha256"
        fp_target.write_text(hashlib.sha256(b"op://vault/item/new-field").hexdigest() + "\n")
        fp_target.chmod(0o600)
        meta.symlink_to(fp_target)
        res_symlink = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 rate limit")
        self.assertNotEqual(res_symlink.returncode, 0)

    def test_refuses_empty_secret_without_reusing_cache(self):
        self.map_file.write_text("alpha.key op://vault/item/field\n")
        self.write_cached()
        res = self.run_fetch(OP_EXIT="0", OP_STDOUT="")
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("empty secret", res.stderr)
        self.assertFalse((self.dest / "alpha.key").exists())
        self.assertFalse((self.dest / ".alpha.key.ref.sha256").exists())

    def test_definitive_failures_invalidate_cache_blocking_subsequent_transient_reuse(self):
        self.map_file.write_text(
            "alpha.key op://vault/item/alpha\n"
            "beta.key op://vault/item/beta\n"
        )
        # 1. Auth/revoked failure invalidates all mapped caches so a subsequent transient 429/network/timeout fails closed.
        for label, rc, stderr in [
            ("401 unauthorized", "1", "HTTP 401 unauthorized token-marker-secret"),
            ("revoked token", "1", "service account token revoked"),
            ("invalid token", "1", "invalid token"),
            ("access denied", "1", "[ERROR] access denied to vault"),
            ("token expired", "1", "[ERROR] token expired: sign in again"),
        ]:
            with self.subTest(auth_case=label):
                self.alerts.clear()
                ok = self.run_fetch(OP_STDOUT="live-secret")
                self.assertEqual(ok.returncode, 0, ok.stderr)
                # Sanity check: transient error works before definitive failure.
                transient_before = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 Too Many Requests: rate limit")
                self.assertEqual(transient_before.returncode, 0, transient_before.stderr)

                self.alerts.clear()
                definitive = self.run_fetch(OP_EXIT=rc, OP_STDERR=stderr)
                self.assertNotEqual(definitive.returncode, 0)
                self.assertNotIn("token-marker-secret", definitive.stdout + definitive.stderr)
                for secret_name in ("alpha.key", "beta.key"):
                    self.assertFalse((self.dest / secret_name).exists(), f"{secret_name} should be invalidated")
                    self.assertFalse((self.dest / f".{secret_name}.ref.sha256").exists(), f".{secret_name}.ref.sha256 should be invalidated")

                # Consecutive transient errors MUST fail closed instead of resurrecting the revoked secret.
                for t_label, t_rc, t_err in [
                    ("429", "1", "HTTP 429 Too Many Requests: rate limit"),
                    ("network", "1", "dial tcp: connection reset by peer"),
                    ("timeout", "124", ""),
                ]:
                    res = self.run_fetch(OP_EXIT=t_rc, OP_STDERR=t_err)
                    self.assertNotEqual(res.returncode, 0, f"{label} -> {t_label} resurrected cache")
                self.assertEqual(len(self.alerts), 0)

        # 2. Item-level definitive and non-transient errors (incl. op CLI v2 wordings) invalidate cache + fingerprint.
        self.map_file.write_text("alpha.key op://vault/item/alpha\n")
        for label, rc, stdout, stderr in [
            ("404 not found", "1", "", "404 could not find item"),
            ("missing item", "1", "", "isn't an item in vault"),
            ("op v2 isn't a vault", "1", "", '[ERROR] "AgentVault" isn\'t a vault'),
            ("op v2 isn't a field", "1", "", '[ERROR] "api_key" isn\'t a field in item "Worker"'),
            ("op v2 invalid secret reference", "1", "", "[ERROR] invalid secret reference: op://vault/item/alpha"),
            ("op v2 could not resolve", "1", "", "[ERROR] could not resolve secret reference"),
            ("403 forbidden", "1", "", "HTTP 403 forbidden permission denied"),
            ("invalid ref", "1", "", "invalid reference format"),
            ("unknown non-transient", "1", "", "[ERROR] unexpected permanent schema mismatch"),
            ("empty secret", "0", "", ""),
        ]:
            with self.subTest(item_case=label):
                self.alerts.clear()
                ok = self.run_fetch(OP_STDOUT="live-secret")
                self.assertEqual(ok.returncode, 0, ok.stderr)
                definitive = self.run_fetch(OP_EXIT=rc, OP_STDOUT=stdout, OP_STDERR=stderr)
                self.assertNotEqual(definitive.returncode, 0)
                self.assertFalse((self.dest / "alpha.key").exists())
                self.assertFalse((self.dest / ".alpha.key.ref.sha256").exists())
                after = self.run_fetch(OP_EXIT="1", OP_STDERR="HTTP 429 Too Many Requests: rate limit")
                self.assertNotEqual(after.returncode, 0)
                self.assertEqual(len(self.alerts), 0)

        # 3. Regression: bare numeric request IDs and alphanumeric tokens containing 401/403/404/429/502/503/504 are not misclassified,
        # and an invalid non-op:// reference invalidates any existing cache for that target before exiting.
        for bad_err in [
            "unknown upstream failure request id 15032 trace 503-abc",
            "unknown failure error 503abc",
            "response503xyz",
        ]:
            with self.subTest(non_transient_err=bad_err):
                self.alerts.clear()
                ok = self.run_fetch(OP_STDOUT="live-secret")
                self.assertEqual(ok.returncode, 0, ok.stderr)
                non_transient_req_id = self.run_fetch(OP_EXIT="1", OP_STDERR=bad_err)
                self.assertNotEqual(non_transient_req_id.returncode, 0)
                self.assertFalse((self.dest / "alpha.key").exists())
                self.assertFalse((self.dest / ".alpha.key.ref.sha256").exists())
                self.assertEqual(len(self.alerts), 0)

        ok = self.run_fetch(OP_STDOUT="live-secret")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.map_file.write_text("alpha.key not-an-op-ref\n")
        bad_ref = self.run_fetch(OP_EXIT="0", OP_STDOUT="unused")
        self.assertNotEqual(bad_ref.returncode, 0)
        self.assertFalse((self.dest / "alpha.key").exists())
        self.assertFalse((self.dest / ".alpha.key.ref.sha256").exists())


if __name__ == "__main__":
    unittest.main()
