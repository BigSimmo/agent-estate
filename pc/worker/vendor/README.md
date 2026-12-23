# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: copied from BigSimmo/ai-rules main at `f33002d382a1fd3abdd6cb6c3673e0452ee2a896` (23 Dec 2026). Header line added to the .mjs only.
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, copied from the same ai-rules sha, synthetic data only.
- `.github/workflows/estate-checks.yml` pulls the VM copy (`vm/services/vendor/`) from the same sha; bump both together.
- Update by re-copying from a newer ai-rules sha; never hand-edit.
