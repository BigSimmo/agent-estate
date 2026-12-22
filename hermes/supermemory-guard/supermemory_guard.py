"""Shared patient filter in front of the Hermes Supermemory plugin (JOSA-1755).

`apply.py` adds a short block to the end of the plugin's `__init__.py`; that block loads this file and calls
`install(globals())`. Every text the plugin sends to Supermemory then goes through the shared filter from ai-rules
(`patient_filter.py` with `sensitive-patterns.json` beside it):

- a write that the filter flags is not sent at all (nothing is masked and sent);
- a search that the filter flags is not sent and finds nothing;
- if the filter is missing, broken, running on its built-in fallback patterns, or too old to pass the self-test,
  no write or search is sent;
- automatic saving is on only when the filter passed its self-test AND the config has `filtered_auto_capture: true`.
  The plugin's own `auto_capture` stays false in the config, so an update that drops the block leaves saving off.

Nothing here logs or raises with any of the text it checked.
"""

from __future__ import annotations

import functools
import importlib.util
import logging
from pathlib import Path
import re
from typing import Any, Callable

VERSION = 1
SWITCH = "filtered_auto_capture"
logger = logging.getLogger(__name__)

_WRITES = ("add_memory", "write_document")
_WRITE_NAME_RE = re.compile(r"^(?:add|batch|create|import|ingest|patch|post|put|remember|save|send|store|update|upload|write)", re.I)


class MemoryGuardBlocked(RuntimeError):
    """A Supermemory call was refused. The message never contains the text."""


def _self_test(check: Callable[[Any], dict]) -> str:
    """Made-up values only, put together here so that no file holds a whole one. Returns "" when the filter works."""
    number = "A" + "12" + "34" + "567"
    card = "2" + "123" + "45670" + "1"
    must_block = {
        "a name beside a hospital number": f"Patient: Jane Citizen, UMRN {number}",
        "a name and a hospital number in separate fields": {"name": "Jane Citizen", "umrn": number},
        "a Medicare number in JSON text": '{"medicareNumber": "' + card + '"}',
        "a Medicare number in a field": {"medicare": card},
        "a password": "password: " + "Zebra" + "-Quartz" + "-8841",
    }
    for label, value in must_block.items():
        if check(value).get("blocked") is not True:
            return f"it did not stop {label}"
    if check("The clinic roster is printed on blue paper every second Tuesday.").get("blocked") is not False:
        return "it stopped an ordinary sentence"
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

        problem = _self_test(check)
    except Exception as exc:  # any failure means "no filter"; the text of the error is not needed
        return None, f"patient filter could not be used ({type(exc).__name__})"
    if problem:
        return None, f"patient filter failed its self-test: {problem}"

    def blocked(value: Any) -> bool:
        # Anything but a clear "not blocked" counts as blocked.
        try:
            result = check(value)
            return not (isinstance(result, dict) and result.get("blocked") is False and not result.get("degraded"))
        except Exception:
            return True

    return blocked, ""


def install(plugin: dict, filter_path: Path | str) -> dict:
    """Wrap the plugin's client class and config loader in place. Raises when the plugin is not the shape we know."""
    client = plugin["_SupermemoryClient"]
    load_config, as_bool = plugin["_load_supermemory_config"], plugin["_as_bool"]
    if getattr(client, "memory_guard_version", None) is not None:
        raise RuntimeError("memory guard is already installed")
    for name in (*_WRITES, "search_memories"):
        if not callable(getattr(client, name, None)):
            raise RuntimeError(f"Supermemory client has no {name}")
    unknown = [n for n in vars(client) if _WRITE_NAME_RE.match(n) and n not in _WRITES and callable(getattr(client, n))]
    if unknown:
        raise RuntimeError(f"Supermemory client has writes this guard does not know: {', '.join(sorted(unknown))}")

    blocked, reason = load_check(Path(filter_path))
    if blocked is None:
        logger.error("Supermemory guard: %s; nothing will be sent and automatic saving is off", reason)

    def refuse(args: tuple, kwargs: dict) -> str:
        if blocked is None:
            return reason
        return "the patient filter stopped this text" if blocked([list(args), kwargs]) else ""

    add_memory, write_document, search = client.add_memory, client.write_document, client.search_memories

    @functools.wraps(add_memory)
    def guarded_add(self, *args, **kwargs):
        if why := refuse(args, kwargs):
            raise MemoryGuardBlocked(f"Not saved: {why}")
        return add_memory(self, *args, **kwargs)

    # Session capture resends the whole session and keeps a failed write for retry. A refusal is final, so it returns
    # normally: the plugin moves on, and nothing is kept or sent.
    @functools.wraps(write_document)
    def guarded_write(self, *args, **kwargs):
        if why := refuse(args, kwargs):
            logger.warning("Supermemory guard: session not saved: %s", why)
            return None
        return write_document(self, *args, **kwargs)

    @functools.wraps(search)
    def guarded_search(self, *args, **kwargs):
        if why := refuse(args, kwargs):
            logger.warning("Supermemory guard: search not sent: %s", why)
            return []
        return search(self, *args, **kwargs)

    @functools.wraps(load_config)
    def guarded_config(*args, **kwargs):
        config = load_config(*args, **kwargs)
        config["auto_capture"] = blocked is not None and as_bool(config.get(SWITCH), False)
        return config

    client.add_memory, client.write_document, client.search_memories = guarded_add, guarded_write, guarded_search
    client.memory_guard_version = VERSION
    plugin["_load_supermemory_config"] = guarded_config
    status = {"version": VERSION, "filter_ok": blocked is not None, "reason": reason}
    plugin["MEMORY_GUARD_STATUS"] = status
    return status
