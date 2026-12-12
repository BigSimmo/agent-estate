"""Offline unit tests for paperclip-notion-sync.py (B8 visibility decoupling & project preservation)."""
from __future__ import annotations

import importlib.util
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

SYNC_PATH = Path(__file__).resolve().parent / "paperclip-notion-sync.py"


def load_sync():
    spec = importlib.util.spec_from_file_location("paperclip_notion_sync_test_mod", str(SYNC_PATH))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _FakeCrosswalkSession:
    def __init__(self, list_response=None, error=None, done_response=None, done_error=None):
        self.list_response = {"open": []} if list_response is None else list_response
        self.error = error
        self.done_response = {"ok": True} if done_response is None else done_response
        self.done_error = done_error
        self.calls = []

    def call(self, tool_name, arguments):
        self.calls.append((tool_name, arguments))
        if self.error is not None and arguments.get("action") == "list":
            raise self.error
        if arguments.get("action") == "list":
            return self.list_response
        if arguments.get("action") == "done":
            if self.done_error is not None:
                raise self.done_error
            return self.done_response
        return {"ok": True}


class PaperclipNotionSyncTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_sync()

    def test_private_visibility_is_decoupled_from_contains_sensitive(self):
        private_issue = {
            "id": "iss-1",
            "identifier": "JOSA-101",
            "title": "Sync backup verification report",
            "description": "Routine engineering task with visibility set to private.",
            "visibility": "private",
        }
        self.assertFalse(self.mod.contains_sensitive(private_issue))

    def test_contains_sensitive_still_blocks_phi_secrets_and_mirror_exclude(self):
        dyn_sk = "sk-" + "live-" + ("x" * 24)
        dyn_pcp = "pcp" + "_secret_token_12345"
        cases = [
            {"title": "WA Health referral note", "description": "", "visibility": "private"},
            {"title": "Patient UMRN check", "description": "", "visibility": "public"},
            {"title": "Rotate API key", "description": f"value={dyn_sk}"},
            {"title": "Token leak", "description": f"token={dyn_pcp}"},
            {"title": "Internal scratch", "description": "no secrets", "labels": [{"name": "mirror_exclude"}]},
            {"title": "Internal scratch", "description": "no secrets", "tags": ["mirror-exclude"]},
            {"title": "Internal scratch", "description": "[mirror_exclude] keep local only"},
            {"title": "Internal scratch", "description": "flag test", "mirrorExclude": True},
        ]
        for issue in cases:
            with self.subTest(title=issue["title"], labels=issue.get("labels"), tags=issue.get("tags")):
                self.assertTrue(self.mod.contains_sensitive(issue))

    def test_map_project_preserves_communication_dot_and_estate_for_agent_ops(self):
        self.assertEqual(
            self.mod.map_project("Agent Ops", issue={"description": "Notion Project: Communication\nDetails..."}),
            "Communication",
        )
        self.assertEqual(
            self.mod.map_project("Agent Ops", issue={"description": "Notion Project: dot\nDetails..."}),
            "dot",
        )
        self.assertEqual(
            self.mod.map_project("Agent Ops", issue={"description": "Notion Project: Estate\nDetails..."}),
            "Estate",
        )
        self.assertEqual(
            self.mod.map_project("Agent Ops", issue={"labels": [{"name": "Communication"}]}),
            "Communication",
        )
        self.assertEqual(
            self.mod.map_project("Agent Ops", issue={"tags": ["dot"]}),
            "dot",
        )
        self.assertEqual(
            self.mod.map_project("Agent Ops", existing_row={"Project": "Communication"}),
            "Communication",
        )
        # Default fallback when no original Notion project tag is present
        self.assertEqual(self.mod.map_project("Agent Ops"), "Estate")
        self.assertEqual(self.mod.map_project("Ward Flow"), "Ward Flow")
        self.assertEqual(self.mod.map_project("PsychSift"), "PsychSift")
        self.assertEqual(self.mod.map_project("Caring Contacts"), "Caring Contacts")

    def test_find_matching_notion_row_matches_preserved_agent_ops_projects(self):
        rows = [
            {
                "url": "https://www.notion.so/11112222333344445555666677778888",
                "Task": "Draft communication policy update",
                "Project": "Communication",
                "Status": "In progress",
                "Source reference": "",
            },
            {
                "url": "https://www.notion.so/aaaabbbbccccddddeeeeffff00001111",
                "Task": "Audit dot dashboard widgets",
                "Project": "dot",
                "Status": "In progress",
                "Source reference": "",
            },
        ]
        by_ref, by_title = self.mod.index_notion_rows(rows)
        comm_issue = {"id": "i1", "identifier": "JOSA-200", "title": "Draft communication policy update"}
        dot_issue = {"id": "i2", "identifier": "JOSA-201", "title": "Audit dot dashboard widgets"}

        matched_comm = self.mod.find_matching_notion_row(comm_issue, "Estate", by_ref, by_title)
        self.assertIsNotNone(matched_comm)
        self.assertEqual(matched_comm["Project"], "Communication")

        matched_dot = self.mod.find_matching_notion_row(dot_issue, "Estate", by_ref, by_title)
        self.assertIsNotNone(matched_dot)
        self.assertEqual(matched_dot["Project"], "dot")

    def test_issue_idle_days(self):
        now = datetime(2026, 12, 1, 12, 0, 0, tzinfo=timezone.utc)
        updated_issue = {
            "createdAt": (now - timedelta(days=10)).isoformat(),
            "updatedAt": (now - timedelta(days=3)).isoformat(),
        }
        self.assertAlmostEqual(self.mod.issue_idle_days(updated_issue, now), 3.0, places=5)

        created_only = {"createdAt": (now - timedelta(days=7)).isoformat()}
        self.assertAlmostEqual(self.mod.issue_idle_days(created_only, now), 7.0, places=5)

        self.assertIsNone(self.mod.issue_idle_days({}, now))
        self.assertIsNone(self.mod.issue_idle_days({"updatedAt": "not-a-date"}, now))

    def test_has_stalled_marker(self):
        marker = self.mod.STALL_MARKER
        self.assertTrue(self.mod.has_stalled_marker({"description": f"Notes\n{marker} (untouched >= 7d)"}, []))
        self.assertTrue(self.mod.has_stalled_marker({"description": "plain"}, [{"body": f"update {marker}"}]))
        self.assertFalse(self.mod.has_stalled_marker({"description": "plain"}, [{"body": "still active"}]))

    def test_flag_stalled_seven_day_branch_and_dry_run(self):
        now = datetime.now(timezone.utc)
        eight_days_ago = (now - timedelta(days=8)).strftime("%Y-%m-%dT%H:%M:%SZ")
        six_days_ago = (now - timedelta(days=6)).strftime("%Y-%m-%dT%H:%M:%SZ")
        ten_days_ago = (now - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ")

        issues = [
            {
                "id": "id-stale",
                "identifier": "JOSA-301",
                "title": "Stale candidate task",
                "description": "",
                "status": "in_progress",
                "statusVersion": 1,
                "blockedBy": [],
                "companyId": "comp-1",
                "projectId": "proj-1",
                "createdAt": ten_days_ago,
                "updatedAt": eight_days_ago,
            },
            {
                "id": "id-fresh",
                "identifier": "JOSA-302",
                "title": "Under 7d task",
                "description": "",
                "status": "todo",
                "statusVersion": 1,
                "blockedBy": [],
                "companyId": "comp-1",
                "projectId": "proj-1",
                "createdAt": ten_days_ago,
                "updatedAt": six_days_ago,
            },
            {
                "id": "id-marked",
                "identifier": "JOSA-303",
                "title": "Already marked task",
                "description": "",
                "status": "in_review",
                "statusVersion": 1,
                "blockedBy": [],
                "companyId": "comp-1",
                "projectId": "proj-1",
                "createdAt": ten_days_ago,
                "updatedAt": ten_days_ago,
            },
            {
                "id": "id-blocked",
                "identifier": "JOSA-304",
                "title": "Already blocked task",
                "description": "",
                "status": "blocked",
                "statusVersion": 1,
                "blockedBy": [],
                "companyId": "comp-1",
                "projectId": "proj-1",
                "createdAt": ten_days_ago,
                "updatedAt": ten_days_ago,
            },
        ]

        requests = []
        issues_by_id = {it["id"]: it for it in issues}

        def fake_pc_req(api_url, api_key, method, path, payload=None):
            requests.append((method, path, payload))
            if method == "GET" and path.endswith("/projects"):
                return {"projects": [{"id": "proj-1", "name": "Agent Ops"}]}
            if method == "GET" and path.endswith("/agents"):
                return {"agents": []}
            if method == "GET" and path == "/cli-auth/me":
                return {
                    "source": "board_key",
                    "userId": "u1",
                    "memberships": [{"companyId": "comp-1", "status": "active", "membershipRole": "owner"}],
                }
            if method == "GET" and path.endswith("/live-runs"):
                return []
            if method == "GET" and path.startswith("/issues/"):
                iid = path.split("/")[-1]
                return dict(issues_by_id[iid])
            if method == "PATCH" and path.startswith("/issues/"):
                iid = path.split("/")[-1]
                return {**issues_by_id[iid], **(payload or {})}
            return {}

        def fake_comments(api_url, api_key, issue_id):
            if issue_id == "id-marked":
                return [{"body": f"{self.mod.STALL_MARKER} (untouched >= 7d)"}]
            return []

        patches = {
            "resolve_paperclip_config": lambda *_a, **_kw: ("http://127.0.0.1:3100", "fake-key", "comp-1"),
            "wait_for_paperclip_ready": lambda *_a, **_kw: None,
            "resolve_company_id": lambda *_a, **_kw: "comp-1",
            "paperclip_request": fake_pc_req,
            "fetch_paperclip_issues": lambda *_a, **_kw: issues,
            "fetch_issue_comments": fake_comments,
            "open_notion_session": lambda: ("tok", "sid"),
            "open_crosswalk_session": lambda: _FakeCrosswalkSession(),
            "query_mirrored_notion_rows": lambda *_a, **_kw: [
                {"url": f"https://www.notion.so/{'a'*32}", "Task": t, "Project": "Estate", "Status": "In progress", "Source reference": ref, "Current verified receipt": f"Paperclip {ident} -> "}
                for ident, t, ref in [
                    ("JOSA-301", "Stale candidate task", "http://127.0.0.1:3100/issues/JOSA-301"),
                    ("JOSA-302", "Under 7d task", "http://127.0.0.1:3100/issues/JOSA-302"),
                    ("JOSA-303", "Already marked task", "http://127.0.0.1:3100/issues/JOSA-303"),
                    ("JOSA-304", "Already blocked task", "http://127.0.0.1:3100/issues/JOSA-304"),
                ]
            ],
        }
        with mock.patch.multiple(self.mod, **patches):
            # Dry-run flags only JOSA-301 without mutating Paperclip
            dry_plan = self.mod.sync(
                dry_run=True,
                min_age_hours=24.0,
                stale_days=7.0,
                env_key="PAPERCLIP_KEY",
                api_url_override=None,
                company_id_override=None,
            )
            self.assertEqual(dry_plan["stalled_flagged"], 1)
            stall_actions = [a for a in dry_plan["actions"] if a.get("op") == "flag_stalled"]
            self.assertEqual(len(stall_actions), 1)
            self.assertEqual(stall_actions[0]["issue"], "JOSA-301")
            self.assertEqual(stall_actions[0]["to_status"], "blocked")
            self.assertFalse(any(m in ("POST", "PATCH") for m, _, _ in requests))

            # Live apply atomically patches status=blocked + unblockDescriptor for JOSA-301 and reconciles JOSA-303 (no separate comment POST)
            requests.clear()
            live_plan = self.mod.sync(
                dry_run=False,
                min_age_hours=24.0,
                stale_days=7.0,
                env_key="PAPERCLIP_KEY",
                api_url_override=None,
                company_id_override=None,
            )
            self.assertEqual(live_plan["stalled_flagged"], 1)
            self.assertEqual(live_plan["stalled_reconciled"], 1)
            self.assertFalse(any(m == "POST" and "/comments" in p for m, p, _ in requests))
            stale_patches = [payload for m, p, payload in requests if m == "PATCH" and p == "/issues/id-stale"]
            self.assertEqual(len(stale_patches), 1)
            self.assertEqual(stale_patches[0].get("status"), "blocked")
            self.assertEqual((stale_patches[0].get("unblockDescriptor") or {}).get("owner"), "board")
            self.assertIn(self.mod.STALL_MARKER, (stale_patches[0].get("unblockDescriptor") or {}).get("action", ""))

            # stale_days <= 0 disables stall flagging
            requests.clear()
            disabled_plan = self.mod.sync(
                dry_run=False,
                min_age_hours=24.0,
                stale_days=0.0,
                env_key="PAPERCLIP_KEY",
                api_url_override=None,
                company_id_override=None,
            )
            self.assertEqual(disabled_plan["stalled_flagged"], 0)

    def test_001_50_unrelated_title_collisions_never_close(self):
        """[001] Completed Notion row with matching title/project but DIFFERENT Source reference never closes unrelated issues."""
        issues = [
            {
                "id": f"id-{i}",
                "identifier": f"JOSA-{400+i}",
                "title": "Shared title",
                "status": "todo",
                "projectId": "proj-1",
                "createdAt": "2026-12-02T00:00:00Z",
                "updatedAt": "2026-12-02T00:00:00Z",
            }
            for i in range(50)
        ]
        notion_rows = [
            {
                "url": f"https://www.notion.so/{i:032x}",
                "Task": "Shared title",
                "Project": "Estate",
                "Status": "Completed",
                "Source reference": f"paperclip:OTHER-{i}",
            }
            for i in range(50)
        ]
        requests = []

        def fake_pc(api_url, api_key, method, path, payload=None):
            requests.append((method, path, payload))
            if path.endswith("/projects"):
                return {"projects": [{"id": "proj-1", "name": "Agent Ops"}]}
            if path.endswith("/agents"):
                return {"agents": []}
            return {}

        with mock.patch.multiple(
            self.mod,
            resolve_paperclip_config=lambda *_a, **_kw: ("http://127.0.0.1:3100", "k", "comp-1"),
            wait_for_paperclip_ready=lambda *_a, **_kw: None,
            resolve_company_id=lambda *_a, **_kw: "comp-1",
            paperclip_request=fake_pc,
            fetch_paperclip_issues=lambda *_a, **_kw: issues,
            open_notion_session=lambda: ("tok", "sid"),
            open_crosswalk_session=lambda: _FakeCrosswalkSession(),
            query_mirrored_notion_rows=lambda *_a, **_kw: notion_rows,
        ):
            plan = self.mod.sync(
                dry_run=False, min_age_hours=24.0, stale_days=0.0,
                env_key="K", api_url_override=None, company_id_override=None,
            )
        self.assertFalse(any(a.get("op") == "close_in_paperclip" for a in plan["actions"]))
        self.assertFalse(any(m == "PATCH" for m, _, _ in requests))

    def test_002_and_f03_conflicting_rows_and_ref_vs_link_quarantined_order_independent(self):
        """[002] + [F03] Conflicting duplicate rows and Source reference vs Source task link mismatches are quarantined regardless of order."""
        row_a = {"url": "https://www.notion.so/11111111111111111111111111111111", "Task": "T", "Project": "Estate", "Status": "Completed", "Source reference": "paperclip:JOSA-10"}
        row_b = {"url": "https://www.notion.so/22222222222222222222222222222222", "Task": "T", "Project": "Estate", "Status": "In progress", "Source reference": "paperclip:JOSA-10"}
        row_c = {"url": "https://www.notion.so/33333333333333333333333333333333", "Task": "M", "Project": "Estate", "Status": "Completed", "Source reference": "paperclip:JOSA-11", "Source task link": "http://127.0.0.1:3100/issues/JOSA-12"}
        a1 = self.mod.analyze_notion_rows([row_a, row_b, row_c])
        a2 = self.mod.analyze_notion_rows([row_c, row_b, row_a])
        for a in (a1, a2):
            _, k10, _ = self.mod.resolve_matching_notion_row({"id": "10", "identifier": "JOSA-10", "title": "T"}, "Estate", a)
            _, k11, _ = self.mod.resolve_matching_notion_row({"id": "11", "identifier": "JOSA-11", "title": "M"}, "Estate", a)
            _, k12, _ = self.mod.resolve_matching_notion_row({"id": "12", "identifier": "JOSA-12", "title": "M"}, "Estate", a)
            self.assertEqual(k10, "conflict")
            self.assertEqual(k11, "conflict")
            self.assertEqual(k12, "conflict")

    def test_013_014_f04_stall_reconcile_comment_error_and_retry_after(self):
        """[013] Comment+PATCH reconciled separately; [F04] comment fetch error defers stall; [014] >5s Retry-After defers."""
        with self.assertRaises(self.mod.RetryAfterDeferredError):
            self.mod._retry_delay_seconds(0, "30")
        self.assertEqual(self.mod._retry_delay_seconds(0, "3"), 3.0)

        now = datetime.now(timezone.utc)
        ten_days_ago = (now - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
        issues = [
            {"id": "id-commented", "identifier": "JOSA-501", "title": "Need patch", "status": "in_progress", "statusVersion": 1, "blockedBy": [], "companyId": "c1", "projectId": "p1", "createdAt": ten_days_ago, "updatedAt": ten_days_ago},
            {"id": "id-err", "identifier": "JOSA-502", "title": "Comment read err", "status": "in_progress", "statusVersion": 1, "blockedBy": [], "companyId": "c1", "projectId": "p1", "createdAt": ten_days_ago, "updatedAt": ten_days_ago},
        ]
        issues_by_id = {it["id"]: it for it in issues}
        reqs = []

        def fake_pc(api_url, api_key, method, path, payload=None):
            reqs.append((method, path, payload))
            if path.endswith("/projects"):
                return {"projects": [{"id": "p1", "name": "Agent Ops"}]}
            if path.endswith("/agents"):
                return {"agents": []}
            if method == "GET" and path == "/cli-auth/me":
                return {
                    "source": "board_key",
                    "userId": "u1",
                    "memberships": [{"companyId": "c1", "status": "active", "membershipRole": "owner"}],
                }
            if method == "GET" and path.endswith("/live-runs"):
                return []
            if method == "GET" and path.startswith("/issues/"):
                iid = path.split("/")[-1]
                return dict(issues_by_id[iid])
            if method == "PATCH" and path.startswith("/issues/"):
                iid = path.split("/")[-1]
                return {**issues_by_id[iid], **(payload or {})}
            return {}

        def fake_comments(api_url, api_key, iid):
            if iid == "id-err":
                raise RuntimeError("timeout")
            return [{"body": f"{self.mod.STALL_MARKER} (untouched >= 7d)", "createdAt": ten_days_ago}]

        with mock.patch.multiple(
            self.mod,
            resolve_paperclip_config=lambda *_a, **_kw: ("http://127.0.0.1:3100", "k", "c1"),
            wait_for_paperclip_ready=lambda *_a, **_kw: None,
            resolve_company_id=lambda *_a, **_kw: "c1",
            paperclip_request=fake_pc,
            fetch_paperclip_issues=lambda *_a, **_kw: issues,
            fetch_issue_comments=fake_comments,
            open_notion_session=lambda: ("t", "s"),
            open_crosswalk_session=lambda: _FakeCrosswalkSession(),
            query_mirrored_notion_rows=lambda *_a, **_kw: [
                {"url": "https://www.notion.so/44444444444444444444444444444444", "Task": "T1", "Project": "Estate", "Status": "In progress", "Source reference": "paperclip:JOSA-501"},
                {"url": "https://www.notion.so/55555555555555555555555555555555", "Task": "T2", "Project": "Estate", "Status": "In progress", "Source reference": "paperclip:JOSA-502"},
            ],
        ):
            plan = self.mod.sync(dry_run=False, min_age_hours=24.0, stale_days=7.0, env_key="K", api_url_override=None, company_id_override=None)
        # JOSA-501 atomically patches status=blocked + unblockDescriptor (no duplicate comment), JOSA-502 does nothing on read failure
        self.assertFalse(any(m == "POST" and p == "/issues/id-commented/comments" for m, p, _ in reqs))
        reconcile_patches = [payload for m, p, payload in reqs if m == "PATCH" and p == "/issues/id-commented"]
        self.assertEqual(len(reconcile_patches), 1)
        self.assertEqual(reconcile_patches[0].get("status"), "blocked")
        self.assertIn(self.mod.STALL_MARKER, (reconcile_patches[0].get("unblockDescriptor") or {}).get("action", ""))
        self.assertEqual(plan["stalled_reconciled"], 1)
        self.assertFalse(any("id-err" in p for _, p, _ in reqs))
        self.assertTrue(any("JOSA-502" in e for e in plan["errors"]))

    def test_stall_defers_without_owner_board_key_or_on_snapshot_drift(self):
        """Atomic stall transition requires owner board_key and matching statusVersion on re-read."""
        now = datetime.now(timezone.utc)
        ten_days_ago = (now - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
        issue = {
            "id": "id-1",
            "identifier": "JOSA-601",
            "title": "Stale task",
            "status": "in_progress",
            "statusVersion": 1,
            "blockedBy": [],
            "companyId": "c1",
            "projectId": "p1",
            "createdAt": ten_days_ago,
            "updatedAt": ten_days_ago,
        }
        reqs = []
        auth_state = {"role": "viewer"}

        def fake_pc(api_url, api_key, method, path, payload=None):
            reqs.append((method, path, payload))
            if path.endswith("/projects"):
                return {"projects": [{"id": "p1", "name": "Agent Ops"}]}
            if path.endswith("/agents"):
                return {"agents": []}
            if method == "GET" and path == "/cli-auth/me":
                return {
                    "source": "board_key",
                    "userId": "u1",
                    "memberships": [{"companyId": "c1", "status": "active", "membershipRole": auth_state["role"]}],
                }
            if method == "GET" and path.endswith("/live-runs"):
                return []
            if method == "GET" and path == "/issues/id-1":
                return {**issue, "statusVersion": 2}
            return {}

        with mock.patch.multiple(
            self.mod,
            resolve_paperclip_config=lambda *_a, **_kw: ("http://127.0.0.1:3100", "k", "c1"),
            wait_for_paperclip_ready=lambda *_a, **_kw: None,
            resolve_company_id=lambda *_a, **_kw: "c1",
            paperclip_request=fake_pc,
            fetch_paperclip_issues=lambda *_a, **_kw: [issue],
            fetch_issue_comments=lambda *_a, **_kw: [],
            open_notion_session=lambda: ("t", "s"),
            open_crosswalk_session=lambda: _FakeCrosswalkSession(),
            query_mirrored_notion_rows=lambda *_a, **_kw: [
                {"url": "https://www.notion.so/66666666666666666666666666666666", "Task": "T6", "Project": "Estate", "Status": "In progress", "Source reference": "paperclip:JOSA-601"},
            ],
        ):
            plan_non_owner = self.mod.sync(dry_run=False, min_age_hours=24.0, stale_days=7.0, env_key="K", api_url_override=None, company_id_override=None)
            self.assertTrue(any("owner board key required" in e for e in plan_non_owner["errors"]))
            self.assertFalse(any(m == "PATCH" for m, _, _ in reqs))

            reqs.clear()
            auth_state["role"] = "owner"
            plan_drift = self.mod.sync(dry_run=False, min_age_hours=24.0, stale_days=7.0, env_key="K", api_url_override=None, company_id_override=None)
            self.assertEqual(plan_drift["stalled_flagged"], 0)
            self.assertFalse(any(m == "PATCH" for m, _, _ in reqs))

    def test_refresh_notion_token_passes_devnull_and_honors_cooldown(self):
        import json
        import os
        import subprocess
        import tempfile
        import time

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tok_path = root / "notion.json"
            fail_path = root / "notion-refresh-fail.json"
            tok_path.write_text(json.dumps({"access_token": "expired", "expires_at": time.time() - 60}), encoding="utf-8")

            calls = []

            def fake_run(cmd, **kwargs):
                calls.append((cmd, kwargs))
                return mock.Mock(returncode=1, stdout="OAuthNonInteractiveError: requires browser authorization", stderr="")

            with mock.patch.object(self.mod, "NOTION_TOKEN_FILE", tok_path), \
                 mock.patch.object(self.mod, "NOTION_REFRESH_FAIL_FILE", fail_path), \
                 mock.patch.object(self.mod.subprocess, "run", side_effect=fake_run):
                self.assertFalse(self.mod.refresh_notion_token())
                self.assertEqual(len(calls), 1)
                self.assertIs(calls[0][1].get("stdin"), subprocess.DEVNULL)
                # Second call while token mtime is unchanged must hit cooldown without spawning subprocess.
                self.assertFalse(self.mod.refresh_notion_token())
                self.assertEqual(len(calls), 1)

                # Updating token file mtime invalidates cooldown.
                new_time = time.time() + 10
                os.utime(tok_path, (new_time, new_time))
                self.assertFalse(self.mod.refresh_notion_token())
                self.assertEqual(len(calls), 2)

    def test_notion_access_token_raises_when_still_expired_after_failed_refresh(self):
        import json
        import tempfile
        import time

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            tok_path = root / "notion.json"
            fail_path = root / "notion-refresh-fail.json"
            tok_path.write_text(json.dumps({"access_token": "expired", "expires_at": time.time() - 60}), encoding="utf-8")

            with mock.patch.object(self.mod, "NOTION_TOKEN_FILE", tok_path), \
                 mock.patch.object(self.mod, "NOTION_REFRESH_FAIL_FILE", fail_path), \
                 mock.patch.object(self.mod, "refresh_notion_token", return_value=False) as refresh_mock:
                with self.assertRaises(RuntimeError):
                    self.mod.notion_access_token()
                self.assertEqual(refresh_mock.call_count, 1)

    def test_open_notion_session_calls_refresh_once_on_401_failure(self):
        import io
        import urllib.error

        err = urllib.error.HTTPError("https://mcp.notion.com/mcp", 401, "Unauthorized", hdrs=None, fp=io.BytesIO(b""))
        with mock.patch.object(self.mod, "notion_access_token", return_value="tok"), \
             mock.patch.object(self.mod, "notion_rpc", side_effect=err), \
             mock.patch.object(self.mod, "refresh_notion_token", return_value=False) as refresh_mock:
            with self.assertRaises(RuntimeError):
                self.mod.open_notion_session()
            self.assertEqual(refresh_mock.call_count, 1)

    def test_notion_access_token_does_not_refresh_when_unexpired(self):
        import json
        import tempfile
        import time

        with tempfile.TemporaryDirectory() as td:
            tok_path = Path(td) / "notion.json"
            tok_path.write_text(
                json.dumps({"access_token": "live-tok", "expires_at": time.time() + 30}),
                encoding="utf-8",
            )
            with mock.patch.object(self.mod, "NOTION_TOKEN_FILE", tok_path), \
                 mock.patch.object(self.mod, "refresh_notion_token") as refresh_mock:
                self.assertEqual(self.mod.notion_access_token(), "live-tok")
                self.assertEqual(refresh_mock.call_count, 0)

    def test_l5_02_auto_close_on_evidence_and_needs_you_guard(self):
        # 1. Linked PR merged + non-author session -> closes with Done + evidence + AWST timestamp
        r_pr = self.mod.evaluate_auto_close_candidate(
            notion_row={"Status": "In progress", "Owner": "Codex", "Needs you": False},
            pr_merged_url="https://github.com/BigSimmo/ai-rules/pull/225",
            author_session="session-author-1",
            closing_session="session-verifier-2",
        )
        self.assertTrue(r_pr["close"])
        self.assertEqual(r_pr["target_status"], "Done")
        self.assertEqual(r_pr["evidence_kind"], "pr_merged")
        self.assertIn("AWST", r_pr["closed_at_awst"])
        self.assertFalse(r_pr["delete"])

        # 2. Crosswalk PASS note + non-author session -> closes with Done + evidence
        r_cw = self.mod.evaluate_auto_close_candidate(
            notion_row={"Status": "In progress", "Owner": "Hermes local", "Needs you": False},
            crosswalk_pass_url="crosswalk://joshagentshq/task/synth-2",
            author_session="session-author-1",
            closing_session="session-verifier-2",
        )
        self.assertTrue(r_cw["close"])
        self.assertEqual(r_cw["evidence_kind"], "crosswalk_pass")

        # 3. "Needs you" row MUST stay open even with merged PR
        r_ny = self.mod.evaluate_auto_close_candidate(
            notion_row={"Status": "Needs you", "Owner": "Josh", "Needs you": True},
            pr_merged_url="https://github.com/BigSimmo/ai-rules/pull/225",
            author_session="session-author-1",
            closing_session="session-verifier-2",
        )
        self.assertFalse(r_ny["close"])
        self.assertEqual(r_ny["reason"], "needs_you_stay_open")

        # 4. Self-close (closing_session == author_session) MUST be refused (Q186 / JOSA-253)
        r_self = self.mod.evaluate_auto_close_candidate(
            notion_row={"Status": "In progress", "Owner": "Codex", "Needs you": False},
            pr_merged_url="https://github.com/BigSimmo/ai-rules/pull/225",
            author_session="session-same-1",
            closing_session="session-same-1",
        )
        self.assertFalse(r_self["close"])
        self.assertEqual(r_self["reason"], "self_close_refused_q186")

    def _run_l5_02_sync(
        self,
        *,
        issues: list[dict],
        notion_rows: list[dict],
        dry_run: bool = False,
        closing_session: str | None = None,
    ) -> tuple[dict, list[tuple[str, dict]]]:
        notion_calls: list[tuple[str, dict]] = []

        def fake_pc(api_url, api_key, method, path, payload=None):
            if path.endswith("/projects"):
                return {"projects": [{"id": "proj-1", "name": "Agent Ops"}]}
            if path.endswith("/agents"):
                return {"agents": []}
            return {}

        def fake_notion_call_tool(tok, sid, req_id, tool_name, arguments):
            notion_calls.append((tool_name, arguments))
            return {"ok": True}

        kwargs = {
            "dry_run": dry_run,
            "min_age_hours": 24.0,
            "stale_days": 0.0,
            "env_key": "PAPERCLIP_KEY",
            "api_url_override": None,
            "company_id_override": None,
        }
        if closing_session is not None:
            kwargs["closing_session"] = closing_session

        with mock.patch.multiple(
            self.mod,
            resolve_paperclip_config=lambda *_a, **_kw: ("http://127.0.0.1:3100", "fake-key", "comp-1"),
            wait_for_paperclip_ready=lambda *_a, **_kw: None,
            resolve_company_id=lambda *_a, **_kw: "comp-1",
            paperclip_request=fake_pc,
            fetch_paperclip_issues=lambda *_a, **_kw: issues,
            open_notion_session=lambda: ("tok", "sid"),
            open_crosswalk_session=lambda: _FakeCrosswalkSession(),
            query_mirrored_notion_rows=lambda *_a, **_kw: notion_rows,
            notion_call_tool=fake_notion_call_tool,
        ):
            plan = self.mod.sync(**kwargs)
        return plan, notion_calls

    def test_l5_02_sync_auto_close_in_notion_dry_run_and_live(self):
        """(1) pc_status=='done' + merged PR URL + distinct session -> auto_close_in_notion sets Status='Done'."""
        issue = {
            "id": "id-701",
            "identifier": "JOSA-701",
            "title": "Wire L5-02 into sync",
            "description": (
                "Completed work.\n"
                "Merged PR: https://github.com/BigSimmo/ai-rules/pull/225\n"
                "Author Session: codex-worker-1\n"
            ),
            "status": "done",
            "projectId": "proj-1",
            "createdAt": "2026-12-01T00:00:00Z",
            "updatedAt": "2026-12-08T00:00:00Z",
        }
        notion_row = {
            "url": "https://www.notion.so/77777777777777777777777777777771",
            "Task": "[JOSA-701] Wire L5-02 into sync",
            "Project": "Estate",
            "Status": "In progress",
            "Owner": "Codex",
            "Source reference": "paperclip:JOSA-701",
            "Current verified receipt": "Paperclip JOSA-701 -> in_progress at 2026-12-07T00:00:00Z",
        }

        dry_plan, dry_calls = self._run_l5_02_sync(issues=[issue], notion_rows=[notion_row], dry_run=True)
        self.assertEqual(dry_calls, [])
        dry_actions = [a for a in dry_plan["actions"] if a.get("op") == "auto_close_in_notion"]
        self.assertEqual(len(dry_actions), 1)
        self.assertEqual(dry_actions[0]["to_status"], "Done")
        self.assertEqual(dry_actions[0]["evidence_kind"], "pr_merged")
        self.assertEqual(dry_actions[0]["evidence_url"], "https://github.com/BigSimmo/ai-rules/pull/225")
        self.assertEqual(dry_actions[0]["closed_by"], "paperclip-notion-sync")
        self.assertIn("AWST", dry_actions[0]["closed_at_awst"])
        self.assertFalse(dry_actions[0]["delete"])

        live_plan, live_calls = self._run_l5_02_sync(issues=[issue], notion_rows=[notion_row], dry_run=False)
        self.assertEqual(live_plan["errors"], [])
        self.assertEqual(len([a for a in live_plan["actions"] if a.get("op") == "auto_close_in_notion"]), 1)
        self.assertEqual(len(live_calls), 1)
        tool_name, args = live_calls[0]
        self.assertEqual(tool_name, "notion-update-page")
        self.assertEqual(args["command"], "update_properties")
        self.assertEqual(args["page_id"], "77777777777777777777777777777771")
        props = args["properties"]
        self.assertEqual(props["Status"], "Done")
        self.assertIn("pr_merged", props["Current verified receipt"])
        self.assertIn("https://github.com/BigSimmo/ai-rules/pull/225", props["Current verified receipt"])
        self.assertIn("paperclip-notion-sync", props["Current verified receipt"])
        self.assertIn("AWST", props["Current verified receipt"])
        self.assertIn("date:Last verified:start", props)

    def test_l5_02_sync_refuses_needs_you_stay_open(self):
        """(2) Needs you row stays open even with merged PR URL and distinct session."""
        issue = {
            "id": "id-702",
            "identifier": "JOSA-702",
            "title": "Waiting on Josh sign-off",
            "description": "",
            "metadata": {
                "pr_merged_url": "https://github.com/BigSimmo/ai-rules/pull/225",
                "author_session": "codex-worker-1",
            },
            "status": "done",
            "projectId": "proj-1",
            "createdAt": "2026-12-01T00:00:00Z",
            "updatedAt": "2026-12-08T00:00:00Z",
        }
        notion_row = {
            "url": "https://www.notion.so/77777777777777777777777777777772",
            "Task": "[JOSA-702] Waiting on Josh sign-off",
            "Project": "Estate",
            "Status": "Needs you",
            "Owner": "Josh",
            "Needs you": True,
            "Source reference": "paperclip:JOSA-702",
            "Current verified receipt": "Paperclip JOSA-702 -> in_review at 2026-12-07T00:00:00Z",
        }

        plan, calls = self._run_l5_02_sync(issues=[issue], notion_rows=[notion_row], dry_run=False)
        self.assertEqual(plan.get("auto_close_skipped"), [{"issue": "JOSA-702", "reason": "needs_you_stay_open"}])
        self.assertFalse(any(a.get("op") == "auto_close_in_notion" for a in plan["actions"]))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "notion-update-page")
        self.assertNotIn("Status", calls[0][1]["properties"])

    def test_l5_02_sync_refuses_missing_evidence(self):
        """(3) Missing verified evidence refuses auto-close and keeps read-only receipt annotation."""
        issue = {
            "id": "id-703",
            "identifier": "JOSA-703",
            "title": "Done without verified evidence",
            "description": "Reviewed https://github.com/BigSimmo/ai-rules/pull/225 in discussion only.",
            "status": "done",
            "projectId": "proj-1",
            "createdAt": "2026-12-01T00:00:00Z",
            "updatedAt": "2026-12-08T00:00:00Z",
        }
        notion_row = {
            "url": "https://www.notion.so/77777777777777777777777777777773",
            "Task": "[JOSA-703] Done without verified evidence",
            "Project": "Estate",
            "Status": "In progress",
            "Owner": "Codex",
            "Source reference": "paperclip:JOSA-703",
            "Current verified receipt": "Paperclip JOSA-703 -> in_progress at 2026-12-07T00:00:00Z",
        }

        plan, calls = self._run_l5_02_sync(issues=[issue], notion_rows=[notion_row], dry_run=False)
        self.assertEqual(plan.get("auto_close_skipped"), [{"issue": "JOSA-703", "reason": "missing_evidence"}])
        self.assertFalse(any(a.get("op") == "auto_close_in_notion" for a in plan["actions"]))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "notion-update-page")
        self.assertNotIn("Status", calls[0][1]["properties"])

    def test_l5_02_sync_refuses_self_close_q186(self):
        """(4) Same author_session == closing_session is refused (self_close_refused_q186)."""
        issue = {
            "id": "id-704",
            "identifier": "JOSA-704",
            "title": "Self-close guard test",
            "description": "",
            "receipts": [
                {
                    "kind": "crosswalk_pass",
                    "url": "crosswalk://joshagentshq/task/synth-704",
                    "author_session": "paperclip-notion-sync",
                }
            ],
            "status": "done",
            "projectId": "proj-1",
            "createdAt": "2026-12-01T00:00:00Z",
            "updatedAt": "2026-12-08T00:00:00Z",
        }
        notion_row = {
            "url": "https://www.notion.so/77777777777777777777777777777774",
            "Task": "[JOSA-704] Self-close guard test",
            "Project": "Estate",
            "Status": "In progress",
            "Owner": "Codex",
            "Source reference": "paperclip:JOSA-704",
            "Current verified receipt": "Paperclip JOSA-704 -> in_progress at 2026-12-07T00:00:00Z",
        }

        plan, calls = self._run_l5_02_sync(issues=[issue], notion_rows=[notion_row], dry_run=False)
        self.assertEqual(plan.get("auto_close_skipped"), [{"issue": "JOSA-704", "reason": "self_close_refused_q186"}])
        self.assertFalse(any(a.get("op") == "auto_close_in_notion" for a in plan["actions"]))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "notion-update-page")
        self.assertNotIn("Status", calls[0][1]["properties"])

    def test_l5_02_sync_skips_already_done_notion_row_without_status_write(self):
        """(5) Already Done Notion row is skipped without duplicate Status writes."""
        issues = [
            {
                "id": "id-705",
                "identifier": "JOSA-705",
                "title": "Already auto-closed row",
                "description": "Merged PR: https://github.com/BigSimmo/ai-rules/pull/225\nAuthor Session: codex-1",
                "status": "done",
                "projectId": "proj-1",
                "createdAt": "2026-12-01T00:00:00Z",
                "updatedAt": "2026-12-08T00:00:00Z",
            },
            {
                "id": "id-706",
                "identifier": "JOSA-706",
                "title": "Already Done legacy receipt row",
                "description": "Merged PR: https://github.com/BigSimmo/ai-rules/pull/226\nAuthor Session: codex-2",
                "status": "done",
                "projectId": "proj-1",
                "createdAt": "2026-12-01T00:00:00Z",
                "updatedAt": "2026-12-08T00:00:00Z",
            },
        ]
        notion_rows = [
            {
                "url": "https://www.notion.so/77777777777777777777777777777775",
                "Task": "[JOSA-705] Already auto-closed row",
                "Project": "Estate",
                "Status": "Done",
                "Owner": "Codex",
                "Source reference": "paperclip:JOSA-705",
                "Current verified receipt": (
                    "Auto-closed from Paperclip JOSA-705 [pr_merged] "
                    "https://github.com/BigSimmo/ai-rules/pull/225 "
                    "(closed_by=paperclip-notion-sync, 2026-12-08 10:00:00 AWST)"
                ),
            },
            {
                "url": "https://www.notion.so/77777777777777777777777777777776",
                "Task": "[JOSA-706] Already Done legacy receipt row",
                "Project": "Estate",
                "Status": "Done",
                "Owner": "Codex",
                "Source reference": "paperclip:JOSA-706",
                "Current verified receipt": "Paperclip JOSA-706 -> in_progress at 2026-12-07T00:00:00Z",
            },
        ]

        plan, calls = self._run_l5_02_sync(issues=issues, notion_rows=notion_rows, dry_run=False)
        self.assertFalse(any(a.get("op") == "auto_close_in_notion" for a in plan["actions"]))
        self.assertNotIn("auto_close_skipped", plan)
        # JOSA-705 produces zero Notion writes; JOSA-706 only annotates receipt without touching Status
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1]["page_id"], "77777777777777777777777777777776")
        self.assertNotIn("Status", calls[0][1]["properties"])

    def test_audit_fixes_owner_completed_stall_marker_and_comment_evidence(self):
        # 1. map_owner returns Unassigned when both agent and user are absent
        self.assertEqual(self.mod.map_owner(None, None), "Unassigned")
        self.assertEqual(self.mod.map_owner(None, "user-1"), "Josh")
        self.assertEqual(self.mod.map_owner("codex", None), "Codex")

        # 2. Both "Done" and "Completed" map to "done" and count as closed
        self.assertEqual(self.mod.map_status_to_paperclip("Done"), "done")
        self.assertEqual(self.mod.map_status_to_paperclip("Completed"), "done")
        self.assertIn("Done", self.mod.CLOSED_NOTION_STATUSES)
        self.assertIn("Completed", self.mod.CLOSED_NOTION_STATUSES)

        # 3. has_stalled_marker_for_episode detects unblockDescriptor.action
        marker = self.mod.STALL_MARKER
        self.assertTrue(
            self.mod.has_stalled_marker_for_episode(
                {"unblockDescriptor": {"owner": "board", "action": f"{marker} (untouched >= 7d)"}},
                [],
            )
        )

        # 4. extract_auto_close_evidence extracts merged PR URL from comments
        ev = self.mod.extract_auto_close_evidence(
            {"description": "Completed work."},
            comments=[{"body": "Merged PR: https://github.com/BigSimmo/ai-rules/pull/225\nAuthor Session: codex-1"}],
        )
        self.assertEqual(ev["pr_merged_url"], "https://github.com/BigSimmo/ai-rules/pull/225")
        self.assertEqual(ev["author_session"], "codex-1")

    def test_crosswalk_a_notion_to_crosswalk_close_back_and_dry_run(self):
        """(A) Closed Notion rows matched strictly via [ledger: <page_id>] close Crosswalk tasks; dry-run skips write."""
        page_done_dashed = "11112222-3333-4444-5555-666677778888"
        page_done_nodash = "11112222333344445555666677778888"
        page_cancelled = "aaaabbbbccccddddeeeeffff00001111"
        page_open = "99998888777766665555444433332222"
        page_missing = "deadbeefcafebabe1234567890abcdef"

        cw_tasks = [
            {
                "id": "cw-done-1",
                "title": f"Implement widget [ledger: {page_done_dashed}]",
                "details": "",
                "status": "open",
                "for": "Hermes",
                "created_at": "2026-12-08T00:00:00Z",
                "updated_at": "2026-12-08T00:00:00Z",
            },
            {
                "id": "cw-cancel-2",
                "title": "Follow-up item",
                "details": f"Linked row: [LEDGER: {page_cancelled}]",
                "status": "open",
                "for": "Codex",
                "created_at": "2026-12-08T00:00:00Z",
                "updated_at": "2026-12-08T00:00:00Z",
            },
            {
                "id": "cw-open-3",
                "title": f"Still active [ledger: {page_open}]",
                "status": "open",
                "for": "Codex",
                "created_at": "2026-12-08T00:00:00Z",
                "updated_at": "2026-12-08T00:00:00Z",
            },
            {
                "id": "cw-missing-4",
                "title": f"Shared Notion Title [ledger: {page_missing}]",
                "status": "open",
                "for": "Codex",
                "created_at": "2026-12-08T00:00:00Z",
                "updated_at": "2026-12-08T00:00:00Z",
            },
        ]

        notion_rows_by_url = {
            f"https://app.notion.com/p/{page_done_nodash}": {
                "url": f"https://app.notion.com/p/{page_done_nodash}",
                "Task": "Implement widget",
                "Status": "Done",
            },
            f"https://app.notion.com/p/{page_cancelled}": {
                "url": f"https://app.notion.com/p/{page_cancelled}",
                "Task": "Follow-up item",
                "Status": "Cancelled",
            },
            f"https://app.notion.com/p/{page_open}": {
                "url": f"https://app.notion.com/p/{page_open}",
                "Task": "Still active",
                "Status": "In progress",
            },
        }
        notion_queries = []

        def fake_notion_call_tool(tok, sid, req_id, tool_name, arguments):
            if tool_name == "notion-query-data-sources":
                data = arguments.get("data") or {}
                params = data.get("params") or []
                notion_queries.append((data.get("query", ""), params))
                if params and params[0] in notion_rows_by_url:
                    return {"results": [notion_rows_by_url[params[0]]]}
                return {"results": []}
            return {"ok": True}

        now = datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)
        dry_sess = _FakeCrosswalkSession(list_response={"open": cw_tasks})
        dry_plan = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}

        with mock.patch.object(self.mod, "notion_call_tool", side_effect=fake_notion_call_tool):
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=[],
                plan=dry_plan,
                dry_run=True,
                min_age_hours=24.0,
                stale_days=7.0,
                now=now,
                today_local="2026-12-09",
                crosswalk_session=dry_sess,
            )

        close_actions = [a for a in dry_plan["actions"] if a.get("op") == "close_crosswalk_from_notion"]
        self.assertEqual([a["crosswalk_id"] for a in close_actions], ["cw-done-1", "cw-cancel-2"])
        self.assertEqual(close_actions[0]["notion_url"], f"https://app.notion.com/p/{page_done_nodash}")
        # Dry-run never writes done to Crosswalk
        self.assertFalse(any(args.get("action") == "done" for _, args in dry_sess.calls))
        queried_urls = [p[0] for _, p in notion_queries if p]
        self.assertIn(f"https://app.notion.com/p/{page_done_nodash}", queried_urls)
        self.assertIn(f"https://app.notion.com/p/{page_cancelled}", queried_urls)

        live_sess = _FakeCrosswalkSession(list_response={"open": cw_tasks})
        live_plan = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
        with mock.patch.object(self.mod, "notion_call_tool", side_effect=fake_notion_call_tool):
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=[],
                plan=live_plan,
                dry_run=False,
                min_age_hours=24.0,
                stale_days=7.0,
                now=now,
                today_local="2026-12-09",
                crosswalk_session=live_sess,
            )

        done_calls = [args for name, args in live_sess.calls if name == "tasks" and args.get("action") == "done"]
        self.assertEqual(len(done_calls), 2)
        self.assertEqual(
            done_calls[0],
            {
                "action": "done",
                "id": "cw-done-1",
                "note": f"Closure synced from Notion dot Task Ledger (https://app.notion.com/p/{page_done_nodash}).",
            },
        )
        self.assertEqual(
            done_calls[1],
            {
                "action": "done",
                "id": "cw-cancel-2",
                "note": f"Closure synced from Notion dot Task Ledger (https://app.notion.com/p/{page_cancelled}).",
            },
        )
        self.assertEqual(live_plan["crosswalk_warnings"], [])

    def test_crosswalk_b_mirror_to_notion_filters_sensitive_dedup_and_dry_run(self):
        """(B) Open Crosswalk tasks >=24h mirror once to Notion Estate unless sensitive, ledger-linked, JOSA-linked, or already mirrored."""
        now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
        old_30h = (now - timedelta(hours=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
        fresh_5h = (now - timedelta(hours=5)).strftime("%Y-%m-%dT%H:%M:%SZ")

        cw_tasks = [
            {
                "id": "cw-mirror-open",
                "title": "Audit Cloudflare worker routes",
                "details": "Verify edge redirects.",
                "status": "open",
                "for": "Hermes",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
            {
                "id": "cw-mirror-blocked",
                "title": "Waiting on DNS change",
                "details": "Blocked on propagation.",
                "status": "blocked",
                "blocked": True,
                "for": "Hermes Cloud",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
            {
                "id": "cw-already-mirrored",
                "title": "Already in Notion",
                "status": "open",
                "for": "Codex",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
            {
                "id": "cw-fresh-skip",
                "title": "Too young to mirror",
                "status": "open",
                "for": "Codex",
                "created_at": fresh_5h,
                "updated_at": fresh_5h,
            },
            {
                "id": "cw-sensitive-phi",
                "title": "Patient UMRN review",
                "details": "WA Health clinic note",
                "status": "open",
                "for": "Codex",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
            {
                "id": "cw-sensitive-exclude",
                "title": "Internal scratch",
                "details": "[mirror_exclude] keep off Notion",
                "status": "open",
                "for": "Codex",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
            {
                "id": "cw-ledger-skip",
                "title": "From Notion [ledger: 1234567890abcdef1234567890abcdef]",
                "status": "open",
                "for": "Codex",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
            {
                "id": "cw-josa-skip",
                "title": "Duplicate of JOSA-901",
                "status": "open",
                "for": "Codex",
                "created_at": old_30h,
                "updated_at": old_30h,
            },
        ]

        query_count = {"crosswalk_like": 0}
        created_pages = []

        def fake_notion_call_tool(tok, sid, req_id, tool_name, arguments):
            if tool_name == "notion-query-data-sources":
                data = arguments.get("data") or {}
                params = data.get("params") or []
                if params == ["crosswalk:%"]:
                    query_count["crosswalk_like"] += 1
                    return {
                        "results": [
                            {
                                "url": "https://app.notion.com/p/aaaa1111bbbb2222cccc3333dddd4444",
                                "Source reference": "crosswalk:joshagentshq/cw-already-mirrored",
                            }
                        ]
                    }
                return {"results": []}
            if tool_name == "notion-create-pages":
                created_pages.append(arguments)
                return {"ok": True}
            return {"ok": True}

        dry_plan = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
        with mock.patch.object(self.mod, "notion_call_tool", side_effect=fake_notion_call_tool):
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=[],
                plan=dry_plan,
                dry_run=True,
                min_age_hours=24.0,
                stale_days=7.0,
                now=now,
                today_local="2026-12-09",
                crosswalk_session=_FakeCrosswalkSession(list_response={"open": cw_tasks}),
            )

        dry_mirrors = [a for a in dry_plan["actions"] if a.get("op") == "mirror_crosswalk_to_notion"]
        self.assertEqual([a["crosswalk_id"] for a in dry_mirrors], ["cw-mirror-open", "cw-mirror-blocked"])
        self.assertEqual(created_pages, [])
        self.assertEqual(query_count["crosswalk_like"], 1)

        query_count["crosswalk_like"] = 0
        live_plan = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
        with mock.patch.object(self.mod, "notion_call_tool", side_effect=fake_notion_call_tool):
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=[],
                plan=live_plan,
                dry_run=False,
                min_age_hours=24.0,
                stale_days=7.0,
                now=now,
                today_local="2026-12-09",
                crosswalk_session=_FakeCrosswalkSession(list_response={"open": cw_tasks}),
            )

        self.assertEqual(query_count["crosswalk_like"], 1)
        self.assertEqual(len(created_pages), 2)
        p1 = created_pages[0]["pages"][0]["properties"]
        self.assertEqual(p1["Project"], "Estate")
        self.assertEqual(p1["Status"], "In progress")
        self.assertEqual(p1["Owner"], "Hermes local")
        self.assertEqual(p1["Source reference"], "crosswalk:joshagentshq/cw-mirror-open")
        self.assertEqual(p1["Source task link"], "https://crosswalk.to/joshagentshq/tasks")
        self.assertEqual(p1["Next action"], "Work Crosswalk task cw-mirror-open")
        self.assertIn("crosswalk", p1["Current verified receipt"].lower())
        self.assertEqual(p1["date:Last verified:start"], "2026-12-09")

        p2 = created_pages[1]["pages"][0]["properties"]
        self.assertEqual(p2["Status"], "Blocked")
        self.assertEqual(p2["Owner"], "Hermes Cloud")
        self.assertEqual(p2["Source reference"], "crosswalk:joshagentshq/cw-mirror-blocked")

    def test_crosswalk_c_duplicates_and_d_stalled_are_report_only(self):
        """(C) Cross-board JOSA-\\d+ duplicates and (D) >7d stalled Crosswalk tasks are reported without auto-closing."""
        now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
        eight_days_ago = (now - timedelta(days=8)).strftime("%Y-%m-%dT%H:%M:%SZ")
        two_days_ago = (now - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ")

        issues = [
            {"id": "pc-1", "identifier": "JOSA-42", "status": "in_progress", "title": "Open issue"},
            {"id": "pc-2", "identifier": "JOSA-99", "status": "done", "title": "Closed issue"},
        ]
        cw_tasks = [
            {
                "id": "cw-dup-1",
                "title": "Fix bridge bug",
                "details": "Tracks Paperclip JOSA-42 and closed JOSA-99",
                "status": "open",
                "for": "Codex",
                "created_at": two_days_ago,
                "updated_at": two_days_ago,
            },
            {
                "id": "cw-stale-1",
                "title": "Long running investigation",
                "details": "",
                "status": "open",
                "for": "Antigravity",
                "created_at": eight_days_ago,
                "updated_at": eight_days_ago,
            },
            {
                "id": "cw-fresh-1",
                "title": "Recent task",
                "status": "open",
                "for": "Dot",
                "created_at": two_days_ago,
                "updated_at": two_days_ago,
            },
        ]

        sess = _FakeCrosswalkSession(list_response={"open": cw_tasks})
        plan = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
        with mock.patch.object(
            self.mod,
            "notion_call_tool",
            return_value={
                "results": [
                    {"Source reference": "crosswalk:joshagentshq/cw-stale-1"},
                    {"Source reference": "crosswalk:joshagentshq/cw-fresh-1"},
                ]
            },
        ):
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=issues,
                plan=plan,
                dry_run=False,
                min_age_hours=24.0,
                stale_days=7.0,
                now=now,
                today_local="2026-12-09",
                crosswalk_session=sess,
            )

        self.assertEqual(len(plan["cross_board_duplicates"]), 1)
        self.assertEqual(plan["cross_board_duplicates"][0]["crosswalk_id"], "cw-dup-1")
        self.assertEqual(plan["cross_board_duplicates"][0]["paperclip_identifier"], "JOSA-42")
        self.assertEqual(len(plan["crosswalk_stalled"]), 1)
        self.assertEqual(plan["crosswalk_stalled"][0]["crosswalk_id"], "cw-stale-1")
        self.assertGreaterEqual(plan["crosswalk_stalled"][0]["idle_days"], 8.0)
        # Never auto-close on silence or duplicate detection
        self.assertFalse(any(args.get("action") == "done" for _, args in sess.calls))

    def test_crosswalk_offline_fallback_and_skip_flag(self):
        """Missing crosswalk_peek.py, Crosswalk errors, and --skip-crosswalk never fail Paperclip <-> Notion sync."""
        import io
        import sys

        issues = [
            {
                "id": "pc-1",
                "identifier": "JOSA-801",
                "title": "Healthy Paperclip task",
                "status": "todo",
                "projectId": "proj-1",
                "createdAt": "2026-12-01T00:00:00Z",
                "updatedAt": "2026-12-08T00:00:00Z",
            }
        ]
        notion_rows = [
            {
                "url": "https://www.notion.so/88888888888888888888888888888881",
                "Task": "[JOSA-801] Healthy Paperclip task",
                "Project": "Estate",
                "Status": "In progress",
                "Source reference": "paperclip:JOSA-801",
                "Current verified receipt": "Paperclip JOSA-801 -> todo at 2026-12-08T00:00:00Z",
            }
        ]

        def fake_pc(api_url, api_key, method, path, payload=None):
            if path.endswith("/projects"):
                return {"projects": [{"id": "proj-1", "name": "Agent Ops"}]}
            if path.endswith("/agents"):
                return {"agents": []}
            return {}

        base_patches = {
            "resolve_paperclip_config": lambda *_a, **_kw: ("http://127.0.0.1:3100", "fake-key", "comp-1"),
            "wait_for_paperclip_ready": lambda *_a, **_kw: None,
            "resolve_company_id": lambda *_a, **_kw: "comp-1",
            "paperclip_request": fake_pc,
            "fetch_paperclip_issues": lambda *_a, **_kw: issues,
            "open_notion_session": lambda: ("tok", "sid"),
            "query_mirrored_notion_rows": lambda *_a, **_kw: notion_rows,
        }

        # 1. Missing crosswalk_peek.py file
        with mock.patch.multiple(self.mod, **base_patches), \
             mock.patch.object(self.mod, "CROSSWALK_PEEK_PATH", Path(r"C:\nonexistent\crosswalk_peek.py")):
            plan_missing = self.mod.sync(
                dry_run=True,
                min_age_hours=24.0,
                stale_days=0.0,
                env_key="PAPERCLIP_KEY",
                api_url_override=None,
                company_id_override=None,
            )
        self.assertEqual(plan_missing["errors"], [])
        self.assertEqual(len(plan_missing["crosswalk_warnings"]), 1)
        self.assertIn("crosswalk_peek.py", plan_missing["crosswalk_warnings"][0])
        self.assertEqual(plan_missing["cross_board_duplicates"], [])
        self.assertEqual(plan_missing["crosswalk_stalled"], [])

        # 2. Crosswalk session raises network/auth error
        with mock.patch.multiple(self.mod, **base_patches):
            plan_err = self.mod.sync(
                dry_run=True,
                min_age_hours=24.0,
                stale_days=0.0,
                env_key="PAPERCLIP_KEY",
                api_url_override=None,
                company_id_override=None,
                crosswalk_session=_FakeCrosswalkSession(error=RuntimeError("Crosswalk offline")),
            )
        self.assertEqual(plan_err["errors"], [])
        self.assertEqual(len(plan_err["crosswalk_warnings"]), 1)
        self.assertIn("Crosswalk offline", plan_err["crosswalk_warnings"][0])

        # 3. CLI --skip-crosswalk skips Crosswalk cleanly
        captured = io.StringIO()
        with mock.patch.multiple(self.mod, **base_patches), \
             mock.patch.object(self.mod, "open_crosswalk_session", side_effect=AssertionError("should not open")), \
             mock.patch.object(sys, "argv", ["paperclip-notion-sync.py", "--dry-run", "--skip-crosswalk"]), \
             mock.patch.object(sys, "stdout", captured):
            rc = self.mod.main()
        self.assertEqual(rc, 0)
        import json
        cli_out = json.loads(captured.getvalue())
        self.assertEqual(cli_out["errors"], [])
        self.assertEqual(cli_out["crosswalk_warnings"], [])
        self.assertEqual(cli_out["cross_board_duplicates"], [])
        self.assertEqual(cli_out["crosswalk_stalled"], [])

    def test_crosswalk_hardening_malformed_list_failed_done_ledger_preference_and_legacy_dedup(self):
        """Regression tests for Crosswalk payload errors, failed done keeping task open, full-32hex ledger preference, legacy dedup, and sync() crash isolation."""
        now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
        ten_days_ago = (now - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
        thirty_hours_ago = (now - timedelta(hours=30)).strftime("%Y-%m-%dT%H:%M:%SZ")

        # 1. Malformed / ok=False list responses emit crosswalk_warnings instead of silent empty return
        for bad_resp in (
            {"ok": False, "text": "forbidden"},
            {"ok": True, "text": "unexpected plain text"},
            {},
        ):
            plan_bad = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=[],
                plan=plan_bad,
                dry_run=True,
                crosswalk_session=_FakeCrosswalkSession(list_response=bad_resp),
            )
            self.assertEqual(len(plan_bad["crosswalk_warnings"]), 1)

        # 2. Failed tasks done (ok=False or exception) records warning, does NOT add close action, and still reports stall/dup
        page_full = "11112222333344445555666677778888"
        cw_fail_done = [
            {
                "id": "cw-fail-close",
                "title": f"Truncated [ledger: {page_full[:16]}",
                "details": f"Full ref [ledger: {page_full}] and JOSA-77",
                "status": "open",
                "for": "Codex",
                "created_at": ten_days_ago,
                "updated_at": ten_days_ago,
            }
        ]
        issues = [{"id": "pc-77", "identifier": "JOSA-77", "status": "todo", "title": "Open PC"}]
        for sess in (
            _FakeCrosswalkSession(list_response={"open": cw_fail_done}, done_response={"ok": False, "error": "forbidden"}),
            _FakeCrosswalkSession(list_response={"open": cw_fail_done}, done_error=RuntimeError("502 bad gateway")),
        ):
            plan_done_fail = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
            with mock.patch.object(
                self.mod,
                "notion_call_tool",
                return_value={"results": [{"url": f"https://app.notion.com/p/{page_full}", "Status": "Done"}]},
            ):
                self.mod.reconcile_crosswalk(
                    notion_tok="tok",
                    notion_sid="sid",
                    issues=issues,
                    plan=plan_done_fail,
                    dry_run=False,
                    now=now,
                    today_local="2026-12-09",
                    crosswalk_session=sess,
                )
            self.assertEqual(len(plan_done_fail["crosswalk_warnings"]), 1)
            self.assertFalse(any(a.get("op") == "close_crosswalk_from_notion" for a in plan_done_fail["actions"]))
            self.assertEqual(len(plan_done_fail["cross_board_duplicates"]), 1)
            self.assertEqual(len(plan_done_fail["crosswalk_stalled"]), 1)

        # 3. Legacy crosswalk:<id> / crosswalk:joshagentshq:<id> dedup + missing created_at skipped even when min_age_hours=0
        cw_mirror_edge = [
            {"id": "legacy1", "title": "Legacy short ref", "status": "open", "for": "Codex", "created_at": thirty_hours_ago},
            {"id": "legacy2", "title": "Legacy colon ref", "status": "open", "for": "Codex", "created_at": thirty_hours_ago},
            {"id": "aekxu3", "title": "Parent task should still mirror", "status": "open", "for": "Codex", "created_at": thirty_hours_ago},
            {"id": "no_ts", "title": "Missing timestamp", "status": "open", "for": "Codex"},
        ]
        created_refs = []

        def fake_notion_mirror(tok, sid, seq, tool_name, arguments):
            if tool_name == "notion-query-data-sources":
                return {
                    "results": [
                        {"url": "https://app.notion.com/p/10000000000000000000000000000001", "Source reference": "crosswalk:legacy1"},
                        {"url": "https://app.notion.com/p/10000000000000000000000000000002", "Source reference": "crosswalk:joshagentshq:legacy2 (parent task aekxu3)"},
                    ]
                }
            if tool_name == "notion-create-pages":
                created_refs.append(arguments["pages"][0]["properties"]["Source reference"])
                return {"ok": True}
            return {"ok": True}

        plan_mirror = {"actions": [], "crosswalk_warnings": [], "cross_board_duplicates": [], "crosswalk_stalled": []}
        with mock.patch.object(self.mod, "notion_call_tool", side_effect=fake_notion_mirror):
            self.mod.reconcile_crosswalk(
                notion_tok="tok",
                notion_sid="sid",
                issues=[],
                plan=plan_mirror,
                dry_run=False,
                min_age_hours=0.0,
                stale_days=7.0,
                now=now,
                today_local="2026-12-09",
                crosswalk_session=_FakeCrosswalkSession(list_response={"open": cw_mirror_edge}),
            )
        self.assertEqual(created_refs, ["crosswalk:joshagentshq/aekxu3"])

        # 4. Unexpected exception inside reconcile_crosswalk never fails Paperclip <-> Notion sync()
        def fake_pc(api_url, api_key, method, path, payload=None):
            if path.endswith("/projects"):
                return {"projects": [{"id": "proj-1", "name": "Agent Ops"}]}
            if path.endswith("/agents"):
                return {"agents": []}
            return {}

        with mock.patch.multiple(
            self.mod,
            resolve_paperclip_config=lambda *_a, **_kw: ("http://127.0.0.1:3100", "fake-key", "comp-1"),
            wait_for_paperclip_ready=lambda *_a, **_kw: None,
            resolve_company_id=lambda *_a, **_kw: "comp-1",
            paperclip_request=fake_pc,
            fetch_paperclip_issues=lambda *_a, **_kw: [],
            open_notion_session=lambda: ("tok", "sid"),
            query_mirrored_notion_rows=lambda *_a, **_kw: [],
            reconcile_crosswalk=mock.Mock(side_effect=RuntimeError("unexpected internal boom")),
        ):
            plan_isolated = self.mod.sync(
                dry_run=True,
                min_age_hours=24.0,
                stale_days=7.0,
                env_key="PAPERCLIP_KEY",
                api_url_override=None,
                company_id_override=None,
            )
        self.assertEqual(plan_isolated["errors"], [])
        self.assertEqual(len(plan_isolated["crosswalk_warnings"]), 1)
        self.assertIn("unexpected internal boom", plan_isolated["crosswalk_warnings"][0])

    def test_sensitive_re_compound_policy_allows_josa197_and_blocks_clinical(self):
        for ok_text in (
            "non-patient scheduling rule",
            "never touch patient/work mail in scripts",
            "exclude patient/clinical data from alerts",
            "avoid identifiable patient records in logs",
        ):
            self.assertIsNone(self.mod.find_sensitive_marker(ok_text), ok_text)
            self.assertFalse(self.mod.contains_sensitive({"title": ok_text, "description": ""}), ok_text)

        self.assertFalse(
            self.mod.contains_sensitive(
                {
                    "identifier": "JOSA-197",
                    "title": "Harden mail guard",
                    "description": "Never touch patient/work mail or non-patient summaries.",
                }
            )
        )

        for bad_text in (
            "Patient John Doe UMRN 12345",
            "wa health inbox sync",
            "HealthWA triage list",
            "no patient UMRN 12345",
            "Medicare number 2123456789",
        ):
            self.assertIsNotNone(self.mod.find_sensitive_marker(bad_text), bad_text)
            self.assertTrue(self.mod.contains_sensitive({"title": bad_text, "description": ""}), bad_text)


if __name__ == "__main__":
    unittest.main()
