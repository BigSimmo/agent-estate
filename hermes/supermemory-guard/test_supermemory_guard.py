#!/usr/bin/env python3
"""Made-up data and a stand-in plugin only: no network, no Supermemory, no Hermes.

  PATIENT_FILTER_DIR=<folder with ai-rules patient_filter.py and sensitive-patterns.json> \
      python -B hermes/supermemory-guard/test_supermemory_guard.py
"""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
FILTER_DIR = Path(os.environ["PATIENT_FILTER_DIR"]).resolve()

NAME = "Jane " + "Citizen"
NUMBER = "A" + "76" + "54321"
CARD = "2" + "123" + "45670" + "1"
TFN = "123" + " 456 " + "782"
SECRET = "password: " + "Walrus" + "-Teapot" + "-5513"
CLEAN = "Josh prefers the morning summary at half past seven."

# Same shape as the parts of the real plugin that the guard touches.
PLUGIN = '''\
from pathlib import Path
import json


def _as_bool(value, default):
    return value if isinstance(value, bool) else default


def _load_supermemory_config(hermes_home=None):
    config = {"auto_capture": True, "auto_recall": True}
    if hermes_home is not None:
        config.update(json.loads((Path(hermes_home) / "supermemory.json").read_text()))
    return config


class _SupermemoryClient:
    def __init__(self):
        self.sent = []

    def add_memory(self, content, metadata=None, *, entity_context="", namespace=None, dreaming="", doc_id=""):
        self.sent.append(("add", content, metadata, entity_context))
        return {"id": "made-up"}

    def write_document(self, doc_id, content, metadata, *, entity_context="", dreaming="", namespace=None):
        self.sent.append(("write", content, metadata, entity_context))

    def search_memories(self, query, *, limit=5, namespace=None):
        self.sent.append(("search", query))
        return [{"id": "made-up"}]

    def forget_by_query(self, query):
        return self.search_memories(query, limit=5)

    def read_document(self, doc_id):
        self.sent.append(("read", doc_id))
        return {"content": CLEAN}

    def forget_memory(self, memory_id, *, namespace=None):
        self.sent.append(("forget", memory_id))


CLEAN = "stored"


def make_provider():
    return _load_supermemory_config()
'''


def nested(depth, value):
    for _ in range(depth):
        value = {"o": json.dumps(value)}
    return json.dumps(value)


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


apply = load(HERE / "apply.py", "guard_apply")


class Guarded(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.plugin, self.guard = self.root / "plugin", self.root / "guard"
        self.plugin.mkdir()
        self.guard.mkdir()
        self.target = self.plugin / "__init__.py"
        self.target.write_text(PLUGIN, encoding="utf-8", newline="")
        shutil.copy(HERE / "supermemory_guard.py", self.guard)
        for name in ("patient_filter.py", "sensitive-patterns.json"):
            shutil.copy(FILTER_DIR / name, self.guard)

    def run_apply(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            return apply.main(list(args)), out.getvalue().strip()

    def install(self):
        code, _ = self.run_apply("apply", "--plugin", str(self.plugin), "--guard", str(self.guard),
                                 "--backup", str(self.root / "backup"))
        self.assertEqual(code, 0)

    def loaded(self):
        return load(self.target, "stand_in_plugin")

    def switch(self, value):
        (self.guard / "autosave.json").write_text(json.dumps(value), encoding="utf-8")

    def config(self, plugin, **values):
        (self.root / "supermemory.json").write_text(json.dumps(values), encoding="utf-8")
        return plugin._load_supermemory_config(self.root)

    def assert_all_refused(self, plugin, client, value):
        with self.assertRaises(RuntimeError) as caught:
            client.add_memory(value)
        self.assertNotIn(value, str(caught.exception))
        self.assertIsNone(client.write_document("doc", value, {}))
        self.assertEqual(client.search_memories(value), [])
        for call in (client.forget_by_query, client.read_document, client.forget_memory):
            with self.assertRaises(RuntimeError) as caught:
                call(value)
            self.assertNotIn(value, str(caught.exception))
        self.assertEqual(client.sent, [])


class WorkingFilter(Guarded):
    def setUp(self):
        super().setUp()
        self.install()
        self.module = self.loaded()
        self.client = self.module._SupermemoryClient()

    def test_ordinary_text_is_sent_unchanged(self):
        self.assertTrue(self.module.MEMORY_GUARD_STATUS["filter_ok"])
        self.assertEqual(self.client.add_memory(CLEAN, {"type": "note"}, entity_context="ctx"), {"id": "made-up"})
        self.client.write_document("doc", CLEAN, {"session_id": "20261222_190112_ab12"})
        self.assertEqual(self.client.search_memories(CLEAN), [{"id": "made-up"}])
        self.assertEqual(self.client.sent, [("add", CLEAN, {"type": "note"}, "ctx"),
                                            ("write", CLEAN, {"session_id": "20261222_190112_ab12"}, ""),
                                            ("search", CLEAN)])

    def test_flagged_text_is_never_sent(self):
        for label, value in {
            "name and hospital number": f"Seen today: {NAME}, UMRN {NUMBER}, for review.",
            "Medicare in JSON": json.dumps({"medicareNumber": CARD}),
            "Medicare in escaped JSON": json.dumps({"tool": json.dumps({"medicare": CARD})}),
            "tax file number in JSON": json.dumps({"tfn": TFN}),
            "tax file number in prose": f"TFN: {TFN}",
            "password": SECRET,
            "tax file number split by a control character": TFN.join(["TFN: ", ""]).replace(" 4", "\x01 4"),
            "password label split by an invisible character": SECRET.replace("word", "\ufeffword"),
            "full-width digits": "TFN: " + "".join(chr(ord(c) + 0xFEE0) if c.isdigit() else c for c in TFN),
            "Medicare in JSON four deep": nested(4, {"medicareNumber": CARD}),
            "tax file number in JSON five deep": nested(5, {"tfn": TFN}),
            "password in JSON four deep": nested(4, {"password": SECRET.split(": ")[1]}),
            "labelled number on its own line, three deep": nested(3, f"Seen today.\nMRN: {NUMBER[1:]}"),
            "hospital number with no name": f"The number is {NUMBER}.",
            "labelled number in a list, as JSON text": json.dumps({"umrn": [int(NUMBER[1:])]}),
            "labelled number in brackets": f"MRN ({NUMBER[1:]})",
            "labelled hospital number with no name": f"MRN {NUMBER[1:]}",
            "name far from the number": f"Patient: {NAME} is here. " + CLEAN * 10 + f" UMRN {NUMBER}",
            "one bad turn in a long session": "\n\n".join([CLEAN] * 200 + [f"{NAME} MRN {NUMBER}"] + [CLEAN] * 200),
        }.items():
            with self.subTest(label):
                self.assert_all_refused(self.module, self.client, value)

    def test_metadata_and_context_are_checked_with_the_text(self):
        with self.assertRaises(RuntimeError):
            self.client.add_memory(CLEAN, {"medicare": CARD})
        with self.assertRaises(RuntimeError):
            self.client.add_memory(CLEAN, entity_context=f"{NAME} UMRN {NUMBER}")
        for metadata in ({"patient_name": NAME, "umrn": NUMBER}, {f"{NAME} UMRN {NUMBER}": True}, {"a": [{f"TFN: {TFN}": 1}]},
                         {"umrn": int(NUMBER[1:])}, {"umrn": [int(NUMBER[1:])]}, {"umrn": [["x", NUMBER[1:]]]}, {"medicare": float(CARD)}, {"pass\u200bword": SECRET.split(": ")[1]}):
            self.client.write_document("doc", CLEAN, metadata=metadata)
        self.client.write_document(f"{NAME} UMRN {NUMBER}", CLEAN, {})
        self.assertEqual(self.client.sent, [])

    def test_ordinary_technical_text_passes(self):
        for value in ("Commit A1234567b and build 20261222 passed; the URN list has 12 items.",
                      "id 3f2504e0-4f89-11d3-9a0c-0305e82c3301, then return 1234567 rows.",
                      json.dumps({"path": "C:\\\\new\\\\table", "ok": True, "n": 3, "none": None}),
                      nested(4, {"note": CLEAN})):
            with self.subTest(value[:20]):
                self.assertEqual(self.client.add_memory(value), {"id": "made-up"})
        self.assertEqual(self.client.read_document("doc_1"), {"content": "stored"})

    def test_logs_do_not_hold_the_text(self):
        with self.assertLogs("supermemory_guard", "WARNING") as logs:
            self.client.write_document("doc", f"{NAME} UMRN {NUMBER}", {})
            self.client.search_memories(f"{NAME} UMRN {NUMBER}")
        joined = " ".join(logs.output)
        self.assertNotIn(NAME, joined)
        self.assertNotIn(NUMBER, joined)

    def test_saving_needs_the_guards_own_switch(self):
        self.assertFalse(self.module._load_supermemory_config()["auto_capture"])
        self.assertFalse(self.config(self.module, auto_capture=True)["auto_capture"])
        for value in ({}, [], {"autoCapture": False}, {"autoCapture": "true"}):
            self.switch(value)
            self.assertFalse(self.config(self.module, auto_capture=True)["auto_capture"])
        self.switch({"autoCapture": True})
        on = self.config(self.module, auto_capture=False)
        self.assertTrue(on["auto_capture"])
        self.assertTrue(on["auto_recall"])

    def test_filter_error_during_a_call_refuses(self):
        guard = load(self.guard / "supermemory_guard.py", "guard_under_test")
        blocked, reason = guard.load_check(self.guard / "patient_filter.py")
        self.assertEqual(reason, "")

        class Unreadable(dict):
            def items(self):
                raise ValueError("made-up failure")

            values = __iter__ = keys = items

        self.assertTrue(blocked(Unreadable(a=1)))


class BrokenFilter(Guarded):
    def check_everything_refused(self):
        self.install()
        with self.assertLogs("supermemory_guard", "ERROR"):
            plugin = self.loaded()
        self.assertFalse(plugin.MEMORY_GUARD_STATUS["filter_ok"])
        self.assert_all_refused(plugin, plugin._SupermemoryClient(), CLEAN)
        self.switch({"autoCapture": True})
        self.assertFalse(self.config(plugin, auto_capture=True)["auto_capture"])

    def test_missing_after_install(self):
        self.install()
        (self.guard / "patient_filter.py").unlink()
        with self.assertLogs("supermemory_guard", "ERROR"):
            plugin = self.loaded()
        self.assert_all_refused(plugin, plugin._SupermemoryClient(), CLEAN)
        self.switch({"autoCapture": True})
        self.assertFalse(self.config(plugin, auto_capture=True)["auto_capture"])

    def test_broken_code(self):
        (self.guard / "patient_filter.py").write_text("def broken(:\n", encoding="utf-8")
        self.check_everything_refused()

    def test_broken_patterns(self):
        (self.guard / "sensitive-patterns.json").write_text("{}", encoding="utf-8")
        self.check_everything_refused()

    def test_filter_that_lets_everything_through(self):
        (self.guard / "patient_filter.py").write_text(
            "CORE_FILTER_TIER = 'x'\n"
            "def load_patient_spec(path): return {'degraded': False}\n"
            "def check_object_patient_data(value, *, tier, spec): return {'blocked': False}\n", encoding="utf-8")
        self.check_everything_refused()

    def test_missing_guard_file_stops_the_plugin(self):
        self.install()
        (self.guard / "supermemory_guard.py").unlink()
        with self.assertRaises(Exception):
            self.loaded()


class PluginChanges(Guarded):
    def test_update_that_drops_the_block_leaves_saving_off(self):
        self.install()
        self.target.write_text(PLUGIN, encoding="utf-8", newline="")  # what a plugin update does
        self.switch({"autoCapture": True})
        self.assertFalse(self.config(self.loaded(), auto_capture=False)["auto_capture"])
        code, said = self.run_apply("check", "--plugin", str(self.plugin), "--guard", str(self.guard))
        self.assertEqual((code, said), (1, "NOT INSTALLED OR CHANGED"))

    def test_unknown_or_missing_write_stops_the_plugin(self):
        for old, new in (("def read_document", "def upload_batch"), ("def write_document", "def _other")):
            with self.subTest(new):
                self.target.write_text(PLUGIN.replace(old, new), encoding="utf-8", newline="")
                code, _ = self.run_apply("apply", "--plugin", str(self.plugin), "--guard", str(self.guard),
                                         "--backup", str(self.root / new.replace(" ", "-")))
                self.assertEqual(code, 0)
                with self.assertRaises(RuntimeError):
                    self.loaded()

    def test_apply_twice_backup_and_exact_undo(self):
        self.install()
        once = self.target.read_bytes()
        self.assertEqual((self.root / "backup/__init__.py").read_bytes(), PLUGIN.encode())
        self.assertEqual(self.run_apply("check", "--plugin", str(self.plugin), "--guard", str(self.guard)), (0, "installed"))
        code, _ = self.run_apply("apply", "--plugin", str(self.plugin), "--guard", str(self.guard),
                                 "--backup", str(self.root / "backup2"))
        self.assertEqual((code, self.target.read_bytes()), (0, once))
        with self.assertRaises(FileExistsError):
            self.run_apply("apply", "--plugin", str(self.plugin), "--guard", str(self.guard),
                           "--backup", str(self.root / "backup"))
        self.switch({"autoCapture": True})
        self.assertEqual(self.run_apply("remove", "--plugin", str(self.plugin)), (0, "removed"))
        self.assertEqual(json.loads((self.guard / "autosave.json").read_text()), {"autoCapture": False})
        self.assertEqual(self.target.read_bytes(), PLUGIN.encode())
        self.assertEqual(self.run_apply("remove", "--plugin", str(self.plugin)), (0, "not installed"))

    def test_apply_refuses_an_incomplete_guard_folder(self):
        (self.guard / "sensitive-patterns.json").unlink()
        with self.assertRaises(SystemExit):
            self.install()
        self.assertEqual(self.target.read_bytes(), PLUGIN.encode())


if __name__ == "__main__":
    with patch("socket.socket.connect", side_effect=AssertionError("network disabled")):
        unittest.main(argv=[sys.argv[0], *sys.argv[1:]])
