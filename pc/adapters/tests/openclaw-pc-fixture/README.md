# OpenClaw PC branch-name fixture

This synthetic fixture preserves the branch-name tests from the standalone
OpenClaw PC integration fixture. The original repository was also used as a
target for manual issue-to-draft-PR rehearsals. These unit tests cover branch
naming only.

Run from the estate repository root:

```sh
python -B -m unittest discover -s pc/adapters/tests/openclaw-pc-fixture -v
```
