import importlib.util
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "flipkart_watch_catalog",
    Path(__file__).resolve().parents[1] / "scripts/flipkart_watch_catalog.py",
)
catalog = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(catalog)
brand_matches = catalog.brand_matches
card_record = catalog.card_record
keep_rating = catalog.keep_rating
merge_catalog = catalog.merge_catalog
parse_rating = catalog.parse_rating
parse_result_total = catalog.parse_result_total
queries_for = catalog.queries_for
uses_brand_facet = catalog.uses_brand_facet


class WatchCatalogTests(unittest.TestCase):
    def test_result_total_and_rating_rules(self):
        self.assertEqual(parse_result_total("Showing 1 – 40 of 1,944 results"), 1944)
        self.assertTrue(keep_rating(None))
        self.assertTrue(keep_rating(3.5))
        self.assertFalse(keep_rating(3.4))

    def test_unltd_uses_timex_group_search_with_brand_facet(self):
        unltd = next(item for item in catalog.BRANDS if item[0] == "Unltd.")
        self.assertEqual(unltd[1], "Unltd. by TIMEX Group Analog Watch")
        self.assertTrue(uses_brand_facet("Unltd.", unltd[1]))
        self.assertFalse(uses_brand_facet("Chhota Bheem", "chhota bheem watch"))

    def test_partial_brand_refresh_merges_into_existing_catalog(self):
        existing = {
            "brandRuns": [{"brand": "Titan", "kept": 1}, {"brand": "Unltd.", "kept": 1}],
            "products": [
                {"pid": "WATOLD0000000001", "brand": "Titan", "title": "Titan keep"},
                {"pid": "WATOLD0000000002", "brand": "Unltd.", "title": "Unltd. stale"},
            ],
        }
        runs, products = merge_catalog(
            existing,
            [{"brand": "Unltd.", "kept": 1}],
            [{"pid": "WATNEW0000000003", "brand": "Unltd.", "title": "Unltd. fresh", "keep": True}],
            {"Unltd."},
        )
        self.assertEqual([run["brand"] for run in runs], ["Titan", "Unltd."])
        self.assertEqual([product["pid"] for product in products], ["WATOLD0000000001", "WATNEW0000000003"])

    def test_titan_extra_query_merges_additively(self):
        self.assertEqual(
            queries_for("Titan", "watch"),
            (
                "watch",
                "Titan Automatic Analog Watch",
                "Titan Ladies Workwear Sl Automatic Analog Watch",
            ),
        )
        self.assertEqual(
            queries_for("Titan", "watch", extras_only=True),
            (
                "Titan Automatic Analog Watch",
                "Titan Ladies Workwear Sl Automatic Analog Watch",
            ),
        )
        self.assertEqual(
            queries_for("TOMMY HILFIGER", "watch", extras_only=True),
            ("TOMMY HILFIGER Automatic Analog Watch",),
        )
        self.assertEqual(
            queries_for("CASIO", "watch", extras_only=True),
            ("g shock analog watch",),
        )
        existing = {
            "brandRuns": [{"brand": "Titan", "kept": 1}],
            "products": [{"pid": "WATOLD0000000001", "brand": "Titan", "title": "Titan keep"}],
        }
        runs, products = merge_catalog(
            existing,
            [{"brand": "Titan", "kept": 1, "slices": [{"query": "Titan Automatic Analog Watch"}]}],
            [{"pid": "WATNEW0000000009", "brand": "Titan", "title": "Titan Automatic new", "keep": True}],
            {"Titan"},
            additive=True,
        )
        self.assertEqual(runs[0]["kept"], 2)
        self.assertEqual([product["pid"] for product in products], ["WATOLD0000000001", "WATNEW0000000009"])
        self.assertEqual(runs[0]["extraSlices"][0]["query"], "Titan Automatic Analog Watch")

    def test_brand_match_is_exact_or_extension(self):
        self.assertTrue(brand_matches("Titan", "Titan"))
        self.assertTrue(brand_matches("Kenneth Cole Reaction", "Kenneth Cole"))
        self.assertFalse(brand_matches("Zoop", "Zoop From Titan"))
        self.assertFalse(brand_matches("French Accent", "French Connection"))

    def test_card_keeps_watch_over_2000_with_or_without_assured(self):
        card = {
            "id": "WATDTWVVYHCZZUCC",
            "listingId": "LST123",
            "baseUrl": "/titan-watch/p/itm123?pid=WATDTWVVYHCZZUCC",
            "titles": {"superTitle": "Titan", "title": "Titan Karishma"},
            "flags": {"enableFlipkartAdvantage": True},
            "pricing": {"prices": [{"value": 4995, "strikeOff": True}, {"value": 2499, "strikeOff": False}]},
        }
        record = card_record(card, "Titan")
        self.assertEqual(record["pid"], "WATDTWVVYHCZZUCC")
        self.assertEqual(record["price"], 2499)
        self.assertTrue(record["assured"])
        cheap = dict(card)
        cheap["pricing"] = {"prices": [{"value": 1999, "strikeOff": False}]}
        self.assertIsNone(card_record(cheap, "Titan"))
        unassured = dict(card)
        unassured["id"] = "WATDTWVVYHCZZUCD"
        unassured["flags"] = {"enableFlipkartAdvantage": False}
        kept = card_record(unassured, "Titan")
        self.assertEqual(kept["pid"], "WATDTWVVYHCZZUCD")
        self.assertFalse(kept["assured"])

    def test_rating_comes_from_the_product_rating_block(self):
        rated = '"individualRatingsCount":[{"ratingValue":5,"ratingCount":10}],"rating":4.2,"ratingsCount":10'
        unrated = '"individualRatingsCount":[{"ratingValue":5,"ratingCount":0}],"rating":0,"ratingsCount":0'
        fallback = '"aggregateRating":{"ratingValue":4.4,"reviewCount":12,"ratingCount":80,"@type":"AggregateRating"}'
        self.assertEqual(parse_rating(rated), (4.2, 10))
        self.assertEqual(parse_rating(unrated), (None, None))
        self.assertEqual(parse_rating(fallback), (4.4, 80))
        self.assertEqual(parse_rating("<html>no rating</html>"), (None, None))


if __name__ == "__main__":
    unittest.main()
