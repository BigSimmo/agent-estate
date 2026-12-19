"""Cloud-only launcher for `browser-use --cli-mcp` (Grok Bot, 9 Dec 2026, for Josh).

Run with the browser-use uv tool's Python. It patches CLIMCPServer._attach so the server can never attach Josh's
Chrome or launch its own local/temp Chromium: unless a Browser Use Cloud browser was started in this server
(start_remote_daemon), helper code fails with a clear error instead. Then it runs the normal CLI entry point.
"""
import os
import site
import sys

_venv = os.environ.get("BU_VENV_DIR") or os.environ.get("VIRTUAL_ENV")
if _venv:
    _sp = os.path.join(_venv, "Lib", "site-packages")
    if os.path.isdir(_sp):
        site.addsitedir(_sp)

from browser_use.mcp import cli_mcp as _m

_orig_attach = _m.CLIMCPServer._attach


def _cloud_only_attach(self):
    if getattr(self, "_cloud_started", False):
        return _orig_attach(self)
    raise RuntimeError(
        "Cloud-only: no Browser Use Cloud browser is running in this server, and local Chrome/Chromium is disabled "
        "for Josh's agents. Call start_remote_daemon() first (defaults: josh-shared profile, 30 min)."
    )


_m.CLIMCPServer._attach = _cloud_only_attach
_m.CLIMCPServer._use_my_chrome = lambda self: (_ for _ in ()).throw(
    RuntimeError("use_my_chrome() is disabled: Josh's agents use the Browser Use Cloud browser on josh-shared only."))

if __name__ == "__main__":
    from browser_use.cli import main
    sys.argv = ["browser-use", "--cli-mcp"]
    sys.exit(main())
