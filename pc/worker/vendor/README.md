# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: copied from BigSimmo/ai-rules at `f4582b50f0f3878842b2a35510fa160b4fc0bf84` (PR 666, slow-regex fix). Header line added to the .mjs only.
- `../fixtures/safety-gate-cases.json`: shared B3 case file, same sha, synthetic data only.
- Update by re-copying from a newer ai-rules sha; never hand-edit.
