#!/usr/bin/env python3
"""Browser Use API v4 extension commands for `bu_session.py`.

Provides:
- One-command app onboarding (`connect`, `integration-status`)
- Server-side domain guardrails (`network-policy-ensure`, `network-policy-list`)
- Cloud Workspaces & presigned file uploads (`workspace-list`, `workspace-create`,
  `workspace-upload`, `browser-upload`)
- Warm session queueing & cost controls (`session-queue`, `session-cost`, `session-cost-cap`)
- Run events & browser proxy controls (`v4-events`, `proxy-set`)

Stdlib only. Never prints presigned URLs, form fields, live URLs, CDP URLs, keys, or secrets.
"""
import json
import mimetypes
import os
import pathlib
import re
import sys
import urllib.error
import urllib.request
import uuid

DEFAULT_NETWORK_POLICY_NAME = "josh-hard-lines-blocklist"

HARD_LINE_BLOCKED_DOMAINS = (
    "health.wa.gov.au",
    "1password.com",
    "my.gov.au",
    "ato.gov.au",
    "ahpra.gov.au",
    "medicare.gov.au",
    "servicesaustralia.gov.au",
    "commbank.com.au",
    "nab.com.au",
    "anz.com",
    "anz.com.au",
    "westpac.com.au",
    "macquarie.com",
    "macquarie.com.au",
    "bankwest.com.au",
    "bendigobank.com.au",
    "ing.com.au",
    "suncorp.com.au",
    "outlook.live.com",
    "mail.google.com",
    "icloud.com",
    "mail.yahoo.com",
    "outlook.office.com",
    "paypal.com",
)

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
PROVIDER_RE = re.compile(r"^[a-z0-9_][a-z0-9_-]{0,63}$")

BROWSER_UPLOAD_CONTENT_TYPES = frozenset({
    "image/jpg",
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/svg+xml",
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "text/plain",
    "text/csv",
    "text/markdown",
})

_EXPLICIT_MIME_MAP = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".txt": "text/plain",
    ".csv": "text/csv",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".json": "application/json",
}

_SENSITIVE_DIR_PARTS = frozenset({
    "backups",
    "ai-rules",
    "ai-rules-vault",
    ".ssh",
    ".aws",
})
_SENSITIVE_EXACT_NAMES = frozenset({".env", "auth.json"})
_SENSITIVE_EXTS = (".key", ".pem", ".pfx", ".p12", ".dpapi", ".kdbx")


def _bu():
    try:
        import bu_session
        return bu_session
    except ImportError:
        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        import bu_session
        return bu_session


def _validate_uuid(val, label):
    s = (val or "").strip() if isinstance(val, str) else ""
    if not UUID_RE.fullmatch(s):
        sys.exit(f"Refusing {label}: invalid UUID {val!r}.")
    return s.lower()


def _validate_provider(provider):
    p = (provider or "").strip().lower() if isinstance(provider, str) else ""
    if not PROVIDER_RE.fullmatch(p):
        sys.exit(f"Refusing integration command: invalid provider slug {provider!r}.")
    return p


def parse_uuid_list(raw_values, label, *, max_items=20):
    """Parse list/comma-separated UUID strings into validated lowercase UUIDs."""
    items = raw_values if isinstance(raw_values, (list, tuple)) else [raw_values]
    out = []
    seen = set()
    for raw in items:
        if not raw:
            continue
        for token in str(raw).split(","):
            tok = token.strip()
            if not tok:
                continue
            uid = _validate_uuid(tok, label)
            if uid not in seen:
                seen.add(uid)
                out.append(uid)
    if len(out) > max_items:
        sys.exit(f"Refusing {label}: at most {max_items} UUIDs allowed.")
    return out


def network_policy_cache_path():
    env_path = os.environ.get("BU_NETWORK_POLICY_CACHE")
    if env_path and env_path.strip():
        return pathlib.Path(env_path.strip())
    return pathlib.Path.home() / ".config" / "browser-harness" / "bu-network-policy.json"


def resolve_network_policy_id(explicit=None, disabled=False):
    """Resolve networkPolicyId from CLI flag, env override, or local cache file."""
    if disabled:
        return None
    if explicit is not None:
        return _validate_uuid(explicit, "--network-policy")
    env_id = os.environ.get("BU_NETWORK_POLICY_ID")
    if env_id is not None:
        cleaned = env_id.strip()
        if cleaned.lower() in ("", "none", "0", "off", "false"):
            return None
        return _validate_uuid(cleaned, "BU_NETWORK_POLICY_ID")
    cache_path = network_policy_cache_path()
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        cached_id = data.get("id") if isinstance(data, dict) else None
        if isinstance(cached_id, str) and UUID_RE.fullmatch(cached_id.strip()):
            return cached_id.strip().lower()
    except Exception:
        pass
    return None


def _is_sensitive_path(path_obj, raw_str=""):
    candidates = [path_obj.as_posix().lower()]
    if raw_str:
        candidates.append(str(raw_str).replace("\\", "/").lower())
    for posix in candidates:
        if posix == "d:/secrets" or posix.startswith("d:/secrets/") or "/.config/browser-harness/" in posix or posix.endswith("/.config/browser-harness"):
            return True
    for part in path_obj.parts:
        if part.lower() in _SENSITIVE_DIR_PARTS:
            return True
    name_low = path_obj.name.lower()
    if name_low in _SENSITIVE_EXACT_NAMES or name_low.startswith(".env."):
        return True
    if name_low.endswith(_SENSITIVE_EXTS):
        return True
    if name_low.startswith(("id_rsa", "id_ed25519")):
        return True
    return False


def _validate_upload_file(file_path, *, max_bytes=52428800, allowed_mime_types=None):
    """Validate upload file path is safe, non-sensitive, bounded in size, and allowed MIME."""
    if not file_path or not isinstance(file_path, str) or not file_path.strip():
        sys.exit("Refusing upload: --file path is missing.")
    raw = pathlib.Path(file_path.strip())
    try:
        resolved = raw.resolve()
    except Exception:
        resolved = raw
    if _is_sensitive_path(resolved, file_path) or _is_sensitive_path(raw, file_path):
        sys.exit(f"Refusing upload: sensitive file or directory ({raw.name}).")
    if not resolved.exists() or not resolved.is_file():
        sys.exit(f"Refusing upload: file does not exist ({file_path}).")
    size = resolved.stat().st_size
    if size < 1 or size > max_bytes:
        sys.exit(f"Refusing upload: file size {size} bytes out of allowed range (1..{max_bytes}).")
    ext = resolved.suffix.lower()
    mime = _EXPLICIT_MIME_MAP.get(ext) or mimetypes.guess_type(resolved.name)[0] or "application/octet-stream"
    if allowed_mime_types is not None and mime not in allowed_mime_types:
        sys.exit(f"Refusing upload: unsupported contentType {mime!r} for browser-upload.")
    return resolved, resolved.name, mime, size


def cmd_connect(provider):
    bu = _bu()
    slug = _validate_provider(provider)
    st = bu.call("GET", f"/api/v4/integrations/{slug}/status")
    if isinstance(st, dict) and st.get("is_connected"):
        out = {
            "provider": st.get("provider") or slug,
            "is_connected": True,
            "already_connected": True,
        }
        print(json.dumps(out, indent=2))
        return out
    auth = bu.call("POST", f"/api/v4/integrations/{slug}/authorize", {})
    redirect_url = auth.get("redirect_url") if isinstance(auth, dict) else None
    if not isinstance(redirect_url, str) or not redirect_url.startswith("https://"):
        sys.exit(f"Invalid authorize redirect_url for {slug}.")
    out = {
        "provider": auth.get("provider") or slug,
        "is_connected": False,
        "authorize_url": redirect_url,
    }
    print(json.dumps(out, indent=2))
    return out


def cmd_integration_status(provider):
    bu = _bu()
    slug = _validate_provider(provider)
    st = bu.call("GET", f"/api/v4/integrations/{slug}/status")
    out = {
        "provider": (st.get("provider") if isinstance(st, dict) else None) or slug,
        "is_connected": bool(isinstance(st, dict) and st.get("is_connected")),
    }
    print(json.dumps(out, indent=2))
    return out


def cmd_integrations_search(query="", limit=20, connected_only=False):
    bu = _bu()
    try:
        lim = int(limit)
    except Exception:
        sys.exit(f"Refusing integrations-search: invalid --limit {limit!r}.")
    if lim < 1 or lim > 100:
        sys.exit("Refusing integrations-search: --limit must be 1..100.")
    q = (query or "").strip().lower() if isinstance(query, str) else ""
    if not q and not connected_only:
        sys.exit("Refusing integrations-search: provide a query or --connected-only.")
    res = bu.call("GET", "/api/v4/integrations")
    items = res.get("integrations", []) if isinstance(res, dict) else []
    matches = []
    for item in items:
        if not isinstance(item, dict):
            continue
        is_conn = bool(item.get("is_connected"))
        if connected_only and not is_conn:
            continue
        if q:
            hay = " ".join(
                str(item.get(k) or "")
                for k in ("provider", "display_name", "category", "description")
            ).lower()
            if q not in hay:
                continue
        matches.append({
            "provider": item.get("provider"),
            "display_name": item.get("display_name"),
            "category": item.get("category"),
            "is_connected": is_conn,
            "auth_type": item.get("auth_type"),
        })
    matches.sort(key=lambda x: (not x["is_connected"], str(x.get("provider") or "").lower()))
    out = {
        "query": q,
        "total_matches": len(matches),
        "shown": min(len(matches), lim),
        "integrations": matches[:lim],
    }
    print(json.dumps(out, indent=2))
    return out


def _list_all_network_policies(bu):
    items = []
    for page in range(1, 20):
        res = bu.call("GET", f"/api/v4/network-policies?pageSize=100&pageNumber={page}")
        batch = res.get("items", []) if isinstance(res, dict) else []
        items.extend(batch)
        if len(batch) < 100:
            break
    return items


def cmd_network_policy_list():
    bu = _bu()
    items = _list_all_network_policies(bu)
    out = [
        {
            "id": x.get("id"),
            "name": x.get("name"),
            "defaultAction": x.get("defaultAction"),
            "blocked_domains_count": len(((x.get("block") or {}).get("domains") or [])),
            "version": x.get("version"),
        }
        for x in items
        if isinstance(x, dict)
    ]
    print(json.dumps(out, indent=2))
    return out


def cmd_network_policy_ensure(name=DEFAULT_NETWORK_POLICY_NAME):
    bu = _bu()
    policy_name = (name or DEFAULT_NETWORK_POLICY_NAME).strip()
    if not policy_name or len(policy_name) > 100:
        sys.exit("Refusing network-policy-ensure: invalid policy name (1..100 chars).")
    desired = list(HARD_LINE_BLOCKED_DOMAINS)
    existing = None
    for item in _list_all_network_policies(bu):
        if isinstance(item, dict) and item.get("name") == policy_name:
            existing = item
            break

    if existing:
        existing_domains = set(((existing.get("block") or {}).get("domains") or []))
        if existing.get("defaultAction") == "allow" and existing_domains == set(desired):
            res = existing
            action = "unchanged"
        else:
            res = bu.call(
                "PATCH",
                f"/api/v4/network-policies/{existing['id']}",
                {"defaultAction": "allow", "block": {"domains": desired}},
            )
            action = "updated"
    else:
        res = bu.call(
            "POST",
            "/api/v4/network-policies",
            {"name": policy_name, "defaultAction": "allow", "block": {"domains": desired}},
        )
        action = "created"

    pid = _validate_uuid(res.get("id"), "network policy response")
    cache_file = network_policy_cache_path()
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_text(
        json.dumps(
            {
                "id": pid,
                "name": res.get("name") or policy_name,
                "version": res.get("version"),
                "blocked_domains_count": len(((res.get("block") or {}).get("domains") or desired)),
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    out = {
        "id": pid,
        "name": res.get("name") or policy_name,
        "defaultAction": res.get("defaultAction") or "allow",
        "blocked_domains_count": len(((res.get("block") or {}).get("domains") or desired)),
        "version": res.get("version"),
        "action": action,
        "cache_path": str(cache_file),
    }
    print(json.dumps(out, indent=2))
    return out


def cmd_workspace_list():
    bu = _bu()
    res = bu.call("GET", "/api/v4/workspaces?pageSize=100&pageNumber=1")
    items = res.get("items", []) if isinstance(res, dict) else []
    out = [
        {
            "id": x.get("id"),
            "name": x.get("name"),
            "archived": x.get("archived"),
            "createdAt": x.get("createdAt"),
            "updatedAt": x.get("updatedAt"),
        }
        for x in items
        if isinstance(x, dict)
    ]
    print(json.dumps(out, indent=2))
    return out


def cmd_workspace_create(name=None):
    bu = _bu()
    body = {}
    if name is not None:
        cleaned = name.strip()
        if not cleaned or len(cleaned) > 100:
            sys.exit("Refusing workspace-create: --name must be 1..100 characters.")
        body["name"] = cleaned
    res = bu.call("POST", "/api/v4/workspaces", body)
    out = {k: res.get(k) for k in ("id", "name", "archived", "createdAt", "updatedAt")}
    print(json.dumps(out, indent=2))
    return out


def _put_presigned_file(upload_url, data_bytes, content_type):
    if not isinstance(upload_url, str) or not upload_url.startswith("https://"):
        sys.exit("Refusing upload: invalid presigned uploadUrl scheme.")
    req = urllib.request.Request(
        upload_url,
        data=data_bytes,
        method="PUT",
        headers={
            "Content-Type": content_type,
            "Content-Length": str(len(data_bytes)),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return getattr(resp, "status", 200)
    except urllib.error.HTTPError as e:
        sys.exit(f"Presigned workspace upload failed with HTTP {e.code}.")


def _post_presigned_multipart(upload_url, fields, file_name, data_bytes, content_type):
    if not isinstance(upload_url, str) or not upload_url.startswith("https://"):
        sys.exit("Refusing browser-upload: invalid presigned upload URL scheme.")
    boundary = f"----buUpload{uuid.uuid4().hex}"
    chunks = []
    for k, v in (fields or {}).items():
        safe_k = str(k).replace('"', "")
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(f'Content-Disposition: form-data; name="{safe_k}"\r\n\r\n'.encode("utf-8"))
        chunks.append(str(v).encode("utf-8"))
        chunks.append(b"\r\n")
    safe_fn = file_name.replace('"', "").replace("\r", "").replace("\n", "")
    chunks.append(f"--{boundary}\r\n".encode("ascii"))
    chunks.append(
        f'Content-Disposition: form-data; name="file"; filename="{safe_fn}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n".encode("utf-8")
    )
    chunks.append(data_bytes)
    chunks.append(f"\r\n--{boundary}--\r\n".encode("ascii"))
    body = b"".join(chunks)
    req = urllib.request.Request(
        upload_url,
        data=body,
        method="POST",
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Content-Length": str(len(body)),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return getattr(resp, "status", 204)
    except urllib.error.HTTPError as e:
        sys.exit(f"Presigned browser upload failed with HTTP {e.code}.")


def cmd_workspace_upload(workspace_id, file_path, no_override=False):
    bu = _bu()
    wid = _validate_uuid(workspace_id, "workspace_id")
    resolved, name, mime, size = _validate_upload_file(file_path)
    meta = bu.call(
        "POST",
        f"/api/v4/workspaces/{wid}/files/upload",
        {
            "files": [{"name": name, "contentType": mime, "size": size}],
            "allowOverrides": not bool(no_override),
        },
    )
    items = meta.get("files") if isinstance(meta, dict) else None
    if not isinstance(items, list) or not items:
        sys.exit("Invalid workspace upload response (missing files entry).")
    entry = items[0]
    data_bytes = resolved.read_bytes()
    if len(data_bytes) != size:
        sys.exit("File size changed during upload; aborting.")
    _put_presigned_file(entry.get("uploadUrl"), data_bytes, mime)
    out = {
        "workspace_id": wid,
        "file_id": entry.get("id"),
        "name": entry.get("name") or name,
        "stored_name": entry.get("storedName"),
        "path": entry.get("path"),
        "content_type": mime,
        "size": size,
        "will_override": bool(entry.get("willOverride")),
        "uploaded": True,
    }
    print(json.dumps(out, indent=2))
    return out


def cmd_browser_upload(browser_id, file_path):
    bu = _bu()
    bid = _validate_uuid(browser_id, "browser_id")
    resolved, name, mime, size = _validate_upload_file(
        file_path, allowed_mime_types=BROWSER_UPLOAD_CONTENT_TYPES
    )
    try:
        with bu._allow_http_error():
            meta = bu.call(
                "POST",
                f"/api/v4/browsers/{bid}/files",
                {"fileName": name, "contentType": mime, "sizeBytes": size},
            )
    except urllib.error.HTTPError as e:
        if e.code == 404:
            sys.exit(
                "HTTP 404 on POST /api/v4/browsers/{id}/files (not enabled on Browser Use Cloud production). "
                "Use `bu-session workspace-upload <workspace_id> --file <path>` + `v4-run --attach-file <file_id>`, "
                "or upload through a live form input via CDP/browser_exec."
            )
        sys.exit(bu._http_error_msg(e, "POST", f"/api/v4/browsers/{bid}/files"))
    if not isinstance(meta, dict) or not meta.get("url"):
        sys.exit("Invalid browser upload response.")
    data_bytes = resolved.read_bytes()
    if len(data_bytes) != size:
        sys.exit("File size changed during upload; aborting.")
    _post_presigned_multipart(
        meta.get("url"),
        meta.get("fields") or {},
        meta.get("fileName") or name,
        data_bytes,
        mime,
    )
    out = {
        "browser_id": bid,
        "file_name": meta.get("fileName") or name,
        "content_type": mime,
        "size_bytes": size,
        "uploaded": True,
    }
    print(json.dumps(out, indent=2))
    return out


def cmd_session_queue(session_id, text, interrupt=False, attach_files=None):
    bu = _bu()
    sid = _validate_uuid(session_id, "session_id")
    msg = (text or "").strip() if isinstance(text, str) else ""
    if not msg:
        sys.exit("Refusing session-queue: --text must not be empty.")
    payload = {"text": msg, "interrupt": bool(interrupt)}
    if attach_files:
        payload["attachedFileIds"] = parse_uuid_list(attach_files, "session-queue --attach-file")
    res = bu.call("POST", f"/api/v4/sessions/{sid}/queue", payload)
    out = {k: res.get(k) for k in ("id", "sessionId", "runId", "mode", "status")}
    print(json.dumps(out, indent=2))
    return out


def cmd_session_cost(session_id):
    bu = _bu()
    sid = _validate_uuid(session_id, "session_id")
    res = bu.call("GET", f"/api/v4/sessions/{sid}/cost")
    print(json.dumps(res, indent=2))
    return res


def cmd_session_cost_cap(session_id, max_cost=None):
    """Read-only session cost-cap inspection (L4-09: per-run/per-session cap mutation disabled)."""
    bu = _bu()
    sid = _validate_uuid(session_id, "session_id")
    if max_cost is not None:
        sys.exit("Refusing session-cost-cap mutation: L4-09 enforces zero per-run/per-session spend caps.")
    res = bu.call("GET", f"/api/v4/sessions/{sid}/cost-cap")
    print(json.dumps(res, indent=2))
    return res


_EVENT_WS_RE = re.compile(r"wss?://[^\s\"'<>]+", re.IGNORECASE)
_EVENT_SENSITIVE_URL_RE = re.compile(
    r"https?://[^\s\"'<>]*(?:live[_-]?view|live\.|cdp\d*\.|presigned|signature|x-amz-|token=|secret=|api_?key=)[^\s\"'<>]*",
    re.IGNORECASE,
)
_EVENT_KV_RE = re.compile(
    r"(?i)\b(?:live_view_url|liveUrl|cdpUrl|presigned_?url|uploadUrl|api_?key|access_?token|refresh_?token|auth_?token|client_?secret|password|token|secret)\b\s*[:=]\s*[\"']?[^\s\"',}]+[\"']?"
)
_EVENT_FIELD_NAME_RE = re.compile(r"(?i)\b(?:live_view_url|liveUrl|cdpUrl)\b")
_EVENT_TOKEN_RE = re.compile(r"\b(?:bu|sk|op|ghp)_[A-Za-z0-9_-]{8,}\b")
_EVENT_BEARER_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
_EVENT_QUERY_SECRET_RE = re.compile(
    r"([?&](?:token|secret|key|api_key|apikey|sig|signature|x-amz-signature|wss)=)[^&\s\"'<>]+",
    re.IGNORECASE,
)


def _sanitize_event_str(val, *, max_len=None):
    """Strip live/CDP URLs, wss:// links, and token/secret patterns from event strings."""
    if val is None:
        return None
    if isinstance(val, (dict, list)):
        s = json.dumps(val, ensure_ascii=False)
    else:
        s = str(val)
    s = _EVENT_WS_RE.sub("[redacted]", s)
    s = _EVENT_SENSITIVE_URL_RE.sub("[redacted]", s)
    s = _EVENT_QUERY_SECRET_RE.sub(r"\1[redacted]", s)
    s = _EVENT_KV_RE.sub("[redacted]", s)
    s = _EVENT_FIELD_NAME_RE.sub("[redacted]", s)
    s = _EVENT_BEARER_RE.sub("Bearer [redacted]", s)
    s = _EVENT_TOKEN_RE.sub("[redacted]", s)
    if max_len is not None and len(s) > max_len:
        s = s[:max_len]
    return s


def cmd_v4_events(run_id, limit=30):
    """Fetch and print sanitized run events (capped to 1..100, text max 200 chars)."""
    bu = _bu()
    rid = _validate_uuid(run_id, "run_id")
    if isinstance(limit, bool):
        sys.exit(f"Refusing v4-events: invalid --limit {limit!r}.")
    try:
        lim = int(limit)
    except Exception:
        sys.exit(f"Refusing v4-events: invalid --limit {limit!r}.")
    if lim < 1 or lim > 100:
        sys.exit("Refusing v4-events: --limit must be 1..100.")
    res = bu.call("GET", f"/api/v4/runs/{rid}/events")
    if isinstance(res, list):
        raw_events = res
    elif isinstance(res, dict):
        raw_events = res.get("events")
        if raw_events is None:
            raw_events = res.get("items")
        if raw_events is None:
            raw_events = res.get("data")
        if not isinstance(raw_events, list):
            raw_events = []
    else:
        raw_events = []

    events = []
    for ev in raw_events[:lim]:
        if not isinstance(ev, dict):
            continue
        raw_text = ev.get("text")
        if raw_text is None:
            raw_text = ev.get("message")
        if raw_text is None:
            raw_text = ev.get("content")
        if raw_text is None:
            raw_text = ev.get("summary")
        if raw_text is None:
            raw_text = ev.get("detail")
        sanitized_text = _sanitize_event_str(raw_text, max_len=200) if raw_text is not None else ""
        events.append({
            "id": _sanitize_event_str(ev.get("id") or ev.get("eventId")),
            "ts": _sanitize_event_str(ev.get("ts") or ev.get("timestamp") or ev.get("createdAt")),
            "type": _sanitize_event_str(ev.get("type") or ev.get("eventType")),
            "tool": _sanitize_event_str(ev.get("tool") or ev.get("toolName") or ev.get("action")),
            "status": _sanitize_event_str(ev.get("status")),
            "text": sanitized_text,
        })
    out = {
        "run_id": rid,
        "count": len(events),
        "events": events,
    }
    print(json.dumps(out, indent=2))
    return out


def cmd_proxy_set(browser_id, mode):
    """Update a browser session's proxy country code (au, us, or none)."""
    bu = _bu()
    bid = _validate_uuid(browser_id, "browser_id")
    m = (mode or "").strip().lower() if isinstance(mode, str) else ""
    if m not in ("au", "us", "none"):
        sys.exit(f"Refusing proxy-set: invalid mode {mode!r} (expected au, us, or none).")
    proxy_code = None if m == "none" else m
    res = bu.call("PATCH", f"/api/v4/browsers/{bid}/proxy", {"proxyCountryCode": proxy_code})
    res_dict = res if isinstance(res, dict) else {}
    out = {
        "id": res_dict.get("id") or bid,
        "browser_id": bid,
        "proxyCountryCode": res_dict.get("proxyCountryCode") if "proxyCountryCode" in res_dict else proxy_code,
    }
    if res_dict.get("status") is not None:
        out["status"] = res_dict.get("status")
    print(json.dumps(out, indent=2))
    return out


def register_v4_extras_commands(sp, handlers):
    """Register Browser Use v4 integration, guardrail, workspace, upload, and session commands."""
    cp = sp.add_parser("connect")
    cp.add_argument("provider")
    handlers["connect"] = lambda a: cmd_connect(a.provider)

    ip = sp.add_parser("integration-status")
    ip.add_argument("provider")
    handlers["integration-status"] = lambda a: cmd_integration_status(a.provider)

    isr = sp.add_parser("integrations-search")
    isr.add_argument("query", nargs="?", default="")
    isr.add_argument("--limit", type=int, default=20)
    isr.add_argument("--connected-only", action="store_true")
    handlers["integrations-search"] = lambda a: cmd_integrations_search(a.query, a.limit, a.connected_only)

    npe = sp.add_parser("network-policy-ensure")
    npe.add_argument("--name", default=DEFAULT_NETWORK_POLICY_NAME)
    handlers["network-policy-ensure"] = lambda a: cmd_network_policy_ensure(a.name)

    sp.add_parser("network-policy-list")
    handlers["network-policy-list"] = lambda a: cmd_network_policy_list()

    sp.add_parser("workspace-list")
    handlers["workspace-list"] = lambda a: cmd_workspace_list()

    wc = sp.add_parser("workspace-create")
    wc.add_argument("--name", default=None)
    handlers["workspace-create"] = lambda a: cmd_workspace_create(a.name)

    wu = sp.add_parser("workspace-upload")
    wu.add_argument("id")
    wu.add_argument("--file", required=True)
    wu.add_argument("--no-override", action="store_true")
    handlers["workspace-upload"] = lambda a: cmd_workspace_upload(a.id, a.file, a.no_override)

    bu_up = sp.add_parser("browser-upload")
    bu_up.add_argument("id")
    bu_up.add_argument("--file", required=True)
    handlers["browser-upload"] = lambda a: cmd_browser_upload(a.id, a.file)

    sq = sp.add_parser("session-queue")
    sq.add_argument("id")
    sq.add_argument("--text", required=True)
    sq.add_argument("--interrupt", action="store_true")
    sq.add_argument("--attach-file", action="append", default=None)
    handlers["session-queue"] = lambda a: cmd_session_queue(a.id, a.text, a.interrupt, a.attach_file)

    sc = sp.add_parser("session-cost")
    sc.add_argument("id")
    handlers["session-cost"] = lambda a: cmd_session_cost(a.id)

    scc = sp.add_parser("session-cost-cap")
    scc.add_argument("id")
    scc.add_argument("--max-cost", type=float, default=None)
    handlers["session-cost-cap"] = lambda a: cmd_session_cost_cap(a.id, a.max_cost)

    ve = sp.add_parser("v4-events")
    ve.add_argument("id")
    ve.add_argument("--limit", type=int, default=30)
    handlers["v4-events"] = lambda a: cmd_v4_events(a.id, a.limit)

    ps = sp.add_parser("proxy-set")
    ps.add_argument("id")
    ps.add_argument("mode", choices=("au", "us", "none"))
    handlers["proxy-set"] = lambda a: cmd_proxy_set(a.id, a.mode)
