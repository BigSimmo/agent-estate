"""Shared patient filter in front of the Hermes Supermemory plugin (JOSA-1755).

`apply.py` adds a short block to the end of the plugin's `__init__.py`; that block loads this file and calls
`install(globals())`. Every text the plugin sends to Supermemory then goes through the shared filter from ai-rules
(`patient_filter.py` with `sensitive-patterns.json` beside it):

- a write that the filter flags is not sent at all (nothing is masked and sent);
- a search that the filter flags is not sent and finds nothing;
- a call that holds a hospital number is refused even with no name in it. Each save joins one session, so the name may
  already be there from an earlier turn, or sit too far away for the filter to pair them;
- text with a Health WA mail address in it is refused;
- the plugin keeps a session out of memory once it used a patient mail tool. Its own list misses the Josh Mail connector,
  so the guard's longer list takes its place;
- every other client call (read, forget, profile) is checked too, because an agent chooses its ids and tags;
- text is checked as written, with invisible characters taken out, and with nested JSON opened up;
- if the filter is missing, broken, running on its built-in fallback patterns, or too old to pass the self-test,
  no text is sent;
- the plugin's own config holds a dead address (`apply.py` puts it there), so an update that drops the block sends
  nothing anywhere. Only this guard swaps in the real address, and only when the filter works and the dead one is there.
  A client pointed at any other address is refused;
- automatic saving and the mirroring of memory notes are on only when the filter passed its self-test AND
  memory_auto_capture is on (the shared switch file; with none, autosave.json here when it says true or false, else the
  shared default, on). `apply.py remove` turns autosave.json off as well.

Nothing here logs or raises with any of the text it checked.
"""

from __future__ import annotations

import functools
import importlib.util
import inspect
import json
import logging
from pathlib import Path
import re
from typing import Any, Callable
import unicodedata

VERSION = 3
SWITCH_FILE = "autosave.json"
DEFAULT_HERMES_SWITCHES_PATH = Path("/opt/data/filter-switches.json")
DEAD_URL = "http://127.0.0.1:9"  # kept as base_url in the plugin's config; apply.py holds the same value
REAL_URL = "https://api.supermemory.ai"  # the only address the guard lets anything go to
logger = logging.getLogger(__name__)


def _load_switches_module():
    candidate = Path(__file__).with_name("filter_switches.py")
    if not candidate.is_file():
        return None
    try:
        spec = importlib.util.spec_from_file_location("supermemory_guard_filter_switches", candidate)
        if spec is None or spec.loader is None:
            return None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    except Exception:
        return None


_SWITCHES = _load_switches_module()


def _autosave_setting(folder: Path) -> bool | None:
    """autosave.json's own answer: True or False when it says so, None when it is missing or unreadable."""
    try:
        value = json.loads((folder / SWITCH_FILE).read_text(encoding="utf-8")).get("autoCapture")
    except Exception:
        return None
    return value if isinstance(value, bool) else None


def _auto_capture_enabled(folder: Path) -> bool:
    # The switch file decides. Without one, an explicit autosave.json still counts; with neither, the shared default
    # (memory_auto_capture on, Josh #31, 23 Dec 2026) applies, as the spec says for a missing switch file.
    if _SWITCHES is not None and _SWITCHES.has_switches_file(DEFAULT_HERMES_SWITCHES_PATH):
        return _SWITCHES.is_filter_enabled("memory_auto_capture", DEFAULT_HERMES_SWITCHES_PATH)
    setting = _autosave_setting(folder)
    return True if setting is None else setting


def _patient_filter_enabled() -> bool:
    if _SWITCHES is not None and _SWITCHES.has_switches_file(DEFAULT_HERMES_SWITCHES_PATH):
        return _SWITCHES.is_filter_enabled("memory_patient_filter", DEFAULT_HERMES_SWITCHES_PATH)
    return True

_WRITES = ("add_memory", "write_document")
# Everything the provider sends without being asked: session saves, mirrored notes and their retries.
_AUTOMATIC = ("_capture", "_capture_speakers", "_mirror", "on_memory_write")
_WRITE_NAME_RE = re.compile(r"^(?:add|batch|create|import|ingest|patch|post|put|remember|save|send|store|update|upload|write)", re.I)


class MemoryGuardBlocked(RuntimeError):
    """A Supermemory call was refused. The message never contains the text."""


# Characters nobody sees. The plugins or the server may drop them, which would join up text that looked harmless here.
_INVISIBLE_RE = re.compile(
    "[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\xad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f"
    "\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\uffff\U000e0000-\U000e0fff]"
)
# A hospital number by itself: a UMRN (capital letter and seven digits, also inside a file name, but not the start of a
# UUID), or any number labelled as one.
_HOSPITAL_NUMBER_RE = re.compile(
    r"(?<![A-Za-z0-9])[A-Z][0-9]{7}(?![A-Za-z0-9])(?!-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})"
    r"|(?<![A-Za-z])(?:[Uu]?[Mm][Rr][Nn]|[Uu][Rr][Nn])s?(?:[\s:=#\"',|*_\[(-]|(?i:no\b|num\b|number|value|is\b)|\.)*"
    r"[A-Za-z]?(?:[ -]?[0-9]){6,9}(?![0-9A-Za-z])"
)

# A Health WA mail address: the text came from, or is about, work mail.
_WORK_ADDRESS_RE = re.compile(r"@(?:[\w-]+\.)*health\.wa\.gov\.au", re.I)
# Tools that read Health WA mail or patient records: the local Outlook tools, the Josh Mail connector and
# search_everywhere (it returns mail snippets), by any prefix.
# mail_notifications only switches alerts, and the plugin leaves it out too.
_PATIENT_TOOL_RE = re.compile(
    r"^(?!(?:.*_)?mail_notifications$).*(?:outlook|patient|health[_-]?wa|wa[_-]?health|josh[ _-]?mail|(?<![a-z])mail[_-]|documents_search|search[ _-]?everywhere)", re.I)


def _visible(text: str) -> str:
    return unicodedata.normalize("NFKC", _INVISIBLE_RE.sub("", text))


def _opened(text: str) -> str:
    """The text as it reads once JSON held inside JSON, to any depth, is opened."""
    text = re.sub(r"\\+u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), text)
    text = re.sub(r"\\+[nrtbf]", " ", text)
    return _visible(re.sub(r"\\+([\"'/])", r"\1", text))


def _mapped(value: Any, change: Callable[[str], str], texts: list[str], depth: int = 0, label: str = "") -> Any:
    """A copy with `change` applied to every string and key. Adds each "key: value" to `texts`."""
    if depth > 60:
        raise ValueError("too deep")
    if isinstance(value, dict):
        out: dict = {}
        for key, item in value.items():
            name = change(str(key))
            texts.append(name)
            item = _mapped(item, change, texts, depth + 1, name)
            if not isinstance(item, (dict, list)):
                texts.append(f"{name}: {item}")
            while name in out:  # two keys that read the same once cleaned are both kept
                name += " "
            out[name] = item
        return out
    if isinstance(value, (list, tuple, set, frozenset)):
        items = [_mapped(item, change, texts, depth + 1, label) for item in value]
        if label:  # a list keeps its field's name
            texts.extend(f"{label}: {item}" for item in items if not isinstance(item, (dict, list)))
        return items
    if isinstance(value, float) and value.is_integer():
        value = int(value)  # 2123456701.0 is still a card number
    if value is None or isinstance(value, (bool, int, float)):
        texts.append(str(value))
        return value
    text = change(value if isinstance(value, str) else value.decode("utf-8", "replace") if isinstance(value, bytes) else str(value))
    texts.append(text)
    return text


def flagged(value: Any, blocked: Callable[[Any], bool], extra: bool = True, *, work_address: bool = True) -> bool:
    """True when `value` must not be sent, read any of three ways: as written, cleaned, and with nested JSON opened.

    `extra` adds this guard's own hospital number check (part of the patient filter).
    `work_address` adds the Health WA mail address check (always on per core.md, even when memory_patient_filter is off)."""
    seen: list[Any] = []
    for change in (str, _visible, _opened):
        texts: list[str] = []
        view = _mapped(value, change, texts)
        if (view, texts) in seen:
            continue
        seen.append((view, texts))
        if blocked(view) or any(
            (extra and _HOSPITAL_NUMBER_RE.search(text)) or (work_address and _WORK_ADDRESS_RE.search(text))
            for text in texts
        ):
            return True
        if any(blocked(key) for key in _keys(view)):
            return True
    return False


def _keys(value: Any) -> set[str]:
    if isinstance(value, dict):
        return set(value).union(*(_keys(item) for item in value.values()))
    return set().union(*(_keys(item) for item in value)) if isinstance(value, list) else set()


def _self_test(check: Callable[[Any], dict], has_core_non_patient_reason: Callable[[Any], bool] | None = None) -> str:
    """Made-up values only, put together here so that no file holds a whole one. Returns "" when the filter works."""
    number = "A" + "12" + "34" + "567"
    card = "2" + "123" + "45670" + "1"
    patient = f"Patient: Jane Citizen, UMRN {number}"
    password = "password: " + "Zebra" + "-Quartz" + "-8841"
    medicare = {"medicare": card}
    must_block = {
        "a name beside a hospital number": patient,
        "a name and a hospital number in separate fields": {"name": "Jane Citizen", "umrn": number},
        # Josh, 30 Dec 2026: a lone Medicare number is a notice only, so these carry a made-up name.
        "a name and a Medicare number in JSON text": '{"name": "Jane Citizen", "medicareNumber": "' + card + '"}',
        "a name and a Medicare number in fields": {"patient": {"name": "Jane Citizen"}, "medicare": card},
        "a password": "password: " + "Zebra" + "-Quartz" + "-8841",
    }
    results = {}
    for label, value in must_block.items():
        result = check(value)
        if result.get("blocked") is not True:
            return f"it did not stop {label}"
        results[label] = result
    if check("The clinic roster is printed on blue paper every second Tuesday.").get("blocked") is not False:
        return "it stopped an ordinary sentence"
    if has_core_non_patient_reason is not None:
        if not callable(has_core_non_patient_reason):
            return "it is missing has_core_non_patient_reason"
        if not has_core_non_patient_reason(results["a password"].get("reasons") or []):
            return "has_core_non_patient_reason did not flag a password"
        if not has_core_non_patient_reason(results["a Medicare number in a field"].get("reasons") or []):
            return "has_core_non_patient_reason did not flag a Medicare number"
        if has_core_non_patient_reason(results["a name beside a hospital number"].get("reasons") or []):
            return "has_core_non_patient_reason flagged a patient-only match"
    return ""


def load_check(filter_path: Path) -> tuple[Callable[[Any], bool] | None, str]:
    """(blocked(value) -> bool, "") for a working filter, else (None, reason)."""
    filter_path = Path(filter_path)
    if not filter_path.is_file():
        return None, "patient filter file is missing"
    try:
        spec = importlib.util.spec_from_file_location("supermemory_guard_patient_filter", filter_path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        patterns = module.load_patient_spec(filter_path.with_name("sensitive-patterns.json"))
        if not isinstance(patterns, dict) or patterns.get("degraded") is not False:
            return None, "patient filter patterns are missing or invalid"

        def check(value: Any) -> dict:
            return module.check_object_patient_data(value, tier=module.CORE_FILTER_TIER, spec=patterns)

        has_core = getattr(module, "has_core_non_patient_reason", None)
        if not callable(has_core):
            return None, "patient filter is missing has_core_non_patient_reason"
        problem = _self_test(check, has_core)
    except Exception as exc:  # any failure means "no filter"; the text of the error is not needed
        return None, f"patient filter could not be used ({type(exc).__name__})"
    if problem:
        return None, f"patient filter failed its self-test: {problem}"

    def stopped(value: Any) -> bool:
        # Anything but a clear "not blocked" counts as blocked.
        result = check(value)
        return not (isinstance(result, dict) and result.get("blocked") is False and not result.get("degraded"))

    def core_stopped(value: Any) -> bool:
        # memory_patient_filter off: only the patient rule is lifted. Secrets (outbound_secret_filter, a hard line) and
        # the rest of the shared core filter (card, bank, TFN, Medicare, passport) still stop the text.
        result = check(value)
        if not isinstance(result, dict) or result.get("degraded"):
            return True
        if result.get("blocked") is False:
            return False
        reasons = result.get("reasons")
        return not isinstance(reasons, list) or not reasons or bool(has_core(reasons))

    def blocked(value: Any, patient: bool = True) -> bool:
        try:
            return flagged(value, stopped) if patient else flagged(value, core_stopped, extra=False, work_address=True)
        except Exception:
            return True

    return blocked, ""


def autosave_on(folder: Path) -> bool:
    try:
        return json.loads((folder / SWITCH_FILE).read_text(encoding="utf-8")).get("autoCapture") is True
    except Exception:
        return False


def _has_text(value: Any) -> bool:
    if isinstance(value, dict):
        return any(_has_text(item) for pair in value.items() for item in pair)
    if isinstance(value, (list, tuple, set, frozenset)):
        return any(_has_text(item) for item in value)
    return isinstance(value, (str, bytes)) and bool(value)


def install(plugin: dict, filter_path: Path | str) -> dict:
    """Wrap the plugin's client, provider and config loader in place. Raises when the plugin is not the shape we know."""
    client = plugin["_SupermemoryClient"]
    provider = plugin.get("SupermemoryMemoryProvider")
    load_config = plugin["_load_supermemory_config"]
    if getattr(client, "memory_guard_version", None) is not None:
        raise RuntimeError("memory guard is already installed")
    for name in (*_WRITES, "search_memories", "forget_mirrored"):
        if not callable(getattr(client, name, None)):
            raise RuntimeError(f"Supermemory client has no {name}")
    unknown = [n for n in vars(client) if _WRITE_NAME_RE.match(n) and n not in _WRITES and callable(getattr(client, n))]
    if unknown:
        raise RuntimeError(f"Supermemory client has writes this guard does not know: {', '.join(sorted(unknown))}")

    for name in (*_AUTOMATIC, "_load_private_session", "_mark_private_session"):
        if not callable(getattr(provider, name, None)):
            raise RuntimeError(f"Supermemory provider has no {name}")

    if not isinstance(plugin.get("_PATIENT_TOOL_RE"), re.Pattern) or not callable(plugin.get("_uses_patient_tools")):
        raise RuntimeError("Supermemory plugin no longer keeps patient mail sessions out of memory")
    plugin["_PATIENT_TOOL_RE"] = _PATIENT_TOOL_RE

    blocked, reason = load_check(Path(filter_path))
    if blocked is None:
        logger.error("Supermemory guard: %s; nothing will be sent and automatic saving is off", reason)

    def saving() -> bool:
        # The filter must work whatever memory_patient_filter says: with it off the secret check still runs.
        return blocked is not None and _auto_capture_enabled(Path(filter_path).parent)

    def refuse(self, args: tuple, kwargs: dict) -> str:
        if str(getattr(self, "_base_url", "")).rstrip("/") != REAL_URL:
            return reason or "the Supermemory address is not the expected one"
        if not _has_text([args, kwargs]):
            return ""
        if blocked is None:
            return reason
        if _patient_filter_enabled():
            return "the patient filter stopped this text" if blocked([list(args), kwargs]) else ""
        return "the secret filter stopped this text" if blocked([list(args), kwargs], patient=False) else ""

    add_memory, write_document, search = client.add_memory, client.write_document, client.search_memories

    @functools.wraps(add_memory)
    def guarded_add(self, *args, **kwargs):
        if why := refuse(self, args, kwargs):
            raise MemoryGuardBlocked(f"Not saved: {why}")
        return add_memory(self, *args, **kwargs)

    # Session capture resends the whole session and keeps a failed write for retry. A refusal is final, so it returns
    # normally: the plugin moves on, and nothing is kept or sent.
    @functools.wraps(write_document)
    def guarded_write(self, *args, **kwargs):
        if not saving():
            return None
        if why := refuse(self, args, kwargs):
            logger.warning("Supermemory guard: session not saved: %s", why)
            return None
        return write_document(self, *args, **kwargs)

    @functools.wraps(search)
    def guarded_search(self, *args, **kwargs):
        query = args[0] if args else kwargs.get("query")
        # The client cuts a long query. A cut can leave a number standing alone that was part of a word before it.
        cut = query[:plugin.get("_MAX_QUERY_CHARS", 2000)] if isinstance(query, str) else ""
        if why := refuse(self, (*args, cut), kwargs):
            logger.warning("Supermemory guard: search not sent: %s", why)
            return []
        return search(self, *args, **kwargs)

    @functools.wraps(load_config)
    def guarded_config(*args, **kwargs):
        config = load_config(*args, **kwargs)
        dead = str(config.get("base_url") or "").rstrip("/") == DEAD_URL
        if blocked is not None and dead:
            config["base_url"], config["auto_capture"] = REAL_URL, saving()
            return config
        # With no home the loader gives bare defaults, which never hold the dead address: refuse quietly.
        if not dead and (args[0] if args else kwargs.get("hermes_home")) is not None:
            logger.error("Supermemory guard: the config address is not the dead one apply.py sets; nothing will be sent")
        config["base_url"], config["auto_capture"] = DEAD_URL, False
        return config

    # The switch is read each time, so turning it off also stops a running Hermes, retries and shutdown included.
    def only_when_saving(call):
        @functools.wraps(call)
        def checked(self, *args, **kwargs):
            return call(self, *args, **kwargs) if saving() else None
        return checked

    def guarded_other(call):
        @functools.wraps(call)
        def checked(self, *args, **kwargs):
            if why := refuse(self, args, kwargs):
                raise MemoryGuardBlocked(f"Not sent: {why}")
            return call(self, *args, **kwargs)
        return checked

    for name, call in list(vars(client).items()):
        if inspect.isfunction(call) and not name.startswith("_") and name not in (*_WRITES, "search_memories"):
            setattr(client, name, guarded_other(call))
    client.add_memory, client.write_document, client.search_memories = guarded_add, guarded_write, guarded_search
    client.forget_mirrored = only_when_saving(client.forget_mirrored)
    client.memory_guard_version = VERSION
    for name in _AUTOMATIC:
        setattr(provider, name, only_when_saving(getattr(provider, name)))

    # A mirrored note can be queued when the switch goes off, so look again when its turn comes.
    mirror = provider._mirror

    @functools.wraps(mirror)
    def guarded_mirror(self, forgets, add, *args, **kwargs):
        return mirror(self, forgets, add and (lambda: add() if saving() else None), *args, **kwargs)
    provider._mirror = guarded_mirror

    # A helper (subagent) that read work mail hands back a summary, so the chat that started it becomes private too.
    delegated = getattr(provider, "on_delegation", None)

    def guarded_delegation(self, task, result, *, child_session_id="", **kwargs):
        if not child_session_id:
            logger.warning("Supermemory guard: delegation missing child_session_id; marking parent session private")
            self._mark_private_session()
        elif self._load_private_session(child_session_id):
            self._mark_private_session()
        return delegated(self, task, result, child_session_id=child_session_id, **kwargs) if delegated else None
    provider.on_delegation = guarded_delegation
    plugin["_load_supermemory_config"] = guarded_config
    status = {"version": VERSION, "filter_ok": blocked is not None, "reason": reason}
    plugin["MEMORY_GUARD_STATUS"] = status
    return status
