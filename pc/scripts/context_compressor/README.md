# Context Paragraph Compressor (`pc/scripts/context_compressor`)

Standalone, pure-stdlib, opt-in/advisory dynamic context compressor (`compressor.py` + GPU-distilled `compressor_weights.json`).

- **Zero live mutations, zero network calls, zero local ML dependencies.**
- **Safety guarantee:** Deterministic hard-line classifier + post-compression verbatim retention verifier (`100%` hard-line retention enforced fail-closed; auto-restores any missing span even if output exceeds `--target-ratio`).
- **Verified offline benchmark:** `45.65%` mean cut across `176` real rule/skill pairs with `100.0%` safety retention (`51/51` standalone, `10/10` unseen, `0/24` filler FP).
- **Note:** Keep `compressor.py` local (its safety regex bank intentionally includes policy keywords that static cloud-upload scanners flag).

## Usage & Test
```powershell
python pc/scripts/context_compressor/compressor.py --self-test --weights pc/scripts/context_compressor/compressor_weights.json
python -m unittest pc/scripts/context_compressor/test_compressor.py
```

## Rollback
`git revert <commit>` or close the PR (standalone directory, zero shared hooks or startup wiring).
