# Golden Benchmark Factory (`pc/scripts/golden_benchmarks`)

Standalone, pure-stdlib, read-only scorecard generator unifying evaluation receipts across `#6`, `#32`, `#9`, `#35`, `#31`, `#33`, and versioned aggregate-only plugin slots (`plugins/thread1_clinical_slot.py`, `plugins/thread3_memory_rules_slot.py`).

- **Zero live mutations, zero external CDN/network assets, zero local ML dependencies.**
- **Fail-closed plugin API v1.0.0:** Rejects missing/nonzero `phi_flags`, `contains_bucket3_text != false` (Thread 1), disallowed keys, non-finite numbers (`inf`/`nan`), bool/string numeric metrics, and non-64-hex `provenance_sha256`.
- **Honesty rule:** Missing inputs render `not_run` / `plugin_missing`; missed targets render `gap` or `fail`. Never fabricates scores.

## Usage & Test
```powershell
python pc/scripts/golden_benchmarks/run_golden_benchmarks.py --out-json _sc.json --out-html _sc.html --self-test
python -m unittest pc/scripts/golden_benchmarks/test_golden_benchmarks.py
```

## Rollback
`git revert <commit>` or close the PR (standalone directory, zero shared hooks or startup wiring).
