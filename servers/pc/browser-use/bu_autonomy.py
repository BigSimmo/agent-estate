#!/usr/bin/env python3
"""Autonomous browser subcommands for Browser Use Cloud (`bu_session.py`).

Registered via `register_autonomy_commands(sp, handlers)`. Stdlib only.
Never reads, prints, logs, or exposes API keys, tokens, passwords, liveUrl,
cdpUrl, cookies, storage, or input `.value` contents.
"""
import base64
import contextlib
import io
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import bu_session
except ImportError:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import bu_session

_SENSITIVE_TYPE_FIELD_RE = re.compile(
    r"otp|totp|2fa|passcode|verification.?code",
    re.IGNORECASE,
)

_KEY_SPECS = {
    "enter": {"key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13},
    "escape": {"key": "Escape", "code": "Escape", "windowsVirtualKeyCode": 27, "nativeVirtualKeyCode": 27},
    "esc": {"key": "Escape", "code": "Escape", "windowsVirtualKeyCode": 27, "nativeVirtualKeyCode": 27},
    "tab": {"key": "Tab", "code": "Tab", "windowsVirtualKeyCode": 9, "nativeVirtualKeyCode": 9},
    "backspace": {"key": "Backspace", "code": "Backspace", "windowsVirtualKeyCode": 8, "nativeVirtualKeyCode": 8},
    "delete": {"key": "Delete", "code": "Delete", "windowsVirtualKeyCode": 46, "nativeVirtualKeyCode": 46},
    "space": {"key": " ", "code": "Space", "windowsVirtualKeyCode": 32, "nativeVirtualKeyCode": 32, "text": " "},
    "arrowup": {"key": "ArrowUp", "code": "ArrowUp", "windowsVirtualKeyCode": 38, "nativeVirtualKeyCode": 38},
    "arrowdown": {"key": "ArrowDown", "code": "ArrowDown", "windowsVirtualKeyCode": 40, "nativeVirtualKeyCode": 40},
    "arrowleft": {"key": "ArrowLeft", "code": "ArrowLeft", "windowsVirtualKeyCode": 37, "nativeVirtualKeyCode": 37},
    "arrowright": {"key": "ArrowRight", "code": "ArrowRight", "windowsVirtualKeyCode": 39, "nativeVirtualKeyCode": 39},
    "home": {"key": "Home", "code": "Home", "windowsVirtualKeyCode": 36, "nativeVirtualKeyCode": 36},
    "end": {"key": "End", "code": "End", "windowsVirtualKeyCode": 35, "nativeVirtualKeyCode": 35},
    "pageup": {"key": "PageUp", "code": "PageUp", "windowsVirtualKeyCode": 33, "nativeVirtualKeyCode": 33},
    "pagedown": {"key": "PageDown", "code": "PageDown", "windowsVirtualKeyCode": 34, "nativeVirtualKeyCode": 34},
}

_SNAPSHOT_JS = r"""(function(maxItems) {
  var cap = (typeof maxItems === 'number' && maxItems > 0) ? Math.floor(maxItems) : 60;
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var ecs = getComputedStyle(el);
    if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
    return true;
  }
  function normSpace(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }
  function escIdent(s) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    return String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }
  function escAttr(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }
  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    var tag = (el.tagName || '').toLowerCase();
    if (el.id) return '#' + escIdent(el.id);
    var dt = el.getAttribute('data-testid');
    if (dt) return tag + '[data-testid="' + escAttr(dt) + '"]';
    var name = el.getAttribute('name');
    if (name) return tag + '[name="' + escAttr(name) + '"]';
    var aria = el.getAttribute('aria-label');
    if (aria) return tag + '[aria-label="' + escAttr(aria.slice(0, 80)) + '"]';
    var parts = [];
    var cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      var t = (cur.tagName || '').toLowerCase();
      if (cur.id) {
        parts.unshift('#' + escIdent(cur.id));
        break;
      }
      var idx = 1;
      var sib = cur.previousElementSibling;
      while (sib) {
        if ((sib.tagName || '').toLowerCase() === t) idx++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(t + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  var headings = [];
  var hEls = document.querySelectorAll('h1,h2,h3,[role="heading"]');
  for (var i = 0; i < hEls.length && headings.length < cap; i++) {
    if (!isVisible(hEls[i])) continue;
    var htxt = normSpace(hEls[i].innerText || hEls[i].textContent).slice(0, 200);
    if (htxt) headings.push({tag: (hEls[i].tagName || '').toLowerCase(), text: htxt});
  }
  var alerts = [];
  var seenAlerts = {};
  var aEls = document.querySelectorAll('[role="alert"],[role="status"],[aria-live="assertive"],[aria-live="polite"],dialog[open],[role="dialog"],.alert,.error,.warning');
  for (var a = 0; a < aEls.length && alerts.length < cap; a++) {
    if (!isVisible(aEls[a])) continue;
    var atxt = normSpace(aEls[a].innerText || aEls[a].textContent).slice(0, 300);
    if (atxt && !seenAlerts[atxt]) {
      seenAlerts[atxt] = true;
      alerts.push(atxt);
    }
  }
  var buttons = [];
  var bEls = document.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]');
  for (var b = 0; b < bEls.length && buttons.length < cap; b++) {
    var bel = bEls[b];
    if (!isVisible(bel)) continue;
    var btag = (bel.tagName || '').toLowerCase();
    var btype = (bel.getAttribute('type') || (btag === 'button' ? 'button' : '')).toLowerCase();
    var baria = normSpace(bel.getAttribute('aria-label') || '');
    var btxt = normSpace(bel.innerText || bel.textContent || (btag === 'input' ? bel.getAttribute('value') : '') || baria).slice(0, 120);
    buttons.push({
      text: btxt,
      type: btype,
      disabled: !!bel.disabled,
      ariaLabel: baria,
      selector: buildSelector(bel)
    });
  }
  var links = [];
  var lEls = document.querySelectorAll('a[href]');
  for (var l = 0; l < lEls.length && links.length < cap; l++) {
    var lel = lEls[l];
    if (!isVisible(lel)) continue;
    var ltxt = normSpace(lel.innerText || lel.textContent || lel.getAttribute('aria-label') || '').slice(0, 160);
    links.push({
      text: ltxt,
      href: lel.getAttribute('href') || '',
      selector: buildSelector(lel)
    });
  }
  var inputs = [];
  var iEls = document.querySelectorAll('input,textarea,select');
  for (var k = 0; k < iEls.length && inputs.length < cap; k++) {
    var iel = iEls[k];
    var itag = (iel.tagName || '').toLowerCase();
    var itype = itag === 'input' ? (iel.getAttribute('type') || iel.type || 'text').toLowerCase() : itag;
    inputs.push({
      tag: itag,
      type: itype,
      name: iel.getAttribute('name') || '',
      id: iel.id || '',
      placeholder: iel.getAttribute('placeholder') || '',
      ariaLabel: iel.getAttribute('aria-label') || '',
      selector: buildSelector(iel),
      visible: isVisible(iel)
    });
  }
  var preview = document.body ? normSpace(document.body.innerText || document.body.textContent).slice(0, 1500) : '';
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    headings: headings,
    alerts: alerts,
    buttons: buttons,
    links: links,
    inputs: inputs,
    text_preview: preview
  };
})"""

_CLICK_TARGET_JS = r"""(function(args) {
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var ecs = getComputedStyle(el);
    if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
    return true;
  }
  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }
  var target = null;
  if (args && args.selector) {
    var matches = document.querySelectorAll(args.selector);
    for (var i = 0; i < matches.length; i++) {
      if (isVisible(matches[i])) {
        target = matches[i];
        break;
      }
    }
  } else if (args && args.text) {
    var needle = norm(args.text).toLowerCase();
    var interactive = document.querySelectorAll('a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],input[type="submit"],input[type="button"],label,summary');
    var partial = null;
    for (var j = 0; j < interactive.length; j++) {
      var el = interactive[j];
      if (!isVisible(el)) continue;
      var txt = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('value') || '').toLowerCase();
      if (!txt) continue;
      if (txt === needle) { target = el; break; }
      if (!partial && txt.indexOf(needle) !== -1) partial = el;
    }
    if (!target) target = partial;
    if (!target) {
      var all = document.querySelectorAll('*');
      var best = null;
      for (var m = 0; m < all.length; m++) {
        var cand = all[m];
        if (!isVisible(cand)) continue;
        var tag = (cand.tagName || '').toLowerCase();
        if (tag === 'html' || tag === 'body' || tag === 'script' || tag === 'style') continue;
        var ctxt = norm(cand.innerText || cand.textContent || '').toLowerCase();
        if (!ctxt) continue;
        if (ctxt === needle) { target = cand; }
        else if (ctxt.indexOf(needle) !== -1) { best = cand; }
      }
      if (!target) target = best;
    }
  }
  if (!target) return {found: false};
  if (args && args.domClick) {
    if (typeof target.click === 'function') target.click();
    return {found: true, clicked: true};
  }
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({block: 'center', inline: 'center'});
  }
  var r = target.getBoundingClientRect();
  return {
    found: true,
    x: r.left + r.width / 2,
    y: r.top + r.height / 2
  };
})"""

_INSPECT_INPUT_JS = r"""(function(selector) {
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  var matches = document.querySelectorAll(selector);
  var el = null;
  for (var i = 0; i < matches.length; i++) {
    if (isVisible(matches[i])) { el = matches[i]; break; }
  }
  if (!el && matches.length > 0) el = matches[0];
  if (!el) return {found: false};
  return {
    found: true,
    tag: (el.tagName || '').toLowerCase(),
    type: (el.getAttribute('type') || el.type || '').toLowerCase(),
    autocomplete: (el.getAttribute('autocomplete') || el.autocomplete || '').trim().toLowerCase(),
    name: el.getAttribute('name') || '',
    id: el.id || '',
    ariaLabel: el.getAttribute('aria-label') || '',
    placeholder: el.getAttribute('placeholder') || ''
  };
})"""

_TYPE_VALUE_JS = r"""(function(args) {
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  var matches = document.querySelectorAll(args.selector);
  var el = null;
  for (var i = 0; i < matches.length; i++) {
    if (isVisible(matches[i])) { el = matches[i]; break; }
  }
  if (!el && matches.length > 0) el = matches[0];
  if (!el) return {typed: false};
  if (typeof el.focus === 'function') el.focus();
  var tag = (el.tagName || '').toLowerCase();
  var proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  var desc = Object.getOwnPropertyDescriptor(proto, 'value');
  var setter = desc && desc.set;
  var nextVal = args.clear ? args.text : ((el.value || '') + args.text);
  if (setter && (tag === 'input' || tag === 'textarea')) {
    setter.call(el, nextVal);
  } else {
    el.value = nextVal;
  }
  el.dispatchEvent(new Event('input', {bubbles: true}));
  el.dispatchEvent(new Event('change', {bubbles: true}));
  return {typed: true};
})"""

_WAIT_FOR_JS = r"""(function(args) {
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var ecs = getComputedStyle(el);
    if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
    return true;
  }
  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }
  if (args && args.selector) {
    var els = document.querySelectorAll(args.selector);
    for (var i = 0; i < els.length; i++) {
      if (isVisible(els[i])) return true;
    }
    return false;
  }
  if (args && args.text) {
    var needle = norm(args.text).toLowerCase();
    var all = document.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      if (!isVisible(el)) continue;
      var txt = norm(el.innerText || el.textContent || '').toLowerCase();
      if (txt.indexOf(needle) !== -1) return true;
    }
    return false;
  }
  return false;
})"""

_DISMISS_BANNERS_JS = r"""(function() {
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    if (el.disabled) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var ecs = getComputedStyle(el);
    if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
    return true;
  }
  function norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  }
  var forbidRe = /(?:oauth|consent|authorize|allow\s+access|pay|purchase|checkout|delete|remove|confirm|submit|sign\s*in|log\s*in)/i;
  var allowRe = /^(?:accept|accept all|got it|dismiss|close|no thanks|reject all)$/i;
  var containers = document.querySelectorAll(
    'dialog[open],[role="dialog"],[role="alertdialog"],[id*="cookie" i],[class*="cookie" i],[id*="banner" i],[class*="banner" i],[id*="newsletter" i],[class*="newsletter" i],[id*="modal" i],[class*="modal" i]'
  );
  var clicked = [];
  var count = 0;
  for (var c = 0; c < containers.length; c++) {
    var box = containers[c];
    if (!isVisible(box)) continue;
    var boxContext = norm((box.innerText || box.textContent || '') + ' ' + (box.getAttribute('aria-label') || '')).slice(0, 1200);
    if (forbidRe.test(boxContext)) continue;
    var btns = box.querySelectorAll('button,[role="button"],a[role="button"],input[type="button"],input[type="submit"]');
    for (var b = 0; b < btns.length; b++) {
      var btn = btns[b];
      if (!isVisible(btn) || clicked.indexOf(btn) !== -1) continue;
      var rawText = norm(btn.innerText || btn.textContent || btn.getAttribute('value') || '');
      var aria = norm(btn.getAttribute('aria-label') || '');
      var title = norm(btn.getAttribute('title') || '');
      var meta = [rawText, aria, title, btn.getAttribute('name') || '', btn.id || ''].join(' ');
      if (forbidRe.test(meta)) continue;
      if (allowRe.test(rawText) || allowRe.test(aria) || allowRe.test(title)) {
        clicked.push(btn);
        btn.click();
        count++;
        break;
      }
    }
  }
  return {dismissed: count};
})"""


def _is_sensitive_origin(url):
    """Return True if URL is non-http(s), missing host, or on a sensitive domain/host label."""
    if not url or not isinstance(url, str):
        return True
    u = urllib.parse.urlsplit(url.strip())
    scheme = (u.scheme or "").lower()
    if scheme not in ("http", "https"):
        return True
    host = (u.hostname or "").lower().rstrip(".")
    if not host:
        return True
    for domain in bu_session._SENSITIVE_DOMAINS:
        if host == domain or host.endswith("." + domain):
            return True
    labels = [tok for part in host.split(".") for tok in part.split("-") if tok]
    for lbl in bu_session._SENSITIVE_HOST_LABELS:
        if lbl in labels:
            return True
    return False


def _sanitize_url(url):
    """Strip query string and fragment so tokens in URLs are never exposed."""
    if not url or not isinstance(url, str):
        return ""
    stripped = url.strip()
    u = urllib.parse.urlsplit(stripped)
    if not u.scheme and not u.netloc:
        return stripped.split("#", 1)[0].split("?", 1)[0]
    return urllib.parse.urlunsplit((u.scheme, u.netloc, u.path, "", ""))


def _cdp_eval_on_active_target(browser_id, expression):
    """Evaluate a JS expression on the active page target and return (browser_id, value)."""
    return bu_session._active_page_eval(browser_id, expression)


def _parse_needs_login(val):
    """Normalize _NEEDS_LOGIN_JS result and merge Python-side _has_auth_url check."""
    if not isinstance(val, dict):
        return None
    url = val.get("url", "")
    title_val = val.get("title", "")
    reasons = []
    for r in val.get("reasons") or []:
        if r not in reasons:
            reasons.append(r)
    if bu_session._has_auth_url(url) and "auth_url" not in reasons:
        reasons.append("auth_url")
    return {
        "url": url,
        "title": title_val,
        "needs_human": len(reasons) > 0,
        "reasons": reasons,
    }


def _needs_login_info(browser_id):
    """Run read-only needs-login check without printing to stdout."""
    resolved_id, val = _cdp_eval_on_active_target(browser_id, bu_session._NEEDS_LOGIN_JS)
    parsed = _parse_needs_login(val)
    if parsed is None:
        sys.exit(f"Unexpected CDP response for browser {browser_id}.")
    return {"browser_id": resolved_id, **parsed}


def _open_page_ws_with_browser(browser_id, *, page_only=False):
    """Resolve active browser cdpUrl and connect a WebSocket to an active page target, returning (id, ws, browser)."""
    b = bu_session.call("GET", f"/api/v4/browsers/{browser_id}")
    if not isinstance(b, dict):
        sys.exit(f"Invalid browser response for {browser_id}.")
    b_status = b.get("status")
    if b_status is not None and b_status != "active":
        sys.exit(f"Browser {browser_id} is not active (status={b_status!r}).")
    try:
        cdp_url = bu_session._get_cdp_url(b, browser_id)
        s = bu_session._connect_cdp_ws(cdp_url, browser_id, page_only=page_only)
    except RuntimeError as e:
        sys.exit(str(e))
    return b.get("id") or browser_id, s, b


def _open_page_ws(browser_id, *, page_only=False):
    """Resolve active browser cdpUrl and connect a WebSocket to an active page target."""
    resolved_id, s, _ = _open_page_ws_with_browser(browser_id, page_only=page_only)
    return resolved_id, s


def _cdp_cmd_checked(s, cmd_id, method, params=None, *, context="", cmd_fn=None):
    """Send a CDP command and fail with sys.exit if CDP returns an error."""
    fn = cmd_fn or bu_session.cmd
    res = fn(s, cmd_id, method, params or {})
    if isinstance(res, dict) and "error" in res:
        msg = (res.get("error") or {}).get("message", f"{method} failed")
        prefix = f"{context}: " if context else ""
        sys.exit(f"{prefix}CDP {method} error: {msg}")
    return res if isinstance(res, dict) else {}


def _key_payload(key_name, event_type):
    """Build CDP Input.dispatchKeyEvent parameters for a named or single-char key."""
    if not key_name or not isinstance(key_name, str):
        sys.exit("Key name must not be empty.")
    k = key_name.strip()
    spec = _KEY_SPECS.get(k.lower())
    if spec:
        payload = dict(spec)
    elif len(k) == 1:
        code = f"Key{k.upper()}" if k.isalpha() else (f"Digit{k}" if k.isdigit() else "")
        vk = ord(k.upper())
        payload = {"key": k, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk, "text": k}
        if code:
            payload["code"] = code
    else:
        payload = {"key": k, "code": k}
    payload["type"] = event_type
    if event_type == "keyUp":
        payload.pop("text", None)
    return payload


def _dispatch_key(s, cmd_id, key_name):
    """Dispatch rawKeyDown + keyUp via CDP Input.dispatchKeyEvent."""
    _cdp_cmd_checked(s, cmd_id, "Input.dispatchKeyEvent", _key_payload(key_name, "rawKeyDown"))
    _cdp_cmd_checked(s, cmd_id + 1, "Input.dispatchKeyEvent", _key_payload(key_name, "keyUp"))
    return cmd_id + 2


def _wait_ready_state(s, start_cmd_id, browser_id, timeout=10.0, *, want_non_blank=False, cmd_fn=None):
    """Poll document.readyState until 'complete' or timeout, returning (next_cmd_id, page_info)."""
    deadline = time.monotonic() + max(0.0, timeout)
    cmd_id = start_cmd_id
    last = {"url": "", "title": "", "readyState": ""}
    while True:
        if cmd_fn is not None:
            res = _cdp_cmd_checked(
                s,
                cmd_id,
                "Runtime.evaluate",
                {"expression": "({url: location.href, title: document.title, readyState: document.readyState})", "returnByValue": True},
                context=f"browser {browser_id}",
                cmd_fn=cmd_fn,
            )
            result = res.get("result") or {}
            if "exceptionDetails" in result:
                desc = (result.get("exceptionDetails") or {}).get("text") or "JS evaluation exception"
                sys.exit(f"CDP page evaluation failed for browser {browser_id}: {desc}")
            val = (result.get("result") or {}).get("value")
        else:
            val = bu_session._eval_ws(
                s,
                cmd_id,
                browser_id,
                "({url: location.href, title: document.title, readyState: document.readyState})",
            )
        cmd_id += 1
        if isinstance(val, dict):
            last = {
                "url": val.get("url", ""),
                "title": val.get("title", ""),
                "readyState": val.get("readyState", ""),
            }
            if last["readyState"] == "complete":
                if not want_non_blank or (last["url"] and last["url"] != "about:blank"):
                    return cmd_id, last
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return cmd_id, last
        time.sleep(min(0.5, remaining))


def _snapshot_data(browser_id, max_items=60):
    """Collect structured DOM snapshot dict without printing to stdout."""
    if max_items is None or max_items <= 0:
        sys.exit("Refusing snapshot: --max-items must be a positive integer.")
    expr = f"({{login: ({bu_session._NEEDS_LOGIN_JS}), snap: ({_SNAPSHOT_JS})({int(max_items)})}})"
    resolved_id, val = _cdp_eval_on_active_target(browser_id, expr)
    if not isinstance(val, dict) or not isinstance(val.get("snap"), dict):
        sys.exit(f"Unexpected CDP snapshot response for browser {browser_id}.")
    snap = val["snap"]
    login = _parse_needs_login(val.get("login") or {"url": snap.get("url", ""), "title": snap.get("title", ""), "reasons": []})
    reasons = login["reasons"] if login else []
    needs_human = login["needs_human"] if login else False
    text_preview = snap.get("text_preview", "")
    if "password_field" in reasons or "otp_or_2fa" in reasons:
        text_preview = ""
    return {
        "browser_id": resolved_id,
        "url": snap.get("url", ""),
        "title": snap.get("title", ""),
        "readyState": snap.get("readyState", ""),
        "needs_human": needs_human,
        "reasons": reasons,
        "headings": snap.get("headings") or [],
        "alerts": snap.get("alerts") or [],
        "buttons": snap.get("buttons") or [],
        "links": snap.get("links") or [],
        "inputs": snap.get("inputs") or [],
        "text_preview": text_preview,
    }


def snapshot(args):
    """Single-call structured DOM inspection of the active page target."""
    max_items = getattr(args, "max_items", 60)
    out = _snapshot_data(args.id, max_items=max_items)
    print(json.dumps(out, indent=2))
    return out


def _act_goto(args):
    url = (args.url or args.target or "").strip()
    if not url:
        sys.exit("act goto requires a URL (positional or --url).")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        sys.exit(f"Refusing act goto: unsupported or incomplete URL scheme ({parsed.scheme!r}).")
    if _is_sensitive_origin(url):
        host = (parsed.hostname or "").lower()
        sys.exit(f"Refusing act goto: sensitive origin ({host}).")
    timeout = args.timeout if args.timeout is not None else 10.0
    if timeout < 0:
        sys.exit("Refusing act goto: --timeout must be >= 0.")
    resolved_id, s, b = _open_page_ws_with_browser(args.id, page_only=True)
    cf_auth = bu_session._load_cf_access_auth()
    profile_id = b.get("profileId") or b.get("profile_id") if isinstance(b, dict) else None
    try:
        auth_ctx = (
            cf_auth.page_fetch_auth_session(s, url, profile_id=profile_id)
            if cf_auth is not None
            else contextlib.nullcontext((None, 1))
        )
        with auth_ctx as (auth_cmd, cmd_id):
            _cdp_cmd_checked(s, cmd_id, "Page.enable", context=f"browser {resolved_id}", cmd_fn=auth_cmd)
            cmd_id += 1
            nav_res = _cdp_cmd_checked(s, cmd_id, "Page.navigate", {"url": url}, context=f"browser {resolved_id}", cmd_fn=auth_cmd)
            cmd_id += 1
            nav_err = (nav_res.get("result") or {}).get("errorText")
            if nav_err:
                sys.exit(f"CDP Page.navigate failed for browser {resolved_id}: {nav_err}")
            want_non_blank = not url.lower().startswith("about:")
            if timeout > 0:
                time.sleep(min(0.5, timeout))
            _, info = _wait_ready_state(
                s,
                cmd_id,
                resolved_id,
                timeout=max(0.0, timeout - 0.5),
                want_non_blank=want_non_blank,
                cmd_fn=auth_cmd,
            )
    finally:
        s.close()
    return {
        "browser_id": resolved_id,
        "action": "goto",
        "url": info["url"],
        "title": info["title"],
        "readyState": info["readyState"],
    }


def _parse_xy(raw_xy):
    parts = [p.strip() for p in str(raw_xy).split(",")]
    if len(parts) != 2:
        sys.exit(f"Invalid --xy coordinates {raw_xy!r}; expected X,Y.")
    try:
        x = float(parts[0])
        y = float(parts[1])
    except ValueError:
        sys.exit(f"Invalid --xy coordinates {raw_xy!r}; expected numeric X,Y.")
    return x, y


def _act_click(args):
    if not args.selector and not args.text and not args.xy:
        sys.exit("act click requires --selector, --text, or --xy.")
    resolved_id, s = _open_page_ws(args.id)
    try:
        cmd_id = 1
        if args.xy:
            x, y = _parse_xy(args.xy)
        else:
            sel_args = {"selector": args.selector, "text": args.text}
            loc = bu_session._eval_ws(s, cmd_id, resolved_id, f"{_CLICK_TARGET_JS}({json.dumps(sel_args)})")
            cmd_id += 1
            if not isinstance(loc, dict) or not loc.get("found"):
                sys.exit(f"act click target not found or not visible for browser {resolved_id}.")
            x = float(loc["x"])
            y = float(loc["y"])
        down = bu_session.cmd(
            s,
            cmd_id,
            "Input.dispatchMouseEvent",
            {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1},
        )
        cmd_id += 1
        if isinstance(down, dict) and "error" in down:
            if args.xy:
                msg = (down.get("error") or {}).get("message", "mousePressed failed")
                sys.exit(f"CDP Input.dispatchMouseEvent error: {msg}")
            fb = bu_session._eval_ws(
                s,
                cmd_id,
                resolved_id,
                f"{_CLICK_TARGET_JS}({json.dumps({'selector': args.selector, 'text': args.text, 'domClick': True})})",
            )
            cmd_id += 1
            if not isinstance(fb, dict) or not fb.get("found"):
                sys.exit(f"act click fallback failed for browser {resolved_id}.")
        else:
            _cdp_cmd_checked(
                s,
                cmd_id,
                "Input.dispatchMouseEvent",
                {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1},
                context=f"browser {resolved_id}",
            )
            cmd_id += 1
        time.sleep(0.5)
        info = bu_session._eval_ws(s, cmd_id, resolved_id, "({url: location.href, title: document.title})")
    finally:
        s.close()
    info = info if isinstance(info, dict) else {}
    return {
        "browser_id": resolved_id,
        "action": "click",
        "clicked": True,
        "url": info.get("url", ""),
        "title": info.get("title", ""),
    }


def _is_blocked_type_target(meta):
    """Return block reason if target element is a password or OTP/2FA input, else None."""
    tag = (meta.get("tag") or "").lower()
    itype = (meta.get("type") or "").lower()
    ac = (meta.get("autocomplete") or "").lower()
    if tag == "input" and itype == "password":
        return "password input"
    if "one-time-code" in ac:
        return "one-time-code input"
    for field in ("name", "id", "ariaLabel", "placeholder"):
        val = meta.get(field) or ""
        if val and _SENSITIVE_TYPE_FIELD_RE.search(val):
            return f"sensitive {field} ({val})"
    return None


def _act_type(args):
    if not args.selector:
        sys.exit("act type requires --selector.")
    if args.text is None:
        sys.exit("act type requires --text.")
    resolved_id, s = _open_page_ws(args.id)
    try:
        meta = bu_session._eval_ws(s, 1, resolved_id, f"{_INSPECT_INPUT_JS}({json.dumps(args.selector)})")
        if not isinstance(meta, dict) or not meta.get("found"):
            sys.exit(f"act type target not found for browser {resolved_id}.")
        reason = _is_blocked_type_target(meta)
        if reason:
            sys.exit(
                f"Refusing act type on {reason}: use `fill-login` for passwords, `fill-code` for an agent-vault authenticator code on ordinary sites, or `handover`."
            )
        type_payload = {"selector": args.selector, "text": args.text, "clear": bool(args.clear)}
        res = bu_session._eval_ws(s, 2, resolved_id, f"{_TYPE_VALUE_JS}({json.dumps(type_payload)})")
        if not isinstance(res, dict) or not res.get("typed"):
            sys.exit(f"act type failed on target for browser {resolved_id}.")
        if args.enter:
            _dispatch_key(s, 3, "Enter")
    finally:
        s.close()
    return {
        "browser_id": resolved_id,
        "action": "type",
        "typed": True,
        "length": len(args.text),
        "entered": bool(args.enter),
    }


def _act_press(args):
    key_name = (args.key or args.target or "").strip()
    if not key_name:
        sys.exit("act press requires a key name (positional or --key).")
    resolved_id, s = _open_page_ws(args.id)
    try:
        _dispatch_key(s, 1, key_name)
    finally:
        s.close()
    return {
        "browser_id": resolved_id,
        "action": "press",
        "key": key_name,
        "ok": True,
    }


def _act_scroll(args):
    dx = int(args.dx) if args.dx is not None else 0
    dy = int(args.dy) if args.dy is not None else 500
    expr = f"(() => {{ window.scrollBy({dx}, {dy}); return {{scrollX: window.scrollX, scrollY: window.scrollY}}; }})()"
    resolved_id, val = _cdp_eval_on_active_target(args.id, expr)
    if not isinstance(val, dict):
        sys.exit(f"Unexpected CDP scroll response for browser {args.id}.")
    return {
        "browser_id": resolved_id,
        "action": "scroll",
        "scrollX": val.get("scrollX", 0),
        "scrollY": val.get("scrollY", 0),
    }


def _act_wait_for(args):
    if not args.selector and not args.text:
        sys.exit("act wait-for requires --selector or --text.")
    timeout = args.timeout if args.timeout is not None else 15.0
    if timeout < 0:
        sys.exit("Refusing act wait-for: --timeout must be >= 0.")
    payload = json.dumps({"selector": args.selector, "text": args.text})
    resolved_id, s = _open_page_ws(args.id)
    started = time.monotonic()
    deadline = started + timeout
    cmd_id = 1
    try:
        while True:
            found = bu_session._eval_ws(s, cmd_id, resolved_id, f"{_WAIT_FOR_JS}({payload})")
            cmd_id += 1
            if found:
                return {
                    "browser_id": resolved_id,
                    "action": "wait-for",
                    "found": True,
                    "elapsed_seconds": round(time.monotonic() - started, 2),
                }
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                sys.exit(f"Timed out waiting for target after {timeout}s on browser {resolved_id}.")
            time.sleep(min(0.5, remaining))
    finally:
        s.close()


def _act_dismiss_banners(args):
    resolved_id, val = _cdp_eval_on_active_target(args.id, f"{_DISMISS_BANNERS_JS}()")
    if not isinstance(val, dict):
        sys.exit(f"Unexpected CDP dismiss-banners response for browser {args.id}.")
    return {
        "browser_id": resolved_id,
        "action": "dismiss-banners",
        "dismissed": int(val.get("dismissed") or 0),
    }


def _act_back_or_reload(args):
    action = args.action
    timeout = args.timeout if args.timeout is not None else 10.0
    if timeout < 0:
        sys.exit(f"Refusing act {action}: --timeout must be >= 0.")
    resolved_id, s = _open_page_ws(args.id, page_only=(action == "reload"))
    try:
        cmd_id = 1
        if action == "back":
            bu_session._eval_ws(s, cmd_id, resolved_id, "history.back()")
            cmd_id += 1
        else:
            _cdp_cmd_checked(s, cmd_id, "Page.enable", context=f"browser {resolved_id}")
            cmd_id += 1
            _cdp_cmd_checked(s, cmd_id, "Page.reload", {}, context=f"browser {resolved_id}")
            cmd_id += 1
        if timeout > 0:
            time.sleep(min(0.5, timeout))
        _, info = _wait_ready_state(s, cmd_id, resolved_id, timeout=max(0.0, timeout - 0.5))
    finally:
        s.close()
    return {
        "browser_id": resolved_id,
        "action": action,
        "url": info["url"],
        "title": info["title"],
    }


_ACT_DISPATCH = {
    "goto": _act_goto,
    "click": _act_click,
    "type": _act_type,
    "press": _act_press,
    "scroll": _act_scroll,
    "wait-for": _act_wait_for,
    "dismiss-banners": _act_dismiss_banners,
    "back": _act_back_or_reload,
    "reload": _act_back_or_reload,
}


def act(args):
    """Execute a structured action on the active browser page."""
    fn = _ACT_DISPATCH.get(args.action)
    if fn is None:
        sys.exit(f"Unsupported act action: {args.action!r}.")
    out = fn(args)
    print(json.dumps(out, indent=2))
    return out


def _fetch_cdp_targets(browser_id):
    """Return (cdp_url, list_of_page_targets) for an active browser."""
    try:
        cdp_url = bu_session._get_cdp_url(None, browser_id)
    except RuntimeError as e:
        sys.exit(str(e))
    try:
        with urllib.request.urlopen(cdp_url.rstrip("/") + "/json/list", timeout=15) as r:
            targets = json.load(r)
    except Exception as e:
        sys.exit(f"Failed to query CDP target list for browser {browser_id}: {type(e).__name__}")
    if not isinstance(targets, list):
        sys.exit(f"Unexpected CDP target list for browser {browser_id}.")
    pages = [t for t in targets if isinstance(t, dict) and t.get("type") == "page"]
    return cdp_url.rstrip("/"), pages


def tabs(args):
    """List open page tabs with sanitized URLs (no query/fragment)."""
    _, pages = _fetch_cdp_targets(args.id)
    tab_list = [
        {
            "index": idx,
            "id": t.get("id", ""),
            "title": t.get("title", ""),
            "url": _sanitize_url(t.get("url", "")),
        }
        for idx, t in enumerate(pages)
    ]
    out = {"browser_id": args.id, "tabs": tab_list}
    print(json.dumps(out, indent=2))
    return out


def _resolve_tab_target(pages, target):
    """Match a tab by 0-based index or target ID prefix."""
    if not pages:
        sys.exit("No open page tabs found.")
    if target.isdigit():
        idx = int(target)
        if 0 <= idx < len(pages):
            return pages[idx]
    exact = [t for t in pages if t.get("id") == target]
    if len(exact) == 1:
        return exact[0]
    prefix = [t for t in pages if (t.get("id") or "").startswith(target)]
    if len(prefix) == 1:
        return prefix[0]
    if len(prefix) > 1:
        sys.exit(f"Ambiguous tab target prefix {target!r}; matched {len(prefix)} tabs.")
    sys.exit(f"Tab target {target!r} not found.")


def switch_tab(args):
    """Switch active browser tab by 0-based index or target ID prefix."""
    cdp_url, pages = _fetch_cdp_targets(args.id)
    tab = _resolve_tab_target(pages, str(args.target).strip())
    tab_id = tab.get("id", "")
    activated = False
    try:
        with urllib.request.urlopen(cdp_url + "/json/version", timeout=10) as r:
            ver = json.load(r)
        browser_ws = ver.get("webSocketDebuggerUrl") if isinstance(ver, dict) else None
    except Exception:
        browser_ws = None
    if browser_ws and tab_id:
        try:
            s = bu_session.ws_connect(browser_ws)
            try:
                res = bu_session.cmd(s, 1, "Target.activateTarget", {"targetId": tab_id})
                activated = isinstance(res, dict) and "error" not in res
            finally:
                s.close()
        except Exception:
            activated = False
    if not activated:
        target_ws = tab.get("webSocketDebuggerUrl")
        if not target_ws:
            sys.exit(f"Unable to activate tab {tab_id or args.target}: no WebSocket URL available.")
        s = bu_session.ws_connect(target_ws)
        try:
            _cdp_cmd_checked(s, 1, "Page.bringToFront", {}, context=f"tab {tab_id}")
        finally:
            s.close()
    out = {
        "browser_id": args.id,
        "switched_to": tab_id,
        "title": tab.get("title", ""),
        "url": _sanitize_url(tab.get("url", "")),
    }
    print(json.dumps(out, indent=2))
    return out


def screenshot(args):
    """Capture a PNG screenshot unless on an auth/OTP screen (unless --allow-auth-screen)."""
    resolved_id, s = _open_page_ws(args.id, page_only=True)
    try:
        val = bu_session._eval_ws(s, 1, resolved_id, bu_session._NEEDS_LOGIN_JS)
        parsed = _parse_needs_login(val)
        if parsed is None:
            sys.exit(f"Unexpected CDP response for browser {args.id}.")
        reasons = parsed["reasons"]
        if not args.allow_auth_screen and ("password_field" in reasons or "otp_or_2fa" in reasons):
            sys.exit(
                "Refusing screenshot on password/OTP screen; pass --allow-auth-screen to override."
            )
        res = _cdp_cmd_checked(
            s,
            2,
            "Page.captureScreenshot",
            {"format": "png", "captureBeyondViewport": bool(args.full)},
            context=f"browser {resolved_id}",
        )
    finally:
        s.close()
    b64_data = (res.get("result") or {}).get("data")
    if not b64_data or not isinstance(b64_data, str):
        sys.exit(f"CDP Page.captureScreenshot returned no image data for browser {resolved_id}.")
    raw = base64.b64decode(b64_data)
    out_path = pathlib.Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(raw)
    out = {
        "browser_id": resolved_id,
        "path": str(out_path),
        "bytes": len(raw),
    }
    print(json.dumps(out, indent=2))
    return out


def _extract_download_items(resp):
    if isinstance(resp, list):
        return resp
    if isinstance(resp, dict):
        for k in ("items", "files", "downloads"):
            if isinstance(resp.get(k), list):
                return resp[k]
    return []


def _validate_safe_filename(raw_name):
    """Validate remote filename strictly against path traversal before saving."""
    if not raw_name or not isinstance(raw_name, str):
        sys.exit("Refusing download: missing filename.")
    name = raw_name.strip()
    if "\x00" in name or "/" in name or "\\" in name or ".." in name or ":" in name:
        sys.exit(f"Refusing unsafe download filename: {raw_name!r}.")
    base = os.path.basename(name)
    if not base or base in (".", "..") or base != name:
        sys.exit(f"Refusing unsafe download filename: {raw_name!r}.")
    return base


def _download_item_bytes(browser_id, item):
    dl_url = item.get("url") or item.get("downloadUrl") if isinstance(item, dict) else None
    if dl_url:
        parsed = urllib.parse.urlparse(dl_url.strip())
        if parsed.scheme.lower() not in ("http", "https"):
            sys.exit(f"Refusing download from non-http(s) URL scheme {parsed.scheme!r}.")
        req = urllib.request.Request(dl_url, headers={"User-Agent": "grok-bot-shared/1"})
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.read()
    if isinstance(item, dict) and item.get("content") is not None:
        return base64.b64decode(item["content"])
    if isinstance(item, dict) and item.get("id"):
        file_id = str(item["id"]).strip()
        if "/" in file_id or ".." in file_id:
            sys.exit(f"Refusing unsafe download file id: {file_id!r}.")
        req = urllib.request.Request(
            f"{bu_session.API}/api/v4/browsers/{browser_id}/downloads/{file_id}",
            headers={"X-Browser-Use-API-Key": bu_session.key(), "User-Agent": "grok-bot-shared/1"},
        )
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.read()
    sys.exit("Download item has no downloadable URL, id, or content.")


def downloads(args):
    """List (and optionally save) browser downloads with path-traversal protection."""
    resp = []
    with bu_session._allow_http_error():
        try:
            resp = bu_session.call("GET", f"/api/v4/browsers/{args.id}/downloads")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                resp = []
            else:
                sys.exit(bu_session._http_error_msg(e, "GET", f"/api/v4/browsers/{args.id}/downloads"))
        except SystemExit as e:
            if bu_session._is_http_status(e, (404,)):
                resp = []
            else:
                raise
    items = _extract_download_items(resp)
    files_out = []
    for item in items:
        if isinstance(item, dict):
            name = item.get("fileName") or item.get("filename") or item.get("name") or ""
            entry = {"name": name}
            if "size" in item:
                entry["size"] = item["size"]
            files_out.append(entry)
        elif isinstance(item, str):
            files_out.append({"name": item})
    saved = []
    if args.save_dir:
        save_dir_resolved = pathlib.Path(args.save_dir).resolve()
        save_dir_resolved.mkdir(parents=True, exist_ok=True)
        for item in items:
            if isinstance(item, dict):
                raw_name = item.get("fileName") or item.get("filename") or item.get("name") or ""
            elif isinstance(item, str):
                raw_name = item
                item = {"name": item}
            else:
                sys.exit("Refusing download: invalid download item metadata.")
            safe_name = _validate_safe_filename(raw_name)
            dest = (save_dir_resolved / safe_name).resolve()
            if dest.parent != save_dir_resolved:
                sys.exit(f"Refusing path traversal download destination for {raw_name!r}.")
            data = _download_item_bytes(args.id, item)
            dest.write_bytes(data)
            saved.append({"name": safe_name, "path": str(dest), "bytes": len(data)})
    out = {"browser_id": args.id, "files": files_out, "saved": saved}
    print(json.dumps(out, indent=2))
    return out


def v4_handover(args):
    """Produce a phone handover card for a hosted V4 run via its sessionId/browserId."""
    run_id = args.id
    if not run_id or not run_id.strip() or "/" in run_id:
        sys.exit("Invalid run_id.")
    run = bu_session.call("GET", f"/api/v4/runs/{run_id}")
    if not isinstance(run, dict):
        sys.exit(f"Invalid v4-handover response for {run_id}.")
    session_id = run.get("sessionId") or run.get("browserId") or run.get("browser_id")
    if not session_id or not isinstance(session_id, str) or not session_id.strip():
        sys.exit(f"Run {run_id} has no sessionId/browserId; cannot hand over.")
    return bu_session.handover(
        session_id.strip(),
        site=args.site,
        action=args.action,
        no_prep=bool(args.no_prep),
    )


def wait_handover(args):
    """Wait for explicit control return on viewer sessions, otherwise use the legacy login probe."""
    if args.timeout < 0:
        sys.exit("Refusing wait-handover: --timeout must be >= 0.")
    if args.poll <= 0:
        sys.exit("Refusing wait-handover: --poll must be > 0.")
    started = time.monotonic()
    deadline = started + args.timeout
    turn = bu_session._ledger_read().get(args.id, {}).get("viewer")
    while turn:
        state = bu_session._ledger_read().get(args.id, {})
        control = state.get("control") if state.get("viewer") == turn else "replaced"
        remaining = deadline - time.monotonic()
        if control != "human" or remaining <= 0:
            out = {"browser_id": args.id, "resumed": control == "returned",
                   "control": control, "elapsed_seconds": round(time.monotonic() - started, 2)}
            print(json.dumps(out, indent=2))
            return out
        time.sleep(min(args.poll, remaining))
    while True:
        info = _needs_login_info(args.id)
        if not info["needs_human"]:
            out = {
                "browser_id": info["browser_id"],
                "resumed": True,
                "elapsed_seconds": round(time.monotonic() - started, 2),
                "url": info["url"],
                "title": info["title"],
                "needs_human": False,
                "reasons": info["reasons"],
            }
            print(json.dumps(out, indent=2))
            return out
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            out = {
                "browser_id": info["browser_id"],
                "resumed": False,
                "elapsed_seconds": round(time.monotonic() - started, 2),
                "url": info["url"],
                "title": info["title"],
                "needs_human": True,
                "reasons": info["reasons"],
            }
            print(json.dumps(out, indent=2))
            return out
        time.sleep(min(args.poll, remaining))


def resume(args):
    """One-call post-takeover handback: optionally restore desktop viewport and snapshot."""
    state = bu_session._ledger_read().get(args.id, {})
    if state.get("viewer") and state.get("control") != "returned":
        sys.exit("Control has not been handed back. Check wait-handover or issue a fresh handover.")
    max_items = getattr(args, "max_items", 60)
    if max_items is None or max_items <= 0:
        sys.exit("Refusing resume: --max-items must be a positive integer.")
    resized_desktop = False
    if not getattr(args, "keep_phone", False):
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                res = bu_session.resize(args.id, mode="desktop")
            resized_desktop = bool(res.get("ok", True)) if isinstance(res, dict) else True
        except (Exception, SystemExit):
            resized_desktop = False
    snap = _snapshot_data(args.id, max_items=max_items)
    out = {
        "browser_id": snap["browser_id"],
        "resized_desktop": resized_desktop,
        "signed_in_likely": not snap["needs_human"],
        "needs_human": snap["needs_human"],
        "reasons": snap["reasons"],
        "url": snap["url"],
        "title": snap["title"],
        "snapshot": snap,
    }
    print(json.dumps(out, indent=2))
    return out


def preflight(args):
    """Zero-spend multi-agent pre-flight check for credits and concurrency (L4-09: no spend-hold)."""
    max_active = getattr(args, "max_active", 8)
    min_usd = getattr(args, "min_usd", 0.50)
    if max_active is None or max_active <= 0:
        sys.exit("Refusing preflight: --max-active must be a positive integer.")
    if min_usd is None or min_usd < 0:
        sys.exit("Refusing preflight: --min-usd must be >= 0.")

    acct = bu_session.call("GET", "/api/v2/billing/account")

    raw_bal = acct.get("totalCreditsBalanceUsd") if isinstance(acct, dict) else None
    raw_active = acct.get("activeSessionCount") if isinstance(acct, dict) else None
    raw_limit = acct.get("concurrentSessionLimit") if isinstance(acct, dict) else None

    balance = float(raw_bal) if isinstance(raw_bal, (int, float)) and not isinstance(raw_bal, bool) else None
    active_sessions = int(raw_active) if isinstance(raw_active, int) and not isinstance(raw_active, bool) else None
    concurrent_limit = int(raw_limit) if isinstance(raw_limit, int) and not isinstance(raw_limit, bool) else None

    notes = []

    if balance is None or active_sessions is None or concurrent_limit is None:
        ok = False
        low_credit_warn = True if balance is None else (balance < 2.0)
        notes.append("billing account response missing required fields")
    else:
        effective_cap = min(max_active, concurrent_limit)
        low_credit_warn = balance < 2.0
        balance_ok = balance >= min_usd
        concurrency_ok = active_sessions < effective_cap
        ok = balance_ok and concurrency_ok
        if not balance_ok:
            notes.append(f"balance ${balance:.2f} < min ${min_usd:.2f}")
        if not concurrency_ok:
            notes.append(f"active sessions {active_sessions} >= cap {effective_cap}")
        if low_credit_warn:
            notes.append("low credit (< $2.00)")

    out = {
        "ok": ok,
        "balance_usd": balance,
        "active_sessions": active_sessions,
        "concurrent_limit": concurrent_limit,
        "max_active": max_active,
        "min_usd": min_usd,
        "low_credit_warn": low_credit_warn,
        "spend_hold_active": False,
        "note": "; ".join(notes) if notes else "ready",
    }
    print(json.dumps(out, indent=2))
    if not ok:
        sys.exit(1)
    return out


def register_autonomy_commands(sp, handlers):
    """Register the 10 autonomous browser subcommands on an argparse subparsers object."""
    sn = sp.add_parser("snapshot")
    sn.add_argument("id")
    sn.add_argument("--max-items", type=int, default=60)
    handlers["snapshot"] = snapshot

    ac = sp.add_parser("act")
    ac.add_argument("id")
    ac.add_argument(
        "action",
        choices=("goto", "click", "type", "press", "scroll", "wait-for", "dismiss-banners", "back", "reload"),
    )
    ac.add_argument("target", nargs="?", default=None)
    ac.add_argument("--url", default=None)
    ac.add_argument("--key", default=None)
    ac.add_argument("--selector", default=None)
    ac.add_argument("--text", default=None)
    ac.add_argument("--xy", default=None)
    ac.add_argument("--clear", action="store_true")
    ac.add_argument("--enter", action="store_true")
    ac.add_argument("--dy", type=int, default=500)
    ac.add_argument("--dx", type=int, default=0)
    ac.add_argument("--timeout", type=float, default=None)
    handlers["act"] = act

    tb = sp.add_parser("tabs")
    tb.add_argument("id")
    handlers["tabs"] = tabs

    st = sp.add_parser("switch-tab")
    st.add_argument("id")
    st.add_argument("target")
    handlers["switch-tab"] = switch_tab

    sc = sp.add_parser("screenshot")
    sc.add_argument("id")
    sc.add_argument("--out", required=True)
    sc.add_argument("--full", action="store_true")
    sc.add_argument("--allow-auth-screen", action="store_true")
    handlers["screenshot"] = screenshot

    dl = sp.add_parser("downloads")
    dl.add_argument("id")
    dl.add_argument("--save-dir", default=None)
    handlers["downloads"] = downloads

    vh = sp.add_parser("v4-handover")
    vh.add_argument("id")
    vh.add_argument("--site", default=None)
    vh.add_argument("--action", default=None)
    vh.add_argument("--no-prep", action="store_true")
    handlers["v4-handover"] = v4_handover

    wh = sp.add_parser("wait-handover")
    wh.add_argument("id")
    wh.add_argument("--timeout", type=float, default=300)
    wh.add_argument("--poll", type=float, default=4)
    handlers["wait-handover"] = wait_handover

    rs = sp.add_parser("resume")
    rs.add_argument("id")
    rs.add_argument("--keep-phone", action="store_true")
    rs.add_argument("--max-items", type=int, default=60)
    handlers["resume"] = resume

    pf = sp.add_parser("preflight")
    pf.add_argument("--max-active", type=int, default=8)
    pf.add_argument("--min-usd", type=float, default=0.50)
    handlers["preflight"] = preflight
