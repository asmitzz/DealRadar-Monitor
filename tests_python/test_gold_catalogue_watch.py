import importlib.util
import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def load_module():
    path = ROOT / "scripts" / "gold-catalogue-watch.py"
    spec = importlib.util.spec_from_file_location("gold_catalogue_watch", path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules["gold_catalogue_watch"] = module
    # Avoid importing scrapling/network during unit tests by stubbing after path setup.
    try:
        spec.loader.exec_module(module)
    except ModuleNotFoundError as error:
        if "scrapling" not in str(error):
            raise
        raise unittest.SkipTest("scrapling is required for gold catalogue watch unit import") from error
    return module


class GoldCatalogueWatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_module()

    def test_build_item_marks_deal_from_rate(self):
        product = {
            "site": "flipkart",
            "id": "ABCDEFGHIJKLMNOP",
            "title": "Augmont 1 g 24K Gold Coin",
            "brand": "Augmont",
            "price": 10500,
            "url": "https://www.flipkart.com/x/p/itm",
            "purity": "24K",
        }
        settings = {"maxRatePerGram": 12000.0, "referenceRatePerGram": 11000.0}
        row = self.mod.build_item(product, {"price": 10500, "stockStatus": "InStock", "detailCheckedAt": "2026-01-01"}, settings, failed=False)
        self.assertEqual(row["weightGrams"], 1.0)
        self.assertEqual(row["ratePerGram"], 10500.0)
        self.assertTrue(row["isDeal"])
        self.assertEqual(row["stockStatus"], "in_stock")

    def test_catalogue_products_respects_limit(self):
        rows = self.mod.catalogue_products(None, 3)
        self.assertEqual(len(rows), 3)

    def test_soft_lane_stop_does_not_require_global_stop(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            control = Path(tmp) / "lanes.json"
            original = self.mod.LANE_CONTROL_FILE
            self.mod.LANE_CONTROL_FILE = control
            try:
                self.mod.write_lane_controls({"myntra": True, "flipkart": False, "amazon": False, "blinkit": True, "zepto": True, "instamart": True})
                self.assertTrue(self.mod.lane_enabled("myntra"))
                self.assertFalse(self.mod.lane_enabled("flipkart"))
                self.assertFalse(self.mod.should_stop("myntra"))
                self.assertTrue(self.mod.should_stop("flipkart"))
                self.assertFalse(self.mod.global_stop())
            finally:
                self.mod.LANE_CONTROL_FILE = original


if __name__ == "__main__":
    unittest.main()
