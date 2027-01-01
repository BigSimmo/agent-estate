# Vendored canonical patient filter

- `light-filter.mjs`: the light filter every agent shares (Josh, 1 Jan 2027). It hides labelled patient numbers, Medicare numbers and passwords, and refuses nothing. SHA-256 `ec0a423f5dfc417f2cf48c97cd49991a6d57abb38ba7a6490d337698cfb3a7d2`.
- `patient-filter.mjs`: finds the numbers and passwords for the light filter. This is the version running on the Paperclip server, newer than the ai-rules copy. SHA-256 `c0a73d48e230d6b6009df472fa9828327322cfc25b1383bca28bcfdfd3db6fbe`.
- `sensitive-patterns.json`: exact byte-for-byte copy from `BigSimmo/ai-rules` at `5cf30ead2d040a702cbb19f59525fc6cfe406f3d` (ai-rules #1005, 31 Dec 2026) (no added header line, so SHA-256 matches canonical directly):
  - `sensitive-patterns.json`: `239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `5cf30ead2d040a702cbb19f59525fc6cfe406f3d` (ai-rules #1005) `sensitive-patterns.json` into `vm/services/vendor/` (the two filters are copied from this folder) and the shared files into the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
