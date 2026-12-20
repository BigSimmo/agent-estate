# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: copied from BigSimmo/ai-rules main at `f8cacca30c1ffc8f71165d6f023498dfc6fde312` (20 Dec 2026; includes PR 666 slow-regex fix, PR 681 secret-key fixes and the JOSA-1138 prose-secret patterns). Header line added to the .mjs only.
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, copied from the same ai-rules sha, synthetic data only.
- `.github/workflows/estate-checks.yml` pulls the VM copy (`vm/services/vendor/`) from the same sha; bump both together.
- Local patch on top of that sha: PIN/passcode keys in serialised JSON (see the LOCAL PATCH header line in `patient-filter.mjs`); the same fix is needed in ai-rules before the next re-vendor.
- Update by re-copying from a newer ai-rules sha; never hand-edit.
