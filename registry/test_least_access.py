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

    def test_vault_attribution_is_not_verified_access(self):
        catalog = registry([{"id": "a1", "allowedServices": []}])
        audit = "1Password agent-vault metadata, 2026-12-19 AWST"
        catalog["credentials"] = [
            dict(CREDS[0], source=audit, owner="a1"),
            dict(CREDS[1], source="renewal assignment", owner="a1"),
            dict(CREDS[2], source=audit, owner="josh"),
        ]
        report = build.least_access_view(catalog, {})
        row = report["agents"][0]
        self.assertEqual(row["vaultAttribution"], [CREDS[0]["id"]])
        self.assertEqual((row["held"], row["status"], row["extra"]), ("unknown", "unknown", []))
        self.assertEqual(report["summary"]["agentsWithHoldings"], 0)
        self.assertEqual(report["summary"]["agentsWithVaultAttribution"], 1)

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
                    dict(record, extra=1), dict(record, holds="x"), dict(record, holds=[{}])):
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

    def test_private_inventory_is_read_only_and_summary_omits_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            catalog = build.load_registry()
            agent = catalog["agents"][0]["id"]
            cred = catalog["credentials"][0]["id"]
            record = folder / f"{agent}.json"
            content = json.dumps({"name": "test", "source": "private-marker", "holds": [cred]})
            record.write_text(content, encoding="utf-8")
            args = ("--holdings-dir", str(folder))
            detail = self.run_cli(*args)
            self.assertEqual(detail.returncode, 0, detail.stderr)
            rows = {row["id"]: row for row in json.loads(detail.stdout)["agents"]}
            self.assertEqual(rows[agent]["held"], [cred])
            self.assertNotIn("private-marker", detail.stdout)
            self.assertEqual(record.read_text(encoding="utf-8"), content)

            summary = self.run_cli(*args, "--summary-only")
            self.assertEqual(summary.returncode, 0, summary.stderr)
            self.assertEqual(set(json.loads(summary.stdout)), {"summary"})
            self.assertEqual(json.loads(summary.stdout)["summary"]["agentsWithHoldings"], 1)
            self.assertNotIn(cred, summary.stdout)

            record.write_text('{"private-marker": null, "private-marker": null}', encoding="utf-8")
            invalid = self.run_cli(*args)
            self.assertEqual(invalid.returncode, 1)
            self.assertEqual(invalid.stdout, "")
            self.assertNotIn("private-marker", invalid.stderr)
            self.assertNotIn(str(folder), invalid.stderr)
            missing = self.run_cli("--holdings-dir", str(folder / "missing"))
            self.assertEqual(missing.returncode, 1)


if __name__ == "__main__":
    unittest.main()
