# B7 registry validation and expiry radar

Each registry item is one JSON file described by [the item schema](item.schema.json).
Use the same `id` and `owner` for an automation already in the
[automation register](../docs/automation-register.json). Store descriptive
metadata only. Never include credentials or key values.

From the repository root:

```text
node registry/validate.mjs
node registry/radar.mjs registry/examples 2026-12-19
node --test registry/registry.test.mjs
```

Both scripts default to the synthetic `registry/examples` directory. Pass a
directory of item JSON files to check another set. The radar defaults to today's
date in Australia/Perth, with an optional `YYYY-MM-DD` date for repeatable runs.
It lists overdue items under `expired` and includes the cutoff day in each
upcoming window. Items due within 14 days also appear in the 30-day window.
Retired items are validated and omitted from radar output.
