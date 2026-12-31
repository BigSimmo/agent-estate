# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: exact byte-for-byte copies from `BigSimmo/ai-rules` at `892e99584f53ff5b04c2a51d1bab46a4d3d3592b` (ai-rules #1005, 31 Dec 2026) (no added header line, so SHA-256 matches canonical directly):
  - `patient-filter.mjs`: `2737dfc268e774ac612e3a46216f31794a83821cdf964dae29c07d4c845d98d0`
  - `sensitive-patterns.json`: `239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `892e99584f53ff5b04c2a51d1bab46a4d3d3592b` (ai-rules #1005) into `vm/services/vendor/` and the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
