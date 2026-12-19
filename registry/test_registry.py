from datetime import date
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import build


class RegistryTests(unittest.TestCase):
    def test_automation_projection_matches_checked_in_artifact(self):
        generated = build.build("automation-register", build.load_registry())
        self.assertEqual(generated, build.read_json(build.ROOT / "docs/automation-register.json"))

    def test_dashboard_keeps_private_labels_out(self):
        registry = build.load_registry()
        dashboard = build.build("dashboard", registry)
        for kind, items in dashboard.items():
            self.assertEqual(
                [item["id"] for item in items],
                [item["id"] for item in registry[kind] if item.get("dashboard", True)],
            )
            for item in items:
                self.assertFalse({"owner", "source", "paperclipId", "checker"} & item.keys())
        self.assertTrue(all("signInMethod" in item and "expiresOn" in item for item in dashboard["connections"]))
        self.assertTrue(all(item["testCadence"] == "daily" for item in dashboard["browser-routes"]))
        self.assertNotIn("wa-health", {item["id"] for item in dashboard["mailboxes"]})

    def test_fingerprints_are_independent_of_checkout_line_endings(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = build.read_json(build.REGISTRY / "rules.json")["files"]
            for name in files:
                (root / name).write_bytes(b"Example\r\nText\r\n")
            windows = build.fingerprints(root)
            for name in files:
                (root / name).write_bytes(b"Example\nText\n")
            self.assertEqual(build.fingerprints(root), windows)
            (root / files[0]).write_bytes(b"Changed\n")
            self.assertNotEqual(build.fingerprints(root), windows)
            with self.assertRaises(FileNotFoundError):
                build.fingerprints(root / "missing")

    def test_credential_alerts_include_fourteen_days_and_keep_stable_keys(self):
        base = {"name": "Example", "owner": "example"}
        records = [
            {**base, "id": "unknown", "expiresOn": None},
            {**base, "id": "later", "expiresOn": "2027-01-03"},
            {**base, "id": "soon", "expiresOn": "2027-01-02"},
            {**base, "id": "past", "expiresOn": "2026-12-18"},
        ]
        alerts = build.credential_alerts(records, date(2026, 12, 19))
        self.assertEqual([item["key"] for item in alerts], [
            "credential-expiry:soon:2027-01-02", "credential-expiry:past:2026-12-18"
        ])
        self.assertEqual(build.credential_alerts(records, date(2026, 12, 20))[1:], alerts)
        self.assertNotIn("credentials", build.build("dashboard", build.load_registry()))

    def test_hub_checks_use_qualified_ids_and_only_export_required_metadata(self):
        item = {"id": "example", "name": "Example", "owner": "example", "expiresOn": "2027-01-02"}
        actual = build.hub_checks({
            "agents": [{"id": "missing"}, {"id": "expected", "expectedVersion": "v1", "name": "Shown elsewhere"}],
            "credentials": [item, {**item, "id": "unknown", "expiresOn": None}],
            "connections": [item],
            "renewals": [{**item, "kind": "card"}],
        })
        self.assertEqual(actual, {
            "agents": [{"id": "expected", "expectedVersion": "v1"}],
            "connections": ["example"],
            "expiries": [
                {"id": "credentials:example", "expiresOn": "2027-01-02"},
                {"id": "connections:example", "expiresOn": "2027-01-02"},
                {"id": "renewals:example", "expiresOn": "2027-01-02"},
            ],
        })

    def test_lifecycle(self):
        records = build.load_registry()
        report = build.lifecycle(records)
        self.assertGreater(report['dryRuns'], 0)
        self.assertGreaterEqual(report['retirements'], 4)
        self.assertEqual(report['invalidKeys'] + report['invalidRetirements'], 0)
        key = records['credentials'][0]
        for field, value in [('owner', 'unknown'), ('renewOn', '2027-02-30'),
                             ('replacementPath', 'untested'), ('renewOn', None)]:
            saved = key[field]
            key[field] = value
            self.assertEqual(build.lifecycle(records)['invalidKeys'], 1)
            key[field] = saved
        records['projects'].extend([{'id': 'old-item'}, {'id': 'x', 'name': 'Legacy'},
                                    {'id': 'y', 'checker': {'status': 'retired'}}])
        self.assertEqual(build.lifecycle(records)['invalidRetirements'], 3)

    def test_cli_writes_utf8_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "output.json"
            subprocess.run([
                sys.executable, str(build.REGISTRY / "build.py"),
                "paperclip", "--output", str(path)
            ], check=True)
            self.assertEqual(build.read_json(path), build.load_registry())


if __name__ == "__main__":
    unittest.main()