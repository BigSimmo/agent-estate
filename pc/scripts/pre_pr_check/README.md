# Pre-PR check

Run the checker locally from the agent-estate checkout with Python 3.10 or later.

    git diff origin/review-base...HEAD | python -B pc/scripts/pre_pr_check/pre_pr_check.py --diff - --repo agent-estate --format json

Pass the PR body file with --pr-body and a text file or JSON array of comment strings or objects with --comments. Use --files for paths missing from an abbreviated diff. The checker reads the shared Windows privacy filter and pattern policy from the folder named by AI_RULES_DIR, else an ai-rules checkout beside this repository, else C:\Users\joshs\ai-rules.

The bundled v2 model reports an advisory probability and a flag at 0.55. Deterministic findings are separate. Review live-write findings against the full control flow and check the recorded PR head, review identities, dependencies, and resolved threads on GitHub. The local checker sees only the supplied diff and metadata.

The default exit code is zero for any advisory finding. Use --fail-on critical, --fail-on high, or --fail-on warn to opt into exits of 2 for a critical finding or 1 for another finding meeting the threshold. An input, model, or screening error exits 3. Findings never include matched sensitive text.

Run the tests with:

    python -B -m unittest pc/scripts/pre_pr_check/test_pre_pr_check.py

Set PRE_PR_TRAPS_SUITE to a local copy of pr_traps_suite.json to run the fixture outside the estate PC.

Close the PR to undo an unmerged change. Revert the merge commit if it is later merged.
