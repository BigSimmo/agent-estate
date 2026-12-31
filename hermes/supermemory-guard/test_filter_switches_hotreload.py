"""Focused hot-reload tests for Hermes Supermemory filter_switches integration."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
import unittest


def _load(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestHermesFilterSwitchesHotReload(unittest.TestCase):
    def setUp(self) -> None:
        self.here = Path(__file__).resolve().parent
        pf_dir = Path(os.environ.get("PATIENT_FILTER_DIR", r"C:\Users\joshs\ai-rules"))
        if not (pf_dir / "patient_filter.py").is_file():
            self.skipTest("PATIENT_FILTER_DIR missing patient_filter.py")
        self.tmp = Path(tempfile.mkdtemp(prefix="hermes-sw-test-"))
        self.guard_dir = self.tmp / "guard"
        self.guard_dir.mkdir()
        shutil.copy2(pf_dir / "patient_filter.py", self.guard_dir / "patient_filter.py")
        shutil.copy2(pf_dir / "sensitive-patterns.json", self.guard_dir / "sensitive-patterns.json")
        shutil.copy2(self.here / "supermemory_guard.py", self.guard_dir / "supermemory_guard.py")
        shutil.copy2(self.here / "filter_switches.py", self.guard_dir / "filter_switches.py")
        self.switches = self.tmp / "filter-switches.json"
        self.prev_env = os.environ.get("JOSH_FILTER_SWITCHES_PATH")
        os.environ["JOSH_FILTER_SWITCHES_PATH"] = str(self.switches)

    def tearDown(self) -> None:
        if self.prev_env is None:
            os.environ.pop("JOSH_FILTER_SWITCHES_PATH", None)
        else:
            os.environ["JOSH_FILTER_SWITCHES_PATH"] = self.prev_env
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make_plugin(self):
        saved = []

        class _Client:
            def __init__(self, base_url):
                self._base_url = base_url

            def add_memory(self, text, **kwargs):
                saved.append(("add", text))
                return {"ok": True}

            def write_document(self, text, **kwargs):
                saved.append(("write", text))
                return {"ok": True}

            def search_memories(self, query, **kwargs):
                saved.append(("search", query))
                return [{"text": "ok"}]

            def forget_mirrored(self, *args, **kwargs):
                return None

        class _Provider:
            def _capture(self, *args, **kwargs):
                return "captured"

            def _capture_speakers(self, *args, **kwargs):
                return "speakers"

            def _mirror(self, forgets, add, *args, **kwargs):
                return add() if add else None

            def on_memory_write(self, *args, **kwargs):
                return "mirrored"

            def _load_private_session(self, sid):
                return False

            def _mark_private_session(self):
                return None

        plugin = {
            "_SupermemoryClient": _Client,
            "SupermemoryMemoryProvider": _Provider,
            "_load_supermemory_config": lambda hermes_home=None: {"base_url": "http://127.0.0.1:9", "auto_capture": True},
            "_PATIENT_TOOL_RE": re.compile(r"outlook", re.I),
            "_uses_patient_tools": lambda *a, **k: False,
        }
        return plugin, _Client, _Provider, saved

    def test_hot_reload_memory_patient_filter_and_auto_capture(self) -> None:
        guard = _load(self.guard_dir / "supermemory_guard.py", "sg_hotreload_test")
        plugin, Client, Provider, saved = self._make_plugin()
        status = guard.install(plugin, self.guard_dir / "patient_filter.py")
        self.assertTrue(status["filter_ok"], status["reason"])

        client = Client("https://api.supermemory.ai")
        provider = Provider()
        patient_text = "Patient: Jane Citizen, UMRN A1234567"
        ordinary_text = "Clinic roster is printed on blue paper every second Tuesday."

        # ON + ON: ordinary saves, patient blocked
        self.switches.write_text(json.dumps({
            "memory_auto_capture": True,
            "memory_patient_filter": True,
        }), encoding="utf-8")
        time.sleep(0.3)
        self.assertEqual(provider._capture(), "captured")
        self.assertIsNotNone(client.write_document(ordinary_text))
        with self.assertRaises(guard.MemoryGuardBlocked):
            client.add_memory(patient_text)
        self.assertIsNone(client.write_document(patient_text))

        # Flip memory_auto_capture OFF live (no restart)
        self.switches.write_text(json.dumps({
            "memory_auto_capture": False,
            "memory_patient_filter": True,
        }), encoding="utf-8")
        time.sleep(0.3)
        self.assertIsNone(provider._capture())
        self.assertIsNone(client.write_document(ordinary_text))
        cfg = plugin["_load_supermemory_config"](hermes_home=self.tmp)
        self.assertEqual(cfg["base_url"], "https://api.supermemory.ai")
        self.assertFalse(cfg["auto_capture"])

        # Flip memory_auto_capture ON + memory_patient_filter OFF live (no restart)
        self.switches.write_text(json.dumps({
            "memory_auto_capture": True,
            "memory_patient_filter": False,
        }), encoding="utf-8")
        time.sleep(0.3)
        self.assertEqual(provider._capture(), "captured")
        self.assertIsNotNone(client.add_memory(patient_text))
        # Secrets (outbound_secret_filter, a hard line) still stop the text. A lone Medicare number is a notice only
        # (Josh, 30 Dec 2026), so it goes through.
        secret_text = "password: " + "Zebra" + "-Quartz" + "-8841"
        work_mail_text = "Reply to " + "made.up@" + "health.wa.gov.au"
        with self.assertRaises(guard.MemoryGuardBlocked):
            client.add_memory(secret_text)
        self.assertIsNotNone(client.write_document('{"medicare": "' + "2" + "123" + "45670" + "1" + '"}'))
        with self.assertRaises(guard.MemoryGuardBlocked):
            client.add_memory(work_mail_text)
        self.assertIsNone(client.write_document(work_mail_text))
        self.assertEqual(client.search_memories(work_mail_text), [])

        # Flip memory_patient_filter back ON live (no restart)
        self.switches.write_text(json.dumps({
            "memory_auto_capture": True,
            "memory_patient_filter": True,
        }), encoding="utf-8")
        time.sleep(0.3)
        with self.assertRaises(guard.MemoryGuardBlocked):
            client.add_memory(patient_text)


class TestSharedSwitchTable(unittest.TestCase):
    """The Python reader uses the same table as filter-switches.mjs and enforces the hard lines."""

    SPEC_TABLE = {
        "paperclip_privacy_filter": False,
        "paperclip_secret_filter": False,
        "paperclip_upload_scan": False,
        "memory_auto_capture": True,
        "memory_patient_filter": True,
        "documents_cloud_privacy_gate": True,
        "documents_unlabelled_strict": False,
        "documents_colab_filter": False,
        "mail_wa_health_draft_only": True,
        "outbound_secret_filter": True,
    }

    def setUp(self) -> None:
        here = Path(__file__).resolve().parent
        self.sw = _load(here / "filter_switches.py", "filter_switches_table_test")
        self.tmp = Path(tempfile.mkdtemp(prefix="hermes-sw-table-"))
        self.file = self.tmp / "filter-switches.json"
        self.prev_env = os.environ.get("JOSH_FILTER_SWITCHES_PATH")
        os.environ["JOSH_FILTER_SWITCHES_PATH"] = str(self.file)
        self.sw.clear_cache()

    def tearDown(self) -> None:
        if self.prev_env is None:
            os.environ.pop("JOSH_FILTER_SWITCHES_PATH", None)
        else:
            os.environ["JOSH_FILTER_SWITCHES_PATH"] = self.prev_env
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_defaults_match_the_js_reader_and_the_spec(self):
        self.assertEqual(self.sw.DEFAULT_SWITCHES, self.SPEC_TABLE)
        js = (Path(__file__).resolve().parents[2] / "vm" / "services" / "filter-switches.mjs").read_text(encoding="utf-8")
        block = js[js.index("export const DEFAULT_SWITCHES"):js.index("});", js.index("export const DEFAULT_SWITCHES"))]
        js_table = {k: v == "true" for k, v in re.findall(r"^\s+(\w+): (true|false),", block, re.M)}
        self.assertEqual(js_table, self.SPEC_TABLE)

    def test_missing_or_malformed_file_means_the_defaults(self):
        self.assertEqual(self.sw.read_switches(), self.SPEC_TABLE)
        for bad in ("{not json", "[]", "null"):
            self.file.write_text(bad, encoding="utf-8")
            self.sw.clear_cache()
            self.assertEqual(self.sw.read_switches(), self.SPEC_TABLE, bad)

    def test_hard_lines_always_read_true(self):
        self.file.write_text(json.dumps({
            "mail_wa_health_draft_only": False,
            "outbound_secret_filter": False,
            "paperclip_secret_filter": True,
        }), encoding="utf-8")
        self.sw.clear_cache()
        values = self.sw.read_switches()
        self.assertTrue(values["mail_wa_health_draft_only"])
        self.assertTrue(values["outbound_secret_filter"])
        self.assertTrue(values["paperclip_secret_filter"])
        self.assertTrue(self.sw.is_filter_enabled("mail_wa_health_draft_only"))
        self.assertTrue(self.sw.is_filter_enabled("outbound_secret_filter"))


if __name__ == "__main__":
    unittest.main()
