"""A missed or failed job opens a task for its owner, so the owner must be the name of a real agent."""
import json
import unittest
from pathlib import Path

# The agents that can take a task. paperclip-automation-checker.mjs matches these names exactly.
AGENTS = {"claude-cli", "claude-duet", "codex", "dot", "hermes-cloud", "hermes-local", "openclaw-cloud", "openclaw-local"}
# Changing this record needs the repository owner's own words, so its alerts stay unassigned until then.
NEEDS_OWNER_WORDS = {"gha-ai-rules-agent-approved-merge"}


class CheckerOwnersTest(unittest.TestCase):
    def test_every_checked_job_belongs_to_a_real_agent(self):
        jobs = json.loads((Path(__file__).parents[1] / "docs" / "automation-register.json").read_text(encoding="utf-8"))["jobs"]
        wrong = {job["id"]: job.get("owner") for job in jobs if job["status"] != "retired" and job["id"] not in NEEDS_OWNER_WORDS and job.get("owner") not in AGENTS}
        self.assertEqual(wrong, {}, "these alerts would reach nobody")


if __name__ == "__main__":
    unittest.main()
