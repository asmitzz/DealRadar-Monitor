import importlib.util
import unittest
from pathlib import Path


SPEC = importlib.util.spec_from_file_location(
    "flipkart_supercoin_watches",
    Path(__file__).resolve().parents[1] / "scripts/flipkart-supercoin-watches.py",
)
scanner = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(scanner)


class _TextSelection:
    def getall(self):
        return ['Showing 41 – 80 of 15,386 results for "watches"']


class _Page:
    def css(self, selector):
        return _TextSelection()


class FlipkartScannerTests(unittest.TestCase):
    def test_parses_advertised_pagination(self):
        self.assertEqual(scanner.advertised_pagination(_Page()), {
            "start": 41, "end": 80, "total": 15386, "pageSize": 40, "totalPages": 385,
        })

    def test_collects_variant_pids_as_independent_urls(self):
        current = "https://www.flipkart.com/example-watch/p/itm123?pid=WATABCDEFGHIJKLM"
        variants = scanner.collect_variant_urls({"variants": [{"pid": "WAT1234567890ABC"}]}, current)
        self.assertEqual(variants, {"https://www.flipkart.com/example-watch/p/itm123?pid=WAT1234567890ABC"})

    def test_default_matrix_covers_brands_and_both_audiences(self):
        self.assertIn("Titan watch for men", scanner.SEARCH_QUERIES)
        self.assertIn("Titan watch for women", scanner.SEARCH_QUERIES)
        self.assertIn("Casio watch for men", scanner.SEARCH_QUERIES)


if __name__ == "__main__":
    unittest.main()
