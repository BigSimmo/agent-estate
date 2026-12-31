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
DEAD = "http://127.0.0.1:9"
REAL = "https://api.supermemory.ai"
OTHER = "https://memory.example.invalid"

# Same shape as the parts of the real plugin that the guard touches.
PLUGIN = '''\
from pathlib import Path
import json
import os
import re

_PATIENT_TOOL_RE = re.compile("outlook_")


def _uses_patient_tools(message):
    return bool(_PATIENT_TOOL_RE.search(message.get("name", "")))


def _as_bool(value, default):
    return value if isinstance(value, bool) else default


def _load_supermemory_config(hermes_home=None):
    config = {"base_url": "", "auto_capture": True, "auto_recall": True}
    if hermes_home is not None:
        for name in ("supermemory.json", "supermemory/config.json"):
            path = Path(hermes_home) / name
            if path.is_file():
                config.update({k: v for k, v in json.loads(path.read_text()).items() if v is not None})
    return config


def _resolve_base_url(config_value):
    return config_value or os.environ.get("SUPERMEMORY_BASE_URL") or "https://api.supermemory.ai"


def _build_client(api_key, config, namespace):
    return _SupermemoryClient(api_key=api_key, timeout=5, namespace=namespace, search_mode="hybrid",
                              base_url=_resolve_base_url(config["base_url"]))


class _SupermemoryClient:
    def __init__(self, api_key, timeout, namespace, search_mode, base_url):
        self._base_url = base_url
        self.sent = []
        self.to = []  # the address each call went to

    def _send(self, *item):
        self.sent.append(item)
        self.to.append(self._base_url)

    def add_memory(self, content, metadata=None, *, entity_context="", namespace=None, dreaming="", doc_id=""):
        self._send("add", content, metadata, entity_context)
        return {"id": "made-up"}

    def forget_mirrored(self, target, content, namespace):
        self._send("forget", target, content)

    def write_document(self, doc_id, content, metadata, *, entity_context="", dreaming="", namespace=None):
        self._send("write", content, metadata, entity_context)

    def search_memories(self, query, *, limit=5, namespace=None):
        self._send("search", query)
        return [{"id": "made-up"}]

    def forget_by_query(self, query):
        return self.search_memories(query, limit=5)

    def read_document(self, doc_id):
        self._send("read", doc_id)
        return {"content": CLEAN}

    def forget_memory(self, memory_id, *, namespace=None):
        self._send("forget", memory_id)


CLEAN = "stored"


class SupermemoryMemoryProvider:
    def __init__(self, hermes_home):
        self._config = _load_supermemory_config(hermes_home)
        self._apply_config(self._config)

    def _apply_config(self, config):
        self._client = _build_client("made-up-key", config, "ns")

    def _capture(self, mode, messages=None):
        self._client.write_document("doc", messages, {})

    def _capture_speakers(self, mode, messages=None):
        self._client.write_document("doc", messages, {})

    def _mirror(self, forgets, add):
        if hasattr(self, "queue"):
            return self.queue.append(add)
        try:
            add()
        except Exception:
            pass

    def on_memory_write(self, action, target, content, metadata=None):
        self._mirror([], lambda: self._client.add_memory(content, metadata))

    def _load_private_session(self, session_id):
        return session_id == "read-mail"

    def _mark_private_session(self):
        self.private = True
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
        self.home = self.root / "home"
        (self.home / "supermemory").mkdir(parents=True)
        self.config_file("supermemory.json", {"api_mode": "made-up", "auto_capture": False})
        shutil.copy(HERE / "supermemory_guard.py", self.guard)
        shutil.copy(HERE / "filter_switches.py", self.guard)
        for name in ("patient_filter.py", "sensitive-patterns.json"):
            shutil.copy(FILTER_DIR / name, self.guard)

    def run_apply(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            return apply.main(list(args)), out.getvalue().strip()

    def config_file(self, name, values):
        (self.home / name).write_text(json.dumps(values), encoding="utf-8")

    def stored(self, name="supermemory.json"):
        return json.loads((self.home / name).read_text(encoding="utf-8"))

    def apply_args(self, backup="backup"):
        return ("apply", "--plugin", str(self.plugin), "--guard", str(self.guard), "--home", str(self.home),
                "--backup", str(self.root / backup))

    def check(self):
        return self.run_apply("check", "--plugin", str(self.plugin), "--guard", str(self.guard), "--home", str(self.home))

    def install(self):
        code, _ = self.run_apply(*self.apply_args())
        self.assertEqual(code, 0)

    def client(self, plugin):
        return plugin.SupermemoryMemoryProvider(self.home)._client

    def use_everything(self, plugin, note=CLEAN):
        """An add, a session write, a search and a mirrored note, as far as the guard lets each go."""
        provider = plugin.SupermemoryMemoryProvider(self.home)
        for call in (lambda: provider._client.add_memory(note), lambda: provider._client.write_document("doc", note, {}),
                     lambda: provider._client.search_memories(note), lambda: provider.on_memory_write("add", "memory", note)):
            with contextlib.suppress(RuntimeError):
                call()
        return provider._client

    def loaded(self):
        return load(self.target, "stand_in_plugin")

    def switch(self, value):
        (self.guard / "autosave.json").write_text(json.dumps(value), encoding="utf-8")

    def config(self, plugin, **values):
        self.config_file("supermemory.json", {"base_url": DEAD, **values})
        return plugin._load_supermemory_config(self.home)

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
        self.client = Guarded.client(self, self.module)

    def test_ordinary_text_is_sent_unchanged(self):
        self.assertTrue(self.module.MEMORY_GUARD_STATUS["filter_ok"])
        self.switch({"autoCapture": True})
        self.assertEqual(self.client.add_memory(CLEAN, {"type": "note"}, entity_context="ctx"), {"id": "made-up"})
        self.client.write_document("doc", CLEAN, {"session_id": "20261222_190112_ab12"})
        self.assertEqual(self.client.search_memories(CLEAN), [{"id": "made-up"}])
        self.assertEqual(self.client.sent, [("add", CLEAN, {"type": "note"}, "ctx"),
                                            ("write", CLEAN, {"session_id": "20261222_190112_ab12"}, ""),
                                            ("search", CLEAN)])

    def test_flagged_text_is_never_sent(self):
        for label, value in {
            "name and hospital number": f"Seen today: {NAME}, UMRN {NUMBER}, for review.",
            "name and Medicare in JSON": json.dumps({"patient_name": NAME, "medicareNumber": CARD}),
            "name and Medicare in escaped JSON": json.dumps({"tool": json.dumps({"patient_name": NAME, "medicare": CARD})}),
            "password": SECRET,
            "password label split by an invisible character": SECRET.replace("word", "\ufeffword"),
            "name and Medicare in JSON four deep": nested(4, {"patient_name": NAME, "medicareNumber": CARD}),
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

    def test_a_lone_medicare_or_tax_file_number_goes_through(self):
        """Josh, 30 Dec 2026: only a real patient blocks. His own lone Medicare or tax file number is a notice."""
        for value in (json.dumps({"medicareNumber": CARD}), json.dumps({"tfn": TFN}), f"TFN: {TFN}",
                      "TFN: " + "".join(chr(ord(c) + 0xFEE0) if c.isdigit() else c for c in TFN), nested(5, {"tfn": TFN})):
            with self.subTest(value[:24]):
                self.assertIsNotNone(self.client.add_memory(value))

    def test_metadata_and_context_are_checked_with_the_text(self):
        with self.assertRaises(RuntimeError):
            self.client.add_memory(CLEAN, {"patient_name": NAME, "medicare": CARD})
        with self.assertRaises(RuntimeError):
            self.client.add_memory(CLEAN, entity_context=f"{NAME} UMRN {NUMBER}")
        for metadata in ({"patient_name": NAME, "umrn": NUMBER}, {f"{NAME} UMRN {NUMBER}": True},
                         {"patient_name": NAME, "medicare": float(CARD)}, {"pass\u200bword": SECRET.split(": ")[1]}):
            self.client.write_document("doc", CLEAN, metadata=metadata)
        self.client.write_document(f"{NAME} UMRN {NUMBER}", CLEAN, {})
        self.assertEqual(self.client.sent, [])
        # Josh, 30 Dec 2026: a lone Medicare or TFN number is a notice only, so it goes through.
        for metadata in ({"medicare": CARD}, {"a": [{f"TFN: {TFN}": 1}]}):
            self.client.write_document("doc", CLEAN, metadata=metadata)
        self.assertEqual(len(self.client.sent), 2)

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
        # No filter-switches.json and no autosave.json: the shared default, memory_auto_capture on (Josh #31, 23 Dec 2026).
        self.assertTrue(self.config(self.module, auto_capture=False)["auto_capture"])
        for value in ({}, [], {"autoCapture": "true"}):  # unreadable: the shared default again
            self.switch(value)
            self.assertTrue(self.config(self.module, auto_capture=False)["auto_capture"])
        self.switch({"autoCapture": False})  # an explicit off still counts
        self.assertFalse(self.config(self.module, auto_capture=True)["auto_capture"])
        self.switch({"autoCapture": True})
        on = self.config(self.module, auto_capture=False)
        self.assertTrue(on["auto_capture"])
        self.assertTrue(on["auto_recall"])

    def test_switching_off_stops_a_running_hermes(self):
        self.switch({"autoCapture": True})
        provider = self.loaded().SupermemoryMemoryProvider(self.home)
        automatic = (lambda: provider._capture("turn", CLEAN), lambda: provider._capture_speakers("turn", CLEAN),
                     lambda: provider._mirror([], lambda: provider._client.add_memory(CLEAN)))
        for call in automatic:
            call()
        self.assertEqual(len(provider._client.sent), 3)
        self.switch({"autoCapture": False})
        for call in automatic:
            call()
        self.assertEqual(len(provider._client.sent), 3)

    def test_numbers_in_file_names_split_or_left_by_a_cut_are_refused(self):
        for text in (f"scan_{NUMBER}.pdf", f"{NUMBER}-discharge", f"{NUMBER[:3]}\U000e0020{NUMBER[3:]}"):
            self.assert_all_refused(self.module, self.client, text)
        self.assertEqual(self.client.search_memories("x" * 1991 + f" {NUMBER}ZZ"), [])
        self.assertEqual(self.client.sent, [])

    def test_a_health_wa_address_is_refused(self):
        self.assert_all_refused(self.module, self.client, "Reply to " + "made.up@" + "health.wa.gov.au")

    def test_every_mail_tool_marks_the_session_as_patient_mail(self):
        used = self.module._uses_patient_tools
        for name in ("mcp_josh_mail_mail_search", "mcp__Josh-Mail__mail_read", "mail_thread", "outlook_read", "patient_lookup",
                     "mcp_outlook_local_documents_search", "search_everywhere", "mcp__search-everywhere__search_everywhere"):
            self.assertTrue(used({"name": name}), name)
        for name in ("mail_notifications", "mcp_outlook_mail_notifications", "gmail_search", "web_search", "supermemory-save"):
            self.assertFalse(used({"name": name}), name)

    def test_a_queued_automatic_write_stops_when_the_switch_goes_off(self):
        provider = self.module.SupermemoryMemoryProvider.__new__(self.module.SupermemoryMemoryProvider)
        provider._client, provider.queue = self.client, []
        note = {"target": "memory", "type": "explicit_memory"}
        self.switch({"autoCapture": True})
        for day in ("Thursday", "Friday"):
            provider.on_memory_write("add", "memory", f"The meeting moved to {day}.", note)
        provider.queue[0]()
        self.assertEqual(len(self.client.sent), 1)
        self.switch({"autoCapture": False})
        provider.queue[1]()
        self.client.write_document("doc", "The meeting moved to Friday.", {})
        self.client.forget_mirrored("memory", "The meeting moved to Thursday.", "made-up")
        self.assertEqual(len(self.client.sent), 1)
        self.client.add_memory("Asked for by the agent.", metadata=note)  # an agent's own save may carry the same metadata
        self.assertEqual(len(self.client.sent), 2)

    def test_a_helper_that_read_work_mail_makes_the_chat_private(self):
        for child, private in (("read-mail", True), ("", True), ("ordinary", False)):
            provider = self.module.SupermemoryMemoryProvider.__new__(self.module.SupermemoryMemoryProvider)
            provider.private = False
            if child == "":
                with self.assertLogs("supermemory_guard", "WARNING") as logs:
                    provider.on_delegation("made-up task", "The meeting moved.", child_session_id=child)
                joined = " ".join(logs.output)
                self.assertIn("child_session_id", joined)
                self.assertNotIn("made-up task", joined)
                self.assertNotIn("The meeting moved.", joined)
            else:
                provider.on_delegation("made-up task", "The meeting moved.", child_session_id=child)
            self.assertEqual(provider.private, private, child)

    def test_a_config_with_a_byte_order_mark_is_read(self):
        text = (self.home / "supermemory.json").read_text(encoding="utf-8")
        (self.home / "supermemory.json").write_text("\ufeff" + text, encoding="utf-8")
        self.assertEqual(self.check(), (0, "installed"))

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
        self.assert_all_refused(plugin, self.client(plugin), CLEAN)
        self.switch({"autoCapture": True})
        config = self.config(plugin, auto_capture=True)
        self.assertEqual((config["base_url"], config["auto_capture"]), (DEAD, False))
        self.assertEqual(self.use_everything(plugin).sent, [])

    def test_missing_after_install(self):
        self.install()
        (self.guard / "patient_filter.py").unlink()
        with self.assertLogs("supermemory_guard", "ERROR"):
            plugin = self.loaded()
        self.assert_all_refused(plugin, self.client(plugin), CLEAN)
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


class Address(Guarded):
    def test_lost_guard_sends_everything_to_the_dead_address(self):
        self.config_file("supermemory/config.json", {"search_mode": "hybrid"})
        self.install()
        self.target.write_text(PLUGIN, encoding="utf-8", newline="")  # what a plugin update does
        self.switch({"autoCapture": True})
        with patch.dict(os.environ, {"SUPERMEMORY_BASE_URL": REAL}):
            client = self.use_everything(self.loaded())
        self.assertEqual([item[0] for item in client.sent], ["add", "write", "search", "add"])
        self.assertEqual(client.to, [DEAD] * 4)
        self.assertEqual(self.check(), (1, "NOT INSTALLED OR CHANGED"))

    def test_guard_with_switch_off_allows_manual_saves_only(self):
        self.install()
        self.switch({"autoCapture": False})
        plugin = self.loaded()
        provider = plugin.SupermemoryMemoryProvider(self.home)
        self.assertFalse(provider._config["auto_capture"])
        provider.on_memory_write("add", "memory", CLEAN)
        self.assertEqual(provider._client.sent, [])
        provider._client.add_memory(CLEAN)
        self.assertEqual(provider._client.to, [REAL])
        self.assertEqual(self.stored()["base_url"], DEAD)

    def test_switch_on_mirrors_clean_notes_only(self):
        self.install()
        self.switch({"autoCapture": True})
        provider = self.loaded().SupermemoryMemoryProvider(self.home)
        provider.on_memory_write("add", "memory", f"{NAME} UMRN {NUMBER}")
        self.assertEqual(provider._client.sent, [])
        provider.on_memory_write("add", "memory", CLEAN, metadata=None)
        self.assertEqual(provider._client.sent, [("add", CLEAN, None, "")])
        self.assertEqual(provider._client.to, [REAL])

    def test_nothing_is_sent_unless_the_address_is_dead(self):
        self.install()
        self.switch({"autoCapture": True})
        plugin = self.loaded()
        for label, main, second in (("no address", {}, None), ("empty", {"base_url": ""}, None),
                                    ("another", {"base_url": OTHER}, None), ("real", {"base_url": REAL}, None),
                                    ("overridden", {"base_url": DEAD}, {"base_url": ""})):
            with self.subTest(label):
                self.config_file("supermemory.json", main)
                if second is not None:
                    self.config_file("supermemory/config.json", second)
                with self.assertLogs("supermemory_guard", "ERROR") as logs:
                    client = self.use_everything(plugin)
                self.assertEqual(client.sent, [])
                self.assertNotIn(CLEAN, " ".join(logs.output))
                self.assertEqual(self.check(), (1, "NOT INSTALLED OR CHANGED"))
        defaults = plugin._load_supermemory_config()
        self.assertEqual((defaults["base_url"], defaults["auto_capture"]), (DEAD, False))

    def test_a_client_built_for_another_address_is_refused(self):
        self.install()
        plugin = self.loaded()
        for address in (OTHER, DEAD, ""):
            client = plugin._SupermemoryClient("made-up-key", 5, "ns", "hybrid", address)
            self.assert_all_refused(plugin, client, CLEAN)


class PluginChanges(Guarded):
    def test_unknown_or_missing_write_stops_the_plugin(self):
        for old, new in (("def read_document", "def upload_batch"), ("def write_document", "def _other")):
            with self.subTest(new):
                self.target.write_text(PLUGIN.replace(old, new), encoding="utf-8", newline="")
                code, _ = self.run_apply(*self.apply_args(new.replace(" ", "-")))
                self.assertEqual(code, 0)
                with self.assertRaises(RuntimeError):
                    self.loaded()

    def test_losing_the_patient_mail_rule_stops_the_plugin(self):
        self.target.write_text(PLUGIN.replace("_PATIENT_TOOL_RE", "_GONE_RE"), encoding="utf-8", newline="")
        self.install()
        with self.assertRaises(RuntimeError):
            self.loaded()

    def test_missing_mirror_stops_the_plugin(self):
        for old, new in (("def on_memory_write", "def _other"), ("class SupermemoryMemoryProvider", "class _Other")):
            with self.subTest(new):
                self.target.write_text(PLUGIN.replace(old, new), encoding="utf-8", newline="")
                self.run_apply(*self.apply_args(new.replace(" ", "-")))
                with self.assertRaises(RuntimeError):
                    self.loaded()

    def test_apply_twice_backups_and_remove_leaves_the_address_dead(self):
        self.config_file("supermemory/config.json", {"base_url": "", "search_mode": "hybrid"})
        (self.home / "supermemory.json").chmod(0o640)
        before = {name: (self.home / name).read_bytes() for name in ("supermemory.json", "supermemory/config.json")}
        self.install()
        once = self.target.read_bytes()
        self.assertEqual((self.root / "backup/__init__.py").read_bytes(), PLUGIN.encode())
        self.assertEqual((self.root / "backup/supermemory.json").read_bytes(), before["supermemory.json"])
        self.assertEqual((self.root / "backup/supermemory-config.json").read_bytes(), before["supermemory/config.json"])
        self.assertEqual(self.stored(), {"api_mode": "made-up", "auto_capture": False, "base_url": DEAD})
        self.assertEqual(self.stored("supermemory/config.json"), {"base_url": DEAD, "search_mode": "hybrid"})
        if os.name == "posix":
            self.assertEqual((self.home / "supermemory.json").stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.check(), (0, "installed"))
        self.assertEqual(self.run_apply(*self.apply_args("backup2"))[0], 0)
        self.assertEqual(self.target.read_bytes(), once)
        with self.assertRaises(FileExistsError):
            self.run_apply(*self.apply_args())
        self.switch({"autoCapture": True})
        code, said = self.run_apply("remove", "--plugin", str(self.plugin))
        self.assertEqual(code, 0)
        self.assertIn("nothing at all is sent", said)
        self.assertEqual(json.loads((self.guard / "autosave.json").read_text()), {"autoCapture": False})
        self.assertEqual(self.target.read_bytes(), PLUGIN.encode())
        self.assertEqual(self.use_everything(self.loaded()).to, [DEAD] * 4)
        self.assertEqual(self.run_apply("remove", "--plugin", str(self.plugin))[1],
                         "not installed; the config was left as it is. Add --guard <dir> to turn the saving switch off too")
        # An update dropped the block while saving was on: remove with --guard still turns the switch off.
        self.switch({"autoCapture": True})
        self.run_apply("remove", "--plugin", str(self.plugin), "--guard", str(self.guard))
        self.assertEqual(json.loads((self.guard / "autosave.json").read_text()), {"autoCapture": False})

    def test_full_undo_restores_the_files(self):
        self.config_file("supermemory/config.json", {"search_mode": "hybrid"})
        names = ("supermemory.json", "supermemory/config.json")
        before = {name: self.stored(name) for name in names}
        undo = ("remove", "--plugin", str(self.plugin), "--allow-unfiltered", "--home", str(self.home))
        for first in ((), ("remove", "--plugin", str(self.plugin))):  # straight away, or after a plain remove
            with self.subTest(first=bool(first)):
                self.run_apply(*self.apply_args(f"backup-{bool(first)}"))
                if first:
                    self.run_apply(*first)
                code, said = self.run_apply(*undo)
                self.assertEqual(code, 0)
                self.assertIn("UNFILTERED", said)
                self.assertEqual(self.target.read_bytes(), PLUGIN.encode())
                self.assertEqual({name: self.stored(name) for name in names}, before)

    def test_remove_with_a_live_address_keeps_the_guard(self):
        self.install()
        installed = self.target.read_bytes()
        self.config_file("supermemory.json", {})
        with self.assertRaises(SystemExit):
            self.run_apply("remove", "--plugin", str(self.plugin), "--home", str(self.home))
        self.assertEqual(self.target.read_bytes(), installed)

    def test_apply_refuses_a_config_it_must_not_change(self):
        for label, main, second in (("no config", None, None), ("another address", "{}", '{"base_url": "%s"}' % OTHER),
                                    ("broken JSON", "{", None), ("not an object", "[]", None)):
            with self.subTest(label):
                for name, text in (("supermemory.json", main), ("supermemory/config.json", second)):
                    (self.home / name).unlink(missing_ok=True)
                    if text is not None:
                        (self.home / name).write_text(text, encoding="utf-8")
                with self.assertRaises(SystemExit):
                    self.run_apply(*self.apply_args())
                self.assertEqual(self.target.read_bytes(), PLUGIN.encode())
                self.assertFalse((self.root / "backup").exists())
                if main is not None:
                    self.assertEqual((self.home / "supermemory.json").read_text(), main)

    def test_a_crash_before_the_block_leaves_the_address_dead(self):
        real_write = apply.write

        def crash(path, text):
            if path == self.target:
                raise OSError("made-up crash")
            real_write(path, text)

        with patch.object(apply, "write", crash), self.assertRaises(OSError):
            self.install()
        self.assertEqual(self.use_everything(self.loaded()).to, [DEAD] * 4)

    def test_apply_refuses_an_incomplete_guard_folder(self):
        (self.guard / "sensitive-patterns.json").unlink()
        with self.assertRaises(SystemExit):
            self.install()
        self.assertEqual(self.target.read_bytes(), PLUGIN.encode())
        self.assertNotIn("base_url", self.stored())

    def test_apply_requires_filter_switches_and_check_verifies_has_core_non_patient_reason(self):
        (self.guard / "filter_switches.py").unlink()
        with self.assertRaises(SystemExit):
            self.install()
        shutil.copy(HERE / "filter_switches.py", self.guard)
        self.install()
        self.assertEqual(self.check(), (0, "installed"))
        # Strip has_core_non_patient_reason and confirm both load_check and apply check reject it.
        orig = (self.guard / "patient_filter.py").read_text(encoding="utf-8")
        (self.guard / "patient_filter.py").write_text(
            orig.replace("def has_core_non_patient_reason", "def _removed_has_core"), encoding="utf-8"
        )
        code, said = self.check()
        self.assertEqual(code, 1)
        self.assertIn("has_core_non_patient_reason", said)

    def test_work_address_stays_blocked_when_patient_flag_is_false(self):
        guard = load(self.guard / "supermemory_guard.py", "guard_work_addr_test")
        blocked, reason = guard.load_check(self.guard / "patient_filter.py")
        self.assertEqual(reason, "")
        self.assertFalse(blocked(f"Patient: {NAME}, UMRN {NUMBER}", patient=False))
        self.assertTrue(blocked("Reply to " + "made.up@" + "health.wa.gov.au", patient=False))
        self.assertTrue(blocked("Reply to " + "made.up@" + "sub.health.wa.gov.au", patient=False))
        self.assertTrue(blocked(SECRET, patient=False))


if __name__ == "__main__":
    with patch("socket.socket.connect", side_effect=AssertionError("network disabled")):
        unittest.main(argv=[sys.argv[0], *sys.argv[1:]])
