from datetime import date, datetime, timedelta, timezone
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import build


class RegistryTests(unittest.TestCase):
    def test_agent_browser_field_must_be_a_safe_agent_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = Path(tmp)
            good = {"name": "synthetic-agent", "source": "test", "agentBrowser": "synthetic-agent"}
            (cat / "synthetic-agent.json").write_text(json.dumps(good), encoding="utf-8")
            items = build.load_category("agents", cat)
            self.assertEqual(build.dashboard_item("agents", items[0])["agentBrowser"], "synthetic-agent")
            for bad in ("../x", "Has Space", 5, ""):
                (cat / "synthetic-agent.json").write_text(json.dumps({**good, "agentBrowser": bad}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    build.load_category("agents", cat)

    def test_automation_projection_matches_checked_in_artifact(self):
        generated = build.build("automation-register", build.load_registry())
        self.assertEqual(generated, build.read_json(build.ROOT / "docs/automation-register.json"))

    def test_cloud_mail_has_one_owner_and_no_untested_backup(self):
        boxes = build.build('paperclip', build.load_registry())['mailboxes']
        self.assertTrue(boxes)
        for box in boxes:
            self.assertEqual(box['owner'], 'hermes-cloud')
            self.assertEqual(box['backupCandidate'], 'dot')
            self.assertIsNone(box['backup'])
            date.fromisoformat(box['checkedOn'])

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
        for kind in build.SYSTEM_MAP_KINDS:
            for item in dashboard[kind]:
                self.assertIn(item.get("place"), build.PLACES, f"{kind}/{item['id']} missing/invalid place")
                self.assertIn(item.get("monitoring"), build.MONITORING_MODES, f"{kind}/{item['id']} missing/invalid monitoring")

    def test_place_and_monitoring_validation(self):
        base = {"name": "Synthetic", "source": "test"}
        with tempfile.TemporaryDirectory() as tmp:
            cat = Path(tmp)
            good = {**base, "place": "PC", "monitoring": "on-demand"}
            (cat / "synthetic-agent.json").write_text(json.dumps(good), encoding="utf-8")
            loaded = build.load_category("agents", cat)[0]
            emitted = build.dashboard_item("agents", loaded)
            self.assertEqual(emitted["place"], "PC")
            self.assertEqual(emitted["monitoring"], "on-demand")
            for bad_place in ("Unplaced", "pc", "", 5, None):
                (cat / "synthetic-agent.json").write_text(json.dumps({**good, "place": bad_place}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    build.load_category("agents", cat)
            for bad_mon in ("unknown", "LIVE", "", 5, None):
                (cat / "synthetic-agent.json").write_text(json.dumps({**good, "monitoring": bad_mon}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    build.load_category("agents", cat)

    def test_system_map_registry_hygiene(self):
        registry = build.load_registry()
        for kind in build.SYSTEM_MAP_KINDS:
            for item in registry[kind]:
                self.assertIn(item.get("place"), build.PLACES, f"{kind}/{item['id']}")
                self.assertIn(item.get("monitoring"), build.MONITORING_MODES, f"{kind}/{item['id']}")
        agents = {item["id"]: item for item in registry["agents"]}
        conns = {item["id"]: item for item in registry["connections"]}
        routes = {item["id"]: item for item in registry["browser-routes"]}
        self.assertEqual((agents["gemini-cli"]["place"], agents["gemini-cli"]["monitoring"]), ("PC", "on-demand"))
        self.assertEqual((agents["joshmail"]["place"], agents["joshmail"]["monitoring"]), ("PC", "live"))
        self.assertEqual(agents["grokbot"]["monitoring"], "paused")
        self.assertEqual((agents["summarizer"]["place"], agents["summarizer"]["monitoring"], agents["summarizer"]["status"]), ("PC", "paused", "paused"))
        self.assertEqual(conns["hermes"]["place"], "PC")
        self.assertEqual(conns["external-agents"]["place"], "PC")
        self.assertEqual(conns["search-everywhere"]["place"], "PC")
        self.assertEqual(routes["tool-door"]["place"], "Cloud")
        self.assertNotIn("colab-mcp", conns)
        self.assertTrue((build.REGISTRY / "retired-connections" / "colab-mcp.json").is_file())
        self.assertNotIn("hermes-cloud", conns)
        for paid_id in ("composio", "parallel-search"):
            self.assertEqual(conns[paid_id]["monitoring"], "paid-unprobed")
        self.assertEqual(routes["cloud-browser"]["monitoring"], "paid-unprobed")
        self.assertEqual(conns["onepassword"]["monitoring"], "sensitive")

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

    def test_hub_checks_allowlists_page_fetch_and_excludes_category_d_browser_routes(self):
        item = {"id": "example", "name": "Example", "owner": "example", "expiresOn": "2027-01-02"}
        actual = build.hub_checks({
            "agents": [],
            "credentials": [],
            "connections": [item],
            "renewals": [],
            "browser-routes": [
                {"id": "tool-door", "order": 1, "testCadence": "daily", "monitoring": "live"},
                {"id": "page-fetch", "order": 2, "testCadence": "daily", "monitoring": "live"},
                {"id": "cloud-browser", "order": 3, "testCadence": "daily", "monitoring": "paid-unprobed"},
                {"id": "pc-agent-browser", "order": 4, "testCadence": "daily", "monitoring": "live"},
                {"id": "screen-control", "order": 5, "testCadence": "daily", "monitoring": "passive"},
            ],
        })
        self.assertEqual(actual["connections"], ["example", "page-fetch"])
        self.assertNotIn("cloud-browser", actual["connections"])
        self.assertNotIn("screen-control", actual["connections"])

        live_checks = build.hub_checks(build.load_registry())
        self.assertIn("page-fetch", live_checks["connections"])
        self.assertNotIn("cloud-browser", live_checks["connections"])
        self.assertNotIn("screen-control", live_checks["connections"])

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
            expected = {kind: items for kind, items in build.load_registry().items()
                        if kind not in ("credentials", "renewals") + build.SEPARATE_KINDS}
            output = build.read_json(path)
            self.assertEqual(output, expected)
            self.assertNotIn("credentials", output)
            self.assertNotIn("renewals", output)

    def test_status_view_counts_and_items(self):
        base = {"name": "Example", "source": "test"}
        registry = {
            "agents": [
                {"id": "a1", **base, "expectedVersion": "v1", "checkedOn": "2026-12-10"},
                {"id": "a2", **base},
            ],
            "connections": [
                {"id": "c1", **base, "owner": "own", "expiresOn": "2026-12-25", "checkedOn": "2026-10-01"},
                {"id": "c2", **base, "owner": "own", "expiresOn": "2027-01-10", "checkedOn": "2026-11-20"},
            ],
            "credentials": [
                {"id": "secret-name", **base, "owner": "own", "expiresOn": "2026-12-01"},
                {"id": "cred-two", **base, "owner": "own", "expiresOn": None, "checkedOn": "2026-12-19"},
            ],
            "renewals": [{"id": "r1", **base, "kind": "card", "owner": "own", "expiresOn": "2026-12-19"}],
        }
        status = build.build("status", registry, as_of=date(2026, 12, 20))
        self.assertEqual(status["generatedAt"], "2026-12-20")
        self.assertEqual(status["counts"]["total"], 7)
        self.assertEqual(status["counts"]["expired"], 2)
        self.assertEqual(status["counts"]["expiring14"], 1)
        self.assertEqual(status["counts"]["expiring30"], 2)
        self.assertEqual(status["counts"]["stale"], 4)
        self.assertIn("retired", status["counts"])
        ids = [item["id"] for item in status["items"]]
        self.assertEqual(ids, ["agents:a1", "connections:c1", "connections:c2", "renewals:r1"])
        self.assertEqual(status["items"][0], {
            "id": "agents:a1", "kind": "agents", "owner": None, "expectedVersion": "v1",
            "expiresOn": None, "checkedOn": "2026-12-10", "stale": False,
        })
        self.assertTrue(status["items"][1]["stale"])
        self.assertFalse(status["items"][2]["stale"])
        self.assertNotIn("secret-name", json.dumps(status))
        self.assertNotIn("credentials", json.dumps(status["items"]))
        self.assertEqual(build.build("status", registry, as_of=date(2026, 12, 20)), status)

    def test_status_view_counts_renew_on_without_leaking_credentials(self):
        base = {"name": "Example", "source": "test", "owner": "own", "expiresOn": None}
        registry = {
            "connections": [
                {"id": "c-overdue", **base, "renewOn": "2026-12-19"},
                {"id": "c-today", **base, "renewOn": "2026-12-20"},
                {"id": "c-day14", **base, "renewOn": "2027-01-03"},
                {"id": "c-day15", **base, "renewOn": "2027-01-04"},
                {"id": "c-day30", **base, "renewOn": "2027-01-19"},
                {"id": "c-day31", **base, "renewOn": "2027-01-20"},
                {"id": "c-none", **base, "renewOn": None},
                {"id": "c-absent", **base},
            ],
            "credentials": [
                {"id": "cred-overdue-id", "name": "Secret Overdue Token", "source": "test", "owner": "own", "expiresOn": None, "renewOn": "2026-12-01"},
                {"id": "cred-today-id", "name": "Secret Today Key", "source": "test", "owner": "own", "expiresOn": None, "renewOn": "2026-12-20"},
                {"id": "cred-day14-id", "name": "Secret Day 14 Key", "source": "test", "owner": "own", "expiresOn": None, "renewOn": "2027-01-03"},
                {"id": "cred-day30-id", "name": "Secret Day 30 Key", "source": "test", "owner": "own", "expiresOn": None, "renewOn": "2027-01-19"},
                {"id": "cred-day31-id", "name": "Secret Day 31 Key", "source": "test", "owner": "own", "expiresOn": None, "renewOn": "2027-01-20"},
            ],
            "renewals": [{"id": "r-ignored", "name": "Card", "source": "test", "owner": "own", "expiresOn": None, "renewOn": "2026-12-01"}],
            "agents": [{"id": "a-ignored", "name": "Agent", "source": "test", "renewOn": "2026-12-01"}],
        }
        status = build.build("status", registry, as_of=date(2026, 12, 20))
        self.assertEqual(status["counts"]["renewOverdue"], 2)
        self.assertEqual(status["counts"]["renewDue14"], 4)
        self.assertEqual(status["counts"]["renewDue30"], 7)
        dumped = json.dumps(status)
        for cred in registry["credentials"]:
            self.assertNotIn(cred["id"], dumped)
            self.assertNotIn(cred["name"], dumped)
        self.assertTrue(all(item["kind"] != "credentials" for item in status["items"]))
        self.assertNotIn("credentials", json.dumps(status["items"]))

    def test_committed_status_view_leaks_no_credentials(self):
        path = build.REGISTRY / "views" / "status.json"
        raw = path.read_text(encoding="utf-8")
        stored = json.loads(raw)
        self.assertTrue(all(item["kind"] != "credentials" for item in stored["items"]))
        for cred in build.load_registry()["credentials"]:
            self.assertNotIn(cred["id"], raw)
            self.assertNotIn(cred["name"], raw)

    def test_checked_on_is_allowed_in_every_category(self):
        for kind in build.KINDS:
            if kind in build.OPTIONAL_KINDS or kind in ("mailboxes", "servers"):
                continue
            item = build.load_registry()[kind][0]
            self.assertNotIn("checkedOn", item)
        source = (build.REGISTRY / "build.py").read_text(encoding="utf-8")
        self.assertIn('"checkedOn"', source)

    def test_checked_on_must_be_a_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            old = build.REGISTRY
            try:
                import shutil
                shutil.copytree(old, root / "registry")
                build.REGISTRY = root / "registry"
                path = sorted((build.REGISTRY / "servers").iterdir())[0]
                item = build.read_json(path)
                item["checkedOn"] = "2026-12-01"
                path.write_text(json.dumps(item), encoding="utf-8")
                self.assertEqual(build.load_registry()["servers"][0].get("checkedOn"), "2026-12-01")
                item["checkedOn"] = "yesterday"
                path.write_text(json.dumps(item), encoding="utf-8")
                with self.assertRaises(ValueError):
                    build.load_registry()
            finally:
                build.REGISTRY = old

    def test_committed_status_view_is_current_small_and_deterministic(self):
        path = build.REGISTRY / "views" / "status.json"
        stored = build.read_json(path)
        as_of = date.fromisoformat(stored["generatedAt"])
        expected = build.build("status", build.load_registry(), as_of=as_of)
        self.assertEqual(stored, expected, "registry/views/status.json is out of date")
        content = (json.dumps(expected, indent=2) + "\n").encode("utf-8")
        self.assertEqual(path.read_bytes(), content)
        self.assertLess(len(content), 20 * 1024)
        again = build.build("status", build.load_registry(), as_of=as_of)
        self.assertEqual(json.dumps(again, indent=2).encode(), json.dumps(expected, indent=2).encode())

    def test_status_cli_defaults_to_perth_today(self):
        out = subprocess.run([sys.executable, str(build.REGISTRY / "build.py"), "status"],
                             check=True, capture_output=True, text=True).stdout
        today = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        self.assertEqual(json.loads(out)["generatedAt"], today)

    def test_incidents_fixtures_load_and_view_is_sorted(self):
        items = build.load_category("incidents", build.REGISTRY / "fixtures" / "incidents")
        self.assertEqual([item["id"] for item in items], ["sample-closed", "sample-open"])
        view = build.build("incidents", {"incidents": items})
        self.assertEqual(view, [
            {"id": "sample-open", "owner": "test-owner", "status": "open", "openedOn": "2026-01-01", "closedOn": None},
            {"id": "sample-closed", "owner": "test-owner", "status": "closed", "openedOn": "2026-01-02", "closedOn": "2026-01-03"},
        ])

    def test_incident_validation_failures(self):
        base = {"name": "Synthetic", "source": "test", "owner": "o", "openedOn": "2026-01-01", "status": "open"}
        bad = [
            {k: v for k, v in base.items() if k != "owner"},
            {**base, "owner": " "},
            {**base, "status": "pending"},
            {**base, "status": "closed"},
            {**base, "closedOn": "2026-01-02"},
            {**base, "openedOn": "soon"},
            {**base, "extra": "x"},
        ]
        for index, record in enumerate(bad):
            with tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / "one.json").write_text(json.dumps(record), encoding="utf-8")
                with self.assertRaises(ValueError, msg=str(index)):
                    build.load_category("incidents", Path(tmp))
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "one.json").write_text(json.dumps(base), encoding="utf-8")
            self.assertEqual(len(build.load_category("incidents", Path(tmp))), 1)

    def test_empty_or_missing_incidents_folder_loads_and_leaves_views_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(build.load_category("incidents", Path(tmp)), [])
            self.assertEqual(build.load_category("incidents", Path(tmp) / "missing"), [])
        registry = build.load_registry()
        self.assertEqual(registry["incidents"], [])
        self.assertEqual(build.build("incidents", registry), [])
        as_of = date(2026, 12, 19)
        with_incidents = {**registry, "incidents": build.load_category("incidents", build.REGISTRY / "fixtures" / "incidents")}
        for view in ("status", "dashboard", "paperclip"):
            self.assertEqual(build.build(view, with_incidents, as_of=as_of), build.build(view, registry, as_of=as_of))
            self.assertNotIn("incidents", json.dumps(build.build(view, registry, as_of=as_of)))

    def test_data_map_seed_records_load_and_group_by_privacy_class(self):
        registry = build.load_registry()
        records = registry["data-map"]
        self.assertGreaterEqual(len(records), 10)
        view = build.build("data-map", registry)
        self.assertEqual(list(view), list(build.PRIVACY_CLASSES))
        self.assertEqual(sum(len(rows) for rows in view.values()), len(records))
        self.assertEqual({row["id"] for row in view["patient"]}, {"work-documents"})
        self.assertEqual({row["id"] for row in view["work-mail"]}, {"wa-health-work-mail"})
        for rows in view.values():
            self.assertEqual([row["id"] for row in rows], sorted(row["id"] for row in rows))
        for kind in build.SEPARATE_KINDS:
            for name in ("status", "dashboard", "paperclip"):
                self.assertNotIn(kind, json.dumps(build.build(name, registry, as_of=date(2026, 12, 19))))

    def test_data_map_validation_failures(self):
        base = {"name": "Example", "source": "test", "location": "A place", "infoKind": "docs",
                "privacyClass": "private", "owner": "josh"}
        bad = [
            {**base, "privacyClass": "secret"},
            {key: value for key, value in base.items() if key != "privacyClass"},
            {key: value for key, value in base.items() if key != "owner"},
            {**base, "location": "Folder 1234567"},
            {**base, "name": "someone@example.test"},
            {**base, "infoKind": "ref 12345678901"},
            {**base, "extra": "x"},
        ]
        for index, record in enumerate(bad):
            with tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / "one.json").write_text(json.dumps(record), encoding="utf-8")
                with self.assertRaises(ValueError, msg=str(index)):
                    build.load_category("data-map", Path(tmp))
        with tempfile.TemporaryDirectory() as tmp:
            record = {**base, "location": "Version 12345 of a store"}
            (Path(tmp) / "one.json").write_text(json.dumps(record), encoding="utf-8")
            self.assertEqual(len(build.load_category("data-map", Path(tmp))), 1)

    def test_connection_test_fields_are_optional_strings_and_unknown_keys_fail(self):
        base = {"name": "Example", "source": "test", "owner": "o", "signInMethod": "unknown",
                "expiresOn": None, "clients": ["x"]}
        good = [base, {**base, "testCall": "ping", "version": "1.2"}]
        for index, record in enumerate(good):
            with tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / "one.json").write_text(json.dumps(record), encoding="utf-8")
                self.assertEqual(len(build.load_category("connections", Path(tmp))), 1, index)
        bad = [{**base, "other": "x"}, {**base, "testCall": 5}, {**base, "version": ""}, {**base, "tests": "ping"}]
        for index, record in enumerate(bad):
            with tempfile.TemporaryDirectory() as tmp:
                (Path(tmp) / "one.json").write_text(json.dumps(record), encoding="utf-8")
                with self.assertRaises(ValueError, msg=str(index)):
                    build.load_category("connections", Path(tmp))

    def test_connection_tests_view_lists_every_connection_sorted_with_missing_fields(self):
        registry = {"connections": [
            {"id": "b", "name": "B", "owner": "o", "testCall": "ping", "version": "2"},
            {"id": "a", "name": "A", "owner": "o", "version": "1"},
            {"id": "c", "name": "C", "owner": "o"},
        ]}
        self.assertEqual(build.build("connection-tests", registry), [
            {"id": "a", "owner": "o", "version": "1", "testCall": None, "missing": ["testCall"]},
            {"id": "b", "owner": "o", "version": "2", "testCall": "ping", "missing": []},
            {"id": "c", "owner": "o", "version": None, "testCall": None, "missing": ["version", "testCall"]},
        ])
        real = build.build("connection-tests", build.load_registry())
        self.assertEqual([row["id"] for row in real], sorted(item["id"] for item in build.load_registry()["connections"]))
        self.assertTrue(all(set(row["missing"]) <= {"version", "testCall"} for row in real))

    def test_committed_manual_is_current_deterministic_and_clean(self):
        registry = build.load_registry()
        manual = build.build("manual", registry)
        path = build.REGISTRY / "views" / "manual.md"
        self.assertEqual(path.read_bytes(), manual.encode("utf-8"), "registry/views/manual.md is out of date")
        self.assertEqual(build.build("manual", build.load_registry()), manual)
        self.assertNotIn("://", manual)
        self.assertNotIn("@", manual)
        for item in registry["credentials"] + registry["renewals"]:
            self.assertNotIn(item["name"], manual)
            self.assertNotIn(item["id"], manual)
        self.assertIn(f"{len(registry['credentials'])} recorded.", manual)
        for kind in build.KINDS:
            self.assertIn(f"## {kind}\n", manual)

    def test_manual_table_and_count_only_sections(self):
        registry = {kind: [] for kind in build.KINDS}
        registry["servers"] = [{"id": "s", "name": "A|B", "source": "x"}, {"id": "a", "name": "Alpha", "source": "x",
                               "checkedOn": "2026-12-01"}]
        registry["credentials"] = [{"id": "secret-id", "name": "Secret name", "owner": "o", "expiresOn": None}]
        manual = build.build("manual", registry)
        self.assertIn("| Alpha | - | 2026-12-01 |\n| A\\|B | - | not checked |", manual)
        self.assertIn("## credentials\n\n1 recorded.", manual)
        self.assertNotIn("Secret name", manual)
        self.assertNotIn("secret-id", manual)
        self.assertIn("## incidents\n\nNo records.", manual)

    def test_non_scheduled_and_removed_automations_are_not_expected_in_known_jobs(self):
        with tempfile.TemporaryDirectory() as tmp:
            cat = Path(tmp)
            svc = {
                "name": "ExampleSvc (Windows service)",
                "source": "test",
                "host": "pc",
                "cadence": "Windows service (delayed start)",
                "scheduled": False,
            }
            (cat / "pc-example-svc.json").write_text(json.dumps(svc), encoding="utf-8")
            task = {"name": "ExampleTask", "source": "test", "host": "pc", "cadence": "daily"}
            (cat / "pc-example-task.json").write_text(json.dumps(task), encoding="utf-8")
            removed = {
                "name": "OldTask",
                "source": "test",
                "host": "pc",
                "cadence": "retired",
                "owner": "hermes-local",
                "removeOn": "2026-12-27",
                "deletion": "already-removed",
            }
            (cat / "pc-old-task.json").write_text(json.dumps(removed), encoding="utf-8")
            loaded = build.load_category("automations", cat)
            by_id = {row["labels"][0]: row for row in build.known_jobs(loaded, build.LISTING_HOSTS["pc"])}
            self.assertFalse(by_id["pc-example-svc"]["expected"])
            self.assertFalse(by_id["pc-old-task"]["expected"])
            self.assertTrue(by_id["pc-example-task"]["expected"])
            for bad in ("false", 0, None):
                (cat / "pc-example-svc.json").write_text(json.dumps({**svc, "scheduled": bad}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    build.load_category("automations", cat)

        register = build.build("automation-register", build.load_registry())
        pc_known = {row["labels"][0]: row for row in register["known"]["pc"]}
        self.assertFalse(pc_known["pc-agentsshtunnel-windows-service"]["expected"])
        self.assertFalse(pc_known["pc-hermes-nightly-backup"]["expected"])
        self.assertTrue(pc_known["pc-agentsshtunnel-bootretry"]["expected"])


if __name__ == "__main__":
    unittest.main()
