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
parse_rating = catalog.parse_rating
parse_result_total = catalog.parse_result_total


class WatchCatalogTests(unittest.TestCase):
    def test_result_total_and_rating_rules(self):
        self.assertEqual(parse_result_total("Showing 1 – 40 of 1,944 results"), 1944)
        self.assertTrue(keep_rating(None))
        self.assertTrue(keep_rating(3.5))
        self.assertFalse(keep_rating(3.4))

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
