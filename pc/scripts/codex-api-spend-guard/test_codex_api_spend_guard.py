import unittest, codex_api_spend_guard as g

class T(unittest.TestCase):
    def test_compute_levels(self):
        self.assertEqual(g.compute(50, 10, 200, 180), (40.0, False, "ok"))
        self.assertEqual(g.compute(195, 10, 200, 180)[2], "warn")
        self.assertEqual(g.compute(210, 10, 200, 180), (200.0, True, "paused"))
    def test_never_negative(self):
        self.assertEqual(g.compute(5, 10, 200, 180)[0], 0.0)
    def test_pagination_sums_all_pages(self):
        pages = {None: {"data": [{"results": [{"amount": {"value": 1.5}}]}], "has_more": True, "next_page": "p2"},
                 "p2": {"data": [{"results": [{"amount": {"value": 2.0}}, {"amount": {"value": 0.25}}]}], "has_more": False}}
        def fetch(url, key):
            return pages["p2" if "page=p2" in url else None]
        self.assertEqual(g.fetch_costs("k", 0, fetch=fetch), (3.75, 2))
    def test_day_start(self):
        self.assertEqual(g.day_start(86400 * 3 + 500), 86400 * 3)

if __name__ == "__main__":
    unittest.main()
