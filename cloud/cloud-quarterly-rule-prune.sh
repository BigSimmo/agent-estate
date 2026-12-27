#!/bin/bash
export DBUS_SESSION_BUS_ADDRESS=disabled:
exec /opt/hermes/.venv/bin/python -B /opt/data/scripts/review982.py quarterly
