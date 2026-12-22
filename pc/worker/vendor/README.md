# Vendored canonical patient filter

- `patient-filter.mjs`, `sensitive-patterns.json`: copied from BigSimmo/ai-rules at `e40bc81f2b7039f6fa3f61b10b092395d103d577` (22 Dec 2026, technical-note false alarms; also includes PR 731 PIN/passcode and escaped-quote JSON secrets, PR 666 slow-regex fix, PR 681 secret-key fixes and the JOSA-1138 prose-secret patterns). Header line added to the .mjs only.
- `../fixtures/safety-gate-cases.json`: shared B3 case file `fixtures/safety-gate-cases.json`, copied from the same ai-rules sha, synthetic data only.
- `.github/workflows/estate-checks.yml` pulls the VM copy (`vm/services/vendor/`) from the same sha; bump both together.
- Update by re-copying from a newer ai-rules sha; never hand-edit.
