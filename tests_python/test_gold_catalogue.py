import importlib.util
import unittest
from pathlib import Path


SPEC = importlib.util.spec_from_file_location(
    "gold_catalogue",
    Path(__file__).resolve().parents[1] / "scripts/gold_catalogue.py",
)
catalogue = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(catalogue)


class GoldCatalogueTests(unittest.TestCase):
    def test_keeps_a_tracked_24k_brand(self):
        self.assertEqual(
            catalogue.is_tracked_gold("Kalyan Jewellers 24K (999) Lotus Gold Bar 10 gms"),
            "Kalyan Jewellers",
        )

    def test_drops_an_excluded_brand(self):
        self.assertIsNone(catalogue.is_tracked_gold("Earth Mint 0.05 G 24 Kt (999) Lightweight Gold Coin"))
        self.assertIsNone(catalogue.is_tracked_gold("Zen Diamond India 24 KT Gold Coin- 1 gm"))

    def test_drops_plated_and_silver(self):
        self.assertIsNone(catalogue.is_tracked_gold("Estele 24 Kt Gold and Silver Plated Pendant"))
        self.assertIsNone(catalogue.is_tracked_gold("Kalamandir 999 Fine Silver Bar"))

    def test_reads_a_flipkart_gold_card(self):
        html = """
        "productInfo":{"value":{"id":"CONHNFNJYHB437W7","baseUrl":"/kalyan-gold/p/itmabc",
        "titles":{"superTitle":"Kalyan Jewellers","title":"Kalyan Jewellers 24 (999) K 1 g Gold Coin"},
        "pricing":{"prices":[{"strikeOff":false,"value":15900}]}}}
        """
        rows = catalogue.flipkart_records(html)
        self.assertEqual(rows[0]["brand"], "Kalyan Jewellers")
        self.assertEqual(rows[0]["id"], "CONHNFNJYHB437W7")
        self.assertEqual(rows[0]["price"], 15900)

    def test_reads_an_amazon_result_near_its_asin(self):
        html = '<div data-asin="B08KSPYJX2"></div><h2 aria-label="MMTC PAMP 24K 999.9 Gold Coin 2 Gram"></h2><span class="a-price-whole">31,260</span>'
        rows = catalogue.amazon_records(html)
        self.assertEqual(rows[0]["id"], "B08KSPYJX2")
        self.assertEqual(rows[0]["brand"], "MMTC-PAMP")
        self.assertEqual(rows[0]["price"], 31260)


if __name__ == "__main__":
    unittest.main()
