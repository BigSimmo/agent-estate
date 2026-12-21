"""Least access (F129): agents hold only the keys their job needs. Synthetic data only."""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import build

CREDS = [{"id": "api-vault-item-aaa", "service": "paperclip"},
         {"id": "api-vault-item-bbb", "service": "railway"},
         {"id": "api-vault-item-ccc"}]


def registry(agents):
    return {"agents": agents, "credentials": CREDS}


class ViewTests(unittest.TestCase):
    def row(self, agent, holdings):
        view = build.least_access_view(registry([dict(agent, id="a1")]), holdings)
        return view, view["agents"][0]

    def test_missing_data_is_unknown(self):
        view, row = self.row({}, {})
        self.assertEqual((row["status"], row["allowed"], row["held"]), ("unknown", "unknown", "unknown"))
        _, row = self.row({"allowedServices": ["paperclip"]}, {})
        self.assertEqual(row["status"], "unknown")
        _, row = self.row({}, {"a1": ["api-vault-item-aaa"]})
        self.assertEqual(row["status"], "unknown")

    def test_extra_held_is_listed(self):
        view, row = self.row({"allowedServices": ["paperclip"]}, {"a1": ["api-vault-item-aaa", "api-vault-item-bbb"]})
        self.assertEqual((row["status"], row["extra"]), ("extra", ["api-vault-item-bbb"]))
        self.assertEqual(view["summary"]["extraKeys"], 1)

    def test_ok_and_unclassified(self):
        _, row = self.row({"allowedServices": ["paperclip"]}, {"a1": ["api-vault-item-aaa", "api-vault-item-ccc"]})
        self.assertEqual((row["status"], row["extra"], row["unclassified"]), ("unclassified", [], ["api-vault-item-ccc"]))
        _, row = self.row({"allowedServices": []}, {"a1": []})
        self.assertEqual(row["status"], "ok")


class LoaderTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        shutil.copytree(build.REGISTRY, self.tmp / "registry")
        self.old = build.REGISTRY
        build.REGISTRY = self.tmp / "registry"
        self.addCleanup(setattr, build, "REGISTRY", self.old)
        self.agent = sorted((build.REGISTRY / "agents").iterdir())[0]
        self.cred = sorted((build.REGISTRY / "credentials").iterdir())[0]

    def edit(self, path, **fields):
        item = build.read_json(path)
        item.update(fields)
        path.write_text(json.dumps(item), encoding="utf-8")

    def test_allowed_services_validated(self):
        self.edit(self.agent, allowedServices=["paperclip", "railway"])
        self.assertTrue(build.load_registry())
        for bad in ("paperclip", ["Paperclip"], ["a", "a"], ["key@example.com"], ["x123456789"], ["https://x"], [1]):
            self.edit(self.agent, allowedServices=bad)
            with self.assertRaises(ValueError, msg=bad):
                build.load_registry()

    def test_credential_service_validated(self):
        self.edit(self.cred, service="railway")
        self.assertTrue(build.load_registry())
        self.edit(self.cred, service="op://vault/item")
        with self.assertRaises(ValueError):
            build.load_registry()

    def test_holdings_validated_and_used(self):
        reg = build.load_registry()
        self.assertEqual(build.load_holdings(reg), {})
        holdings = build.REGISTRY / "holdings"
        holdings.mkdir(exist_ok=True)
        record = {"name": "synthetic", "source": "synthetic test", "holds": [self.cred.stem]}
        (holdings / f"{self.agent.stem}.json").write_text(json.dumps(record), encoding="utf-8")
        self.assertEqual(build.load_holdings(reg), {self.agent.stem: [self.cred.stem]})
        for bad in (dict(record, holds=["api-vault-item-nope"]), dict(record, holds=[self.cred.stem] * 2),
                    dict(record, extra=1), dict(record, holds="x")):
            (holdings / f"{self.agent.stem}.json").write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(ValueError):
                build.load_holdings(reg)
        (holdings / f"{self.agent.stem}.json").unlink()
        (holdings / "not-an-agent.json").write_text(json.dumps(record), encoding="utf-8")
        with self.assertRaises(ValueError):
            build.load_holdings(reg)


class CliTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, str(build.REGISTRY / "build.py"), "least-access", *args],
                              capture_output=True, text=True)

    def test_report_only_by_default_and_strict_passes_when_no_extras(self):
        for args in ((), ("--strict",)):
            result = self.run_cli(*args)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["summary"]["extra"], 0)

    def test_strict_exits_nonzero_on_extra(self):
        with tempfile.TemporaryDirectory() as tmp:
            reg = Path(tmp) / "registry"
            shutil.copytree(build.REGISTRY, reg)
            agent = sorted((reg / "agents").iterdir())[0]
            cred = sorted((reg / "credentials").iterdir())[0]
            for path, fields in ((agent, {"allowedServices": []}), (cred, {"service": "railway"})):
                item = build.read_json(path)
                item.update(fields)
                path.write_text(json.dumps(item), encoding="utf-8")
            (reg / "holdings").mkdir(exist_ok=True)
            (reg / "holdings" / f"{agent.stem}.json").write_text(json.dumps(
                {"name": "synthetic", "source": "synthetic test", "holds": [cred.stem]}), encoding="utf-8")
            cmd = [sys.executable, str(reg / "build.py"), "least-access"]
            report = subprocess.run(cmd, capture_output=True, text=True)
            self.assertEqual(report.returncode, 0, report.stderr)
            self.assertEqual(json.loads(report.stdout)["summary"]["extraKeys"], 1)
            strict = subprocess.run(cmd + ["--strict"], capture_output=True, text=True)
            self.assertEqual(strict.returncode, 1)


if __name__ == "__main__":
    unittest.main()
