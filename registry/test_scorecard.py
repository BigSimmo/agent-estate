"""Unit tests for registry/scorecard.py (stdlib only). Verifies rubric parity, math, stress tests, CLI and safety."""
from datetime import date
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import scorecard  # noqa: E402
import trends  # noqa: E402

BASELINE_SCORES = {
    "C1": 92.0, "C2": 89.0, "C3": 88.0, "C4": 91.0, "C5": 95.0, "C6": 90.0,
    "C7": 86.0, "C8": 84.0, "C9": 93.0, "C10": 94.0, "C11": 88.0, "C12": 87.0,
}
BASELINE_CONFS = {cid: 96.0 for cid in BASELINE_SCORES}


class RubricTests(unittest.TestCase):
    def test_rubric_totals_and_uniqueness(self):
        rubric = scorecard.load_rubric()
        subs = rubric["submetrics"]
        self.assertEqual(len(rubric["components"]), 12)
        self.assertEqual(len(subs), 210)
        self.assertEqual(len({s["id"] for s in subs}), 210)
        self.assertEqual(len(rubric["couplingEdges"]), 15)
        w_hundredths = sum(round(c["weight"] * 100) for c in rubric["components"])
        self.assertEqual(w_hundredths, 100)

        for c in rubric["components"]:
            cs = [s for s in subs if s["component"] == c["id"]]
            self.assertEqual(sum(s["maxPoints"] for s in cs), 100, c["id"])
            for dim, weight in scorecard.DIM_WEIGHTS.items():
                self.assertEqual(sum(s["maxPoints"] for s in cs if s["dimension"] == dim), weight, f"{c['id']}-{dim}")

        self.assertEqual(sum(s["maxPoints"] for s in subs), 1200)
        self.assertEqual(sum(s["maxPoints"] for s in subs if s["speed"] == "Rapid"), 715)
        self.assertEqual(sum(s["maxPoints"] for s in subs if s["speed"] == "Deep"), 485)
        self.assertEqual(sum(s["maxPoints"] for s in subs if s["cadenceClass"] == "L"), 610)
        self.assertEqual(sum(s["maxPoints"] for s in subs if s["cadenceClass"] == "W"), 493)
        self.assertEqual(sum(s["maxPoints"] for s in subs if s["cadenceClass"] == "M"), 97)
        scorecard.assert_public_safe(rubric)


class FreshnessAndFormulaTests(unittest.TestCase):
    def test_freshness_decay_points(self):
        self.assertAlmostEqual(scorecard.freshness(6, "L"), 0.930, places=3)
        self.assertAlmostEqual(scorecard.freshness(12, "L"), 0.853, places=3)
        self.assertAlmostEqual(scorecard.freshness(24, "L"), 0.717, places=3)
        self.assertAlmostEqual(scorecard.freshness(168, "L"), 0.090, places=3)
        self.assertAlmostEqual(scorecard.freshness(336, "L"), 0.008, places=3)
        self.assertAlmostEqual(scorecard.freshness(24, "W"), 1.000, places=3)
        self.assertAlmostEqual(scorecard.freshness(168, "W"), 0.552, places=3)
        self.assertAlmostEqual(scorecard.freshness(336, "W"), 0.276, places=3)
        self.assertAlmostEqual(scorecard.freshness(720, "W"), 0.057, places=3)
        self.assertAlmostEqual(scorecard.freshness(168, "M"), 1.000, places=3)
        self.assertAlmostEqual(scorecard.freshness(336, "M"), 0.851, places=3)
        self.assertAlmostEqual(scorecard.freshness(720, "M"), 0.588, places=3)
        self.assertAlmostEqual(scorecard.freshness(1440, "M"), 0.294, places=3)

    def test_ex1_healthy_baseline(self):
        out = scorecard.evaluate_estate(BASELINE_SCORES, BASELINE_CONFS, {})
        self.assertEqual((out["p_mean"], out["pi_couple"], out["sys_cap"], out["s_sys"], out["c_sys"], out["light"]),
                         (90.25, 0.0, 100.0, 90.2, 96.0, "GREEN"))

    def test_ex2_c4_gateway_outage(self):
        scores = dict(BASELINE_SCORES, C4=38.0)
        out = scorecard.evaluate_estate(scores, BASELINE_CONFS, {"C4": ["P1-02"]})
        self.assertEqual((out["p_mean"], out["pi_couple"], out["sys_cap"], out["s_sys"], out["light"]),
                         (74.54, 4.26, 74.0, 70.3, "YELLOW"))

    def test_stress_a_wa_health_p0(self):
        scores = {c: 100.0 for c in BASELINE_SCORES}
        confs = {c: 100.0 for c in BASELINE_SCORES}
        out = scorecard.evaluate_estate(scores, confs, {"C10": ["P0-02"]})
        self.assertEqual((out["capped"]["C10"], out["p_mean"], out["sys_cap"], out["s_sys"], out["light"]),
                         (25.0, 63.25, 49.0, 49.0, "RED"))

    def test_stress_b_verify_all_partial(self):
        scores = {c: 94.0 for c in BASELINE_SCORES}
        out = scorecard.evaluate_estate(scores, BASELINE_CONFS, {"C1": ["P1-01"]})
        self.assertEqual((out["capped"]["C1"], out["p_mean"], out["pi_couple"], out["sys_cap"], out["s_sys"], out["light"]),
                         (55.0, 85.41, 0.15, 74.0, 74.0, "YELLOW"))

    def test_stress_c_pc_asleep_6h_and_24h_bound(self):
        scores = dict(BASELINE_SCORES, C4=88.0, C9=86.0, C10=89.0)
        confs = dict(BASELINE_CONFS, C2=79.1, C4=90.0, C9=86.0, C10=89.0)
        asleep = scorecard.evaluate_estate(
            scores, confs, {"C2": ["PC_ASLEEP_CAP"]}, pc_asleep_deferred=True
        )
        self.assertEqual((asleep["capped"]["C2"], asleep["s_sys"], asleep["c_sys"], asleep["light"]),
                         (79.0, 88.0, 92.5, "YELLOW"))

        dead_scores = dict(BASELINE_SCORES, C2=22.0)
        dead = scorecard.evaluate_estate(dead_scores, BASELINE_CONFS, {"C2": ["P1-02"]})
        self.assertEqual((dead["p_mean"], dead["pi_couple"], dead["sys_cap"], dead["s_sys"], dead["light"]),
                         (59.98, 1.40, 74.0, 58.6, "YELLOW"))

    def test_stress_d_parked_renormalization(self):
        out = scorecard.evaluate_estate(BASELINE_SCORES, BASELINE_CONFS, {}, parked=("C3",))
        self.assertEqual((out["p_mean"], out["s_sys"], out["c_sys"], out["light"]),
                         (90.45, 90.4, 96.0, "GREEN"))

    def test_stress_e_14_day_stale_canonical_and_actual_rubric(self):
        l_pts, l_c = scorecard.score_submetric(60, 0.95, "VERIFIED-LIVE", 336, "L")
        w_pts, w_c = scorecard.score_submetric(25, 0.95, "VERIFIED-LIVE", 336, "W")
        m_pts, m_c = scorecard.score_submetric(15, 0.95, "VERIFIED-LIVE", 336, "M")
        raw = l_pts + w_pts + m_pts
        conf = (60 * l_c + 25 * w_c + 15 * m_c) / 100.0
        canon = scorecard.evaluate_estate(
            {c: raw for c in BASELINE_SCORES},
            {c: conf for c in BASELINE_SCORES},
            {c: ["P2-01"] for c in BASELINE_SCORES},
        )
        self.assertEqual((canon["s_sys"], canon["c_sys"], canon["light"]), (64.1, 20.1, "YELLOW"))

        rubric = scorecard.load_rubric()
        obs = {
            "mode": "Rapid",
            "generatedAtUtc": "2026-12-23T10:00:00Z",
            "vetoes": {c: ["P2-01"] for c in BASELINE_SCORES},
            "submetrics": {
                sm["id"]: {
                    "rawAnchorRatio": 0.95,
                    "provenanceTag": "VERIFIED-LIVE",
                    "ageHours": 336,
                    "probeRef": "stale-test",
                }
                for sm in rubric["submetrics"]
            },
        }
        actual_card = scorecard._build_scorecard_from_observations(obs, rubric)
        self.assertEqual(actual_card["summary"]["compositeScore"], 63.0)
        self.assertEqual(actual_card["summary"]["evidenceConfidencePct"], 18.0)
        self.assertEqual(actual_card["summary"]["statusLight"], "YELLOW")


class SafetyFormattingAndCliTests(unittest.TestCase):
    def test_public_safety_rejects_sensitive_strings(self):
        for bad in (
            {"x": "owner@example.com"},
            {"x": "sk-1234567890abcdef"},
            {"x": "Bearer abcdefghijklmnop"},
            {"x": "C:\\Users\\alice\\secret.txt"},
            {"x": "UMRN 12345678"},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                scorecard.assert_public_safe(bad)

    def test_sunday_line_and_josh_card_format(self):
        summary = {
            "compositeScore": 90.2,
            "deltaVsPrevious": 1.4,
            "evidenceConfidencePct": 96.0,
            "statusLight": "GREEN",
            "activeVetoes": {"P0": [], "P1": [], "P2": []},
        }
        sline = scorecard.format_sunday_line(summary)
        self.assertLessEqual(len(sline), 78)
        self.assertEqual(sline, "Estate score: 90.2/100 (+1.4) | Confidence 96% | Vetoes: 0 P0, 0 P1, 0 P2")

        card_text = scorecard.format_josh_card({"summary": summary})
        blocks = card_text.split("\n\n")
        self.assertEqual(len(blocks), 3)
        self.assertLessEqual(len(card_text.split()), 60)

    def test_registry_snapshot_and_trends_integration(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            (out_dir / "build_status.json").write_text(
                json.dumps({"counts": {"total": 600, "stale": 100, "expired": 0, "expiring14": 2}}),
                encoding="utf-8",
            )
            (out_dir / "docs_report.json").write_text(
                json.dumps({"counts": {"ok": 20, "review-due": 4, "missing": 0}}),
                encoding="utf-8",
            )
            (out_dir / "fact_check.json").write_text(json.dumps({"conflicts": []}), encoding="utf-8")
            history = out_dir / "scorecard-history.jsonl"
            # Seed 2 prior falling points so the 3rd snapshot produces a "score" trendsPayload
            history.write_text(
                "\n".join([
                    json.dumps({"t": "2026-12-09", "compositeScore": 90.0}),
                    json.dumps({"t": "2026-12-16", "compositeScore": 85.0}),
                ]) + "\n",
                encoding="utf-8",
            )
            script = str(Path(__file__).with_name("scorecard.py"))
            done = subprocess.run(
                [sys.executable, "-B", script, "registry-snapshot",
                 "--out-dir", str(out_dir), "--as-of", "2026-12-23", "--history", str(history)],
                capture_output=True, text=True, check=True,
            )
            card = json.loads(done.stdout)
            self.assertEqual(scorecard.validate_scorecard(card, scorecard.load_rubric()), [])
            # Unprobed live submetrics must never fabricate a GREEN verdict
            self.assertNotEqual(card["summary"]["statusLight"], "GREEN")
            self.assertEqual(len(history.read_text(encoding="utf-8").splitlines()), 3)
            self.assertEqual(card["trendsPayload"]["metrics"][0]["kind"], "score")
            warnings = trends.build_warnings(card["trendsPayload"]["metrics"], horizon_days=14, as_of=date(2026, 12, 23))
            self.assertEqual(warnings[0]["kind"], "score")


if __name__ == "__main__":
    unittest.main()
