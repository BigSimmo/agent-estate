# Hermes memory patient mask (JOSA-985)

_Last updated: 2026-12-19 by an agent. Last checked: 2027-01-01 by Claude (partly: installed copies)._

This is a source-only install step for Windows and Linux. It neither installs Hermes dependencies nor starts, stops, or configures any service. Do not apply to a running checkout. Keep the current installation unchanged until review and host rollout are separately authorized.

## Provenance and scope

The memory patch is `c55959537dae23378ee0431ceb2d8cc3bbf947dc`, merged in [fork PR #2](https://github.com/BigSimmo/hermes-agent/pull/2) (`787da543e6a44c5ef04004fa79fbcc62ace4d5f6`). Fork `main` later merged unrelated approval-routing changes in PR #4. This patch migrates **only** the memory mask and preserves upstream secret redaction and its URL handling. Like the fork, the mask applies to string values routed through the shared provider scrubber; it is not a filter for inline media, arbitrary plugin traffic, or historical records. A configured filter that cannot load, raises, or returns a malformed result withholds the affected text. No filter or pattern files are bundled here.

## Stage the patched source

Use the approved estate revision and a new standalone checkout on each target. These commands work in PowerShell and a POSIX shell (`python3` instead of `python` where needed); run them from the estate repository root. Git and Python 3.11+ are required. Use separate paths for a staged candidate and its disposable test checkout. This pin is intentional; for a newer upstream revision, port and retest the patch in the estate repository before upgrading.

```text
git init hermes-candidate
git -C hermes-candidate fetch --depth=1 https://github.com/NousResearch/hermes-agent.git a978188dac9f6c1aa49a06240ff8620cb5215672
git -C hermes-candidate switch --detach FETCH_HEAD
python hermes/patient-mask.py apply hermes-candidate
```

A successful apply stages exactly the two source files in the candidate checkout, leaving `HEAD` at the pinned upstream revision. The pre-install tracked source is preserved in `refs/agent-estate/josa-985/preinstall` in that checkout; keep the checkout and its `.git` directory intact. This is **not** a backup of the old installation or of runtime state. Retain the previous working installation separately. Do not commit, stash, switch branches, or run other source writers in the candidate checkout. Its source and index are checked against the exact expected trees; a dirty or unsupported checkout is not an upgrade path. On any installer failure, do not activate that checkout.

**Before running the candidate:** pin the program/service to this exact source tree (not a separate installed wheel). Set a **nonempty absolute** `HERMES_PATIENT_FILTER` in the actual Hermes process environment on each host to the existing, trusted `patient_filter.py` with its matching `sensitive-patterns.json` beside it. Verify the trusted filter and spec are readable and the spec is not degraded; do not silently fall back to an unset variable or accept a missing spec. The upstream-compatible patch is **opt-in**: leaving the variable unset disables masking. Verify the candidate offline with synthetic data before enabling providers; do not inspect or export real memory payloads. Ensure the relevant launchers continue to set the variable after restart. If any check fails, keep the previous masked installation active (or keep providers disabled).

## Undo

With the candidate inactive and before changing its source/index, run:

```text
python hermes/patient-mask.py undo hermes-candidate
```

This reverses only the exact staged patch, restores the upstream bytes and index, and retains the backup ref. Undo refuses unexpected edits instead of resetting them. It leaves an **unmasked** upstream checkout: do not run providers from it. For host rollback after authorized activation, switch back to the retained working masked installation; do not just undo the patch and restart.

## Synthetic rehearsal

Repeat the three Git setup commands with a new throwaway checkout (for example `hermes-rehearsal`), but do **not** apply the patch first. Use a Python environment with the pinned upstream's regular runtime dependencies installed. From the estate root:

```text
python hermes/test-patient-mask.py hermes-rehearsal
```

The test uses isolated temp homes, a fake filter, and an in-process provider. It tests the actual upstream manager's mirror and session-end egress, fail-closed paths, and secret-redactor composition. It also checks install refusal on a concurrent edit, idempotence, backup, and exact undo. No live provider, runtime files, or patient data are needed.
