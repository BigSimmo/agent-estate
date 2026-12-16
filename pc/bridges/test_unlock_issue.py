import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock

unlock = runpy.run_path(str(Path(__file__).with_name("paperclip-unlock-issue.py")))


class UnlockTest(unittest.TestCase):
    def assess(self, comments):
        issue = {"id": "task", "executionBlocker": {
            "cause": unlock["CAUSE"], "runId": "run", "recoveryActionId": "action"}}
        run = {"status": "failed", "startedAt": "2026-12-01T13:00:00+08:00", "error": "fixture"}
        client = Mock()
        client.paperclip_request.side_effect = [issue, run, comments]
        client.extract_items.side_effect = lambda items: items
        return unlock["assess"](client, "", "", "task")[1]

    def test_ambiguous_or_later_agent_work_requires_review(self):
        for date in [None, "bad", "2026-12-01T05:00:00Z", "2026-12-01T05:05:00Z"]:
            self.assertIsNone(self.assess([{"authorAgentId": "agent", "createdAt": date}]))
        self.assertIsNone(self.assess([{}] * 100))

    def test_earlier_work_does_not_block_recovery_or_copy_error_output(self):
        body = self.assess([{"authorAgentId": "agent", "createdAt": "2026-12-01T04:59:00Z"}])
        self.assertNotIn("fixture", body["executionReconciliation"]["outcomeEvidence"])


if __name__ == "__main__":
    unittest.main()
