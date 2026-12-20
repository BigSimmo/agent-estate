"""JOSA-981 lifecycle rules not covered by test_registry.py (JOSA-1234). Synthetic data only."""
import copy
import unittest

import build


def key(**over):
    item = {"id": "synthetic-key", "name": "Synthetic key", "owner": "alice", "signInMethod": "service credential",
            "expiresOn": "2027-06-30", "renewOn": "2027-06-01", "replacementPath": "issuer"}
    item.update(over)
    return item


def report(kind="credentials", **over):
    return build.lifecycle({kind: [key(**over)]})


class KeyRules(unittest.TestCase):
    def test_baseline_synthetic_key_is_valid(self):
        r = report()
        self.assertEqual((r["keys"], r["dryRuns"], r["invalidKeys"]), (1, 1, 0))

    def test_renew_on_after_expires_on_is_invalid(self):
        self.assertEqual(report(renewOn="2027-07-01")["invalidKeys"], 1)

    def test_renew_on_equal_to_expires_on_is_valid(self):
        self.assertEqual(report(renewOn="2027-06-30")["invalidKeys"], 0)

    def test_null_expires_on_skips_ordering_check(self):
        self.assertEqual(report(expiresOn=None)["invalidKeys"], 0)

    def test_missing_expires_on_does_not_crash(self):
        item = key()
        del item["expiresOn"]
        self.assertEqual(build.lifecycle({"credentials": [item]})["invalidKeys"], 0)

    def test_placeholder_owners_are_invalid(self):
        for owner in ("", "  ", "unknown", "None", "TBD", "n/a"):
            with self.subTest(owner=owner):
                self.assertEqual(report(owner=owner)["invalidKeys"], 1)

    def test_connections_count_as_keys(self):
        r = report("connections", signInMethod="OAuth", replacementPath="consent")
        self.assertEqual((r["keys"], r["dryRuns"], r["invalidKeys"]), (1, 1, 0))
        r = report("connections", signInMethod="OAuth", replacementPath="issuer")
        self.assertEqual((r["dryRuns"], r["invalidKeys"]), (0, 1))

    def test_connection_route_by_sign_in_method(self):
        self.assertEqual(build.route("connections", {"id": "c", "signInMethod": "OAuth"}), "consent")
        self.assertEqual(build.route("connections", {"id": "c", "signInMethod": "service credential"}), "issuer")
        self.assertEqual(build.route("connections", {"id": "c", "signInMethod": "password"}), "identify")
        self.assertEqual(build.route("credentials", {"id": "login-vault-item-x"}), "login")

    def test_unknown_or_missing_replacement_path_fails_rehearsal(self):
        for path in ("identify", "login", "", None):
            with self.subTest(path=path):
                self.assertFalse(build.rehearse("credentials", key(replacementPath=path)))
        self.assertTrue(build.rehearse("credentials", key()))
        self.assertTrue(build.rehearse("credentials", key(id="login-vault-item-1", replacementPath="login")))

    def test_each_bad_date_is_invalid(self):
        for value in ("2027-6-01", "2027-13-01", "01/06/2027", "", 20270601):
            with self.subTest(value=value):
                self.assertEqual(report(renewOn=value)["invalidKeys"], 1)

    def test_key_values_never_reach_report(self):
        r = report(secret="synthetic-secret-value", value="synthetic-secret-value")
        self.assertNotIn("synthetic-secret-value", repr(r))
        self.assertEqual(set(r), {"keys", "dryRuns", "invalidKeys", "retirements", "invalidRetirements", "needsYou"})


BASE = build.lifecycle({})["retirements"]  # archived agents shipped in retired-agents/


class RetirementRules(unittest.TestCase):
    GOOD = {"id": "old-thing", "name": "Old thing", "owner": "alice", "removeOn": "2027-01-18", "deletion": "needs-you"}

    def run_item(self, **over):
        item = dict(self.GOOD, **over)
        item = {k: v for k, v in item.items() if v is not None}
        return build.lifecycle({"projects": [item]})

    def test_baseline_valid(self):
        r = self.run_item()
        self.assertEqual((r["retirements"] - BASE, r["invalidRetirements"]), (1, 0))

    def test_each_missing_field_is_invalid(self):
        for field in ("owner", "removeOn", "deletion"):
            with self.subTest(field=field):
                self.assertEqual(self.run_item(**{field: None})["invalidRetirements"], 1)

    def test_bad_removal_date_or_deletion_value_is_invalid(self):
        self.assertEqual(self.run_item(removeOn="2027-02-30")["invalidRetirements"], 1)
        self.assertEqual(self.run_item(deletion="maybe")["invalidRetirements"], 1)

    def test_placeholder_owner_is_invalid(self):
        self.assertEqual(self.run_item(owner="unknown")["invalidRetirements"], 1)

    def test_already_removed_is_valid_and_not_needs_you(self):
        r = self.run_item(deletion="already-removed")
        self.assertEqual(r["invalidRetirements"], 0)
        self.assertNotIn("projects/old-thing", r["needsYou"])

    def test_irreversible_deletes_go_to_needs_you(self):
        self.assertIn("projects/old-thing", self.run_item()["needsYou"])
        self.assertTrue(any(s.startswith("retired-agents/") for s in build.lifecycle({})["needsYou"]))

    def test_old_item_detected_by_status_and_checker_purpose(self):
        for item in ({"id": "a", "status": "retired"}, {"id": "b", "checker": {"purpose": "legacy sync"}},
                     {"id": "c", "checker": {"status": "archived"}}):
            with self.subTest(item=item):
                self.assertEqual(build.lifecycle({"projects": [item]})["invalidRetirements"], 1)

    def test_word_boundary_avoids_false_positives(self):
        for item in ({"id": "folder", "name": "Folder"}, {"id": "bold", "status": "bolder"}):
            self.assertEqual(build.lifecycle({"projects": [item]})["retirements"], BASE)

    def test_bad_checker_metadata_raises(self):
        with self.assertRaises(ValueError):
            build.lifecycle({"projects": [{"id": "x", "checker": "oops"}]})

    def test_input_not_mutated(self):
        reg = {"credentials": [key()]}
        before = copy.deepcopy(reg)
        build.lifecycle(reg)
        self.assertEqual(reg, before)


if __name__ == "__main__":
    unittest.main()
