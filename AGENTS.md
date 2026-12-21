# Agent Estate project instructions

This is the `BigSimmo/agent-estate` repository: the reviewable source snapshot for Paperclip PC adapters, bridges, and scripts (`pc/`) and Paperclip VM services (`vm/`). `CLAUDE.md` and `GEMINI.md` import this file.

## Repository layout and authority

- **Default branch:** `review-base`. Open pull requests against `review-base`.
- **Review vs installation:** Merging a pull request updates this review repository only; deploying changes to `C:\Users\joshs\.paperclip` or `/opt/paperclip` is a separate step. Agents may deploy without asking (josh, 19 Dec 2026) after taking a backup and noting a one-step undo, then verify it works.
- **Host hierarchy:** Shared working rules, ESTOP, and owner hard lines load from the host's global adapter (`ai-rules`). Never weaken or bypass them here.
- **Colab for heavy compute:** OCR, embeddings, index rebuilds, and big batch jobs go to Colab when meaningfully faster. How to run it and the cloud-agent route are in `skills/colab-operator/SKILL.md` in https://github.com/BigSimmo/ai-rules (pointer only; the rules live there).
- **Project isolation:** Keep `agent-estate` separate from clinical and product repositories (`PsychSift`, `Ward-Flow`, `Caring-contacts`, `Communication`). Do not copy clinical data or product credentials into this repo.

## Security and exclusions

- **Never commit secrets, keys, tokens, runtime state, logs, databases, backups, or patient-identifiable data (PHI).**
- Respect the private-infrastructure import exclusions listed in `README.md`; do not import excluded host-specific scripts unless explicitly approved.
- `vm/services/paperclip-guard-proxy.mjs`, `vm/services/paperclip-phi.mjs` and other guard or hardstop files (Lane 2) merge like any other PR once checks pass and an independent reviewer approves (josh, 19 Dec 2026 09:55 AWST: "agents can merge any PR and deploy without asking me. Keep main pushes blocked."). Never weaken the patient-detail (PHI) checks.
- **Risk-based review (josh, 21 Dec 2026: "only require a review for high risk PRs to prevent this backlog").** Only high-risk PRs need an independent non-author `REVIEW: APPROVE <exact head sha>`: the real guard files (guard proxy and other guard code), ESTOP, the patient filter or PHI, secrets, key and credential files, owner approval, workflows (`.github/workflows/`, `.githooks/`) and this file. Matching is by whole path segment or exact path, never a substring (so a file merely containing `key`, `token`, `auth`, `gate`, `hook`, `install`, `deploy` or `policy` is not high risk). `tools/guard-review/guard-review.config.json` holds the list and the `guard-review` check enforces it. A PR that is risky in what it does (deleting branches, live reassignment, undo races) is high risk too: the author or a reviewer adds a column-0 `RISK: high` line to the PR body or a comment, and the check then needs the approval. **Every other (low-risk) PR merges on green checks and resolved threads; no `SELF-REVIEW` comment is needed** (josh, 21 Dec 2026, friction item 23), and a trusted `REVIEW: CHANGES` still holds it. Two levels (josh, 21 Dec 2026 18:02 AWST): top-level files (ESTOP, any guard, protect or hook code, patient filter/PHI, privacy, secrets/keys/tokens, clinical, deploy/install, owner approval, guard proxy) or `RISK: top` need another agent's approval; other high-risk PRs may instead pass on a clean automatic Codex review of the exact head (comment `@codex review` after each push) plus the self-review. Any non-author agent may review. Owner override (josh, 21 Dec 2026 20:39 AWST): when Josh says in chat that he overrides the agent review on a named PR, the author agent comments a column-0 `OWNER-OVERRIDE: <full head sha>` plus `JOSH-WORDS: "<his words>" (<time> AWST)` with its `SELF-REVIEW`; that replaces the agent review, but a standing `REVIEW: CHANGES` still blocks. Never write one without his words naming that PR. Carry-over (josh, 21 Dec 2026 21:00 AWST): a verdict for an earlier head still counts when the PR's diff against the current base is byte-for-byte the same (for example a clean merge from the base), so a merge from the base needs no fresh review.
- After installing any guard proxy change, run the sign-in check in `docs/guard-proxy-install.md`; undo the install if it fails.

## Git and verification

- Before writing, verify your checkout path, branch, remote (`BigSimmo/agent-estate`), and clean state. Use an isolated worktree under `D:\Worktrees` for feature work; a cloud agent may instead use its own separate checkout and branch (josh, 21 Dec 2026, friction item 40).
- **Never push directly to `review-base` or `main`**, and **never force-push** or bypass hooks (`--no-verify`).
- Run focused tests for the scripts you touch (for example `node --test` on `pc/adapters/tests/` or `pc/scripts/test-*.mjs`, or `pytest` on `pc/bridges/test_*.py`) and report exact fresh checks.
