# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: exact byte-for-byte copies from `BigSimmo/ai-rules` `main` at `1301e31f3aa0b9c4a476dd7518c0315757a5698d (the #997 merge)` (no added header line, so SHA-256 matches canonical directly):
  - `patient-filter.mjs`: `1e93fae3b163d05a17bffd72a5e9cafaa2c7d813d2d00731627495a441495b29`
  - `sensitive-patterns.json`: `239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `1301e31f3aa0b9c4a476dd7518c0315757a5698d` (the #997 merge) into `vm/services/vendor/` and the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
