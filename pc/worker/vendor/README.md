# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: exact byte-for-byte copies from `BigSimmo/ai-rules` `main` at `ce50d48721b0196e4b8317d5ba1b5293f8cb26ac (the #991 merge)` (no added header line, so SHA-256 matches canonical directly):
  - `patient-filter.mjs`: `a30849834763f9060bd4a76717d28b803725e0f70335da45f65e819e53423259`
  - `sensitive-patterns.json`: `239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `ce50d48721b0196e4b8317d5ba1b5293f8cb26ac` (the #991 merge) into `vm/services/vendor/` and the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
