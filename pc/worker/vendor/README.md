# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: exact byte-for-byte copies from `BigSimmo/ai-rules` `main` at `038ed1f07b0887de2fd153122ecbeeb1c6f5574a` (no added header line, so SHA-256 matches canonical directly):
  - `patient-filter.mjs`: `b70f914b5e5a05c5a8ce4908da045991a6725b2b597ab19ce21ed9e480a340f8`
  - `sensitive-patterns.json`: `db7ba99793bfde18262912d8cc696caca51942668217fa1961c85de26f44f2d5`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `ce50d48721b0196e4b8317d5ba1b5293f8cb26ac` (the #991 merge) into `vm/services/vendor/` and the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
