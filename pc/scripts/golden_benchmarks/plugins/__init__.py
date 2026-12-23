"""Versioned plugin slots for Task #47 Golden Benchmark Factory."""

from .plugin_contract import PLUGIN_API_VERSION, validate_plugin_envelope

__all__ = ["PLUGIN_API_VERSION", "validate_plugin_envelope"]
