# Advisory One-Concern PR Splitter (`pr_splitter`)

Strictly **advisory (non-blocking)** pure-stdlib CLI that predicts multi-round review-loop risk before a PR is opened and suggests an ordered one-concern split plan. Always exits `0` on valid input; never modifies git, GitHub, or PR labels.

## Usage

```powershell
# Automatically loads co-located splitter_model.json
git diff origin/review-base...HEAD | python -B pc/scripts/pr_splitter/pr_splitter.py --diff - --format text

# JSON output for tooling
python -B pc/scripts/pr_splitter/pr_splitter.py --diff changes.patch --repo agent-estate --format json
```

## Model & Verified Metrics (`splitter_model.json` v2)

- Trained on `NVIDIA L4` (`BAAI/bge-base-en-v1.5` ablation reported separately; offline runtime uses **zero** ML packages — 100% Python stdlib).
- Calibration mode: `gpu_trained_monotonic_logistic_v2` (non-negative monotonic constraints enforced on all 11 features; `negative_weights: []`; exact Jaccard path-token dispersion parity between training and offline serving).
- 5-fold stratified OOF CV (`n=193` historical PRs, `40` positives `>=3` review rounds, tuned threshold `0.52`):
  - ROC-AUC: **`0.8529`**
  - Brier: **`0.1473`** (95% CI `[0.1169, 0.1801]`)
  - Precision: **`0.5472`**, Recall: **`0.7250`**, F1: **`0.6237`**, FPR: **`0.1569`**
- Independent adversarial PR traps suite (`34` PRs): **`34/34`** exact `should_split` agreement (`12/12` clean `False`, `3/3` bundled traps `True`, `19/19` single-concern traps `False`).

## Safeguards & Known Limits

- Advisory only (`"advisory_only": true, "blocking": false`); never replaces required GitHub checks or independent review under `AGENT-CONTRACT.md`.
- If a caller supplies a custom model with negative weights on monotonic risk features, `pr_splitter.py` sets `raw_model_collinear_inversion_detected: true` and falls back to the built-in monotonic prior.
- Short synthetic multi-concern diffs with tiny churn can yield conservative raw probability scores while still setting `should_split: true` via concern-cluster count.

## Tests

```powershell
python -B -m unittest discover -s pc/scripts/pr_splitter -p "test_*.py" -v
```

## Undo (1 Step)

```powershell
git revert <merge-sha>
```
(Or close the PR before merging; zero live hooks, schedules, or settings are modified.)
