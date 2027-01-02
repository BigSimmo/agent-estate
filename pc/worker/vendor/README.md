# Vendored canonical patient filter

- `light-filter.mjs`: the light filter every agent shares (Josh, 1 Jan 2027). It hides labelled patient numbers, Medicare numbers and passwords, and refuses nothing. Josh can switch it off in one place (`"light_filter": false` in that machine's switch file); passwords stay hidden. A missing or broken setting means on. SHA-256 `30ce59975c69122bdbd3a34cf179d26bc5fac6e81060dcad637e01b6361b3712`.
- `light-finder.mjs`: finds numbers and passwords for the light filter only, so the filter gives the same result wherever it is installed. SHA-256 `b7c4f8793aeb0535ee75454817af415d56af379fcc86f46f8e248f955bd753bb`.
- `patient-filter.mjs` (the older, stricter check, still used where a write can only be allowed or refused), `sensitive-patterns.json`: exact byte-for-byte copies from `BigSimmo/ai-rules` at `5cf30ead2d040a702cbb19f59525fc6cfe406f3d` (ai-rules #1005, 31 Dec 2026) (no added header line, so SHA-256 matches canonical directly):
  - `patient-filter.mjs`: `38a1daca5a7c19bc3b70aa7ae9fc6b4b7416d267ea8fb8c3ee5df9ae3b404919`
  - `sensitive-patterns.json`: `239560081fa3505e54b12ed05b603ee0d8e4618177e355d00f5fcd8538ecb6aa`
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, synthetic data only (unchanged from `a53b860cea0fdcef2fe82a95990b67a93f6c58af`).
- `.github/workflows/estate-checks.yml` fetches ai-rules `5cf30ead2d040a702cbb19f59525fc6cfe406f3d` (ai-rules #1005) `sensitive-patterns.json` into `vm/services/vendor/` (the two filters are copied from this folder) and the shared files into the test patient-filter folder for CI runs.
- Update by re-copying from a newer `ai-rules` sha; never hand-edit.
