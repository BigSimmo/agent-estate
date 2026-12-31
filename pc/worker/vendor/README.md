# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: exact byte-for-byte copies from `BigSimmo/ai-rules` at `c13cbf1474f35dfd31f590b651d4c09d9272fc27` (ai-rules #1005, 31 Dec 2026) (no added header line, so SHA-256 matches canonical directly):
  - `patient-filter.mjs`: `1e5a469c27234dfd8db34c8f85dfe686e99eb7f6a5e8df59c98eb690f12739f7`
  - `sensitive-patterns.json`: `239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `c13cbf1474f35dfd31f590b651d4c09d9272fc27` (ai-rules #1005) into `vm/services/vendor/` and the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
