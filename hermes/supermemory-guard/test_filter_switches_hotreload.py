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

        # Flip memory_patient_filter back ON live (no restart)
        self.switches.write_text(json.dumps({
            "memory_auto_capture": True,
            "memory_patient_filter": True,
        }), encoding="utf-8")
        time.sleep(0.3)
        with self.assertRaises(guard.MemoryGuardBlocked):
            client.add_memory(patient_text)


if __name__ == "__main__":
    unittest.main()
