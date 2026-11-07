import importlib.util
import unittest
from pathlib import Path


SPEC = importlib.util.spec_from_file_location(
    "flipkart_pincode_stock",
    Path(__file__).resolve().parents[1] / "scripts/flipkart-pincode-stock.py",
)
checker = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(checker)


def sellers_payload(serviceable: bool, reason: str | None = None) -> dict:
    cause = {"type": reason, "value": False} if reason else None
    return {
        "RESPONSE": {
            "pageContext": {
                "titles": {"title": "Titan Metal Automatic Analog Watch  - For Men"},
                "pricing": {"finalPrice": {"value": 40993}, "mrp": 40995, "fsp": 40993},
                "trackingDataV2": {
                    "sellerName": "Wizrob Fashion",
                    "listingId": "LSTWATGKHHBTRGYG26M5BUAWQ",
                    "serviceable": serviceable,
                },
            },
            "data": {
                "product_seller_detail_1": {
                    "data": [{
                        "value": {
                            "deliveryMessages": [{"text": "Delivery by Tomorrow, Sunday" if serviceable else "Not deliverable"}],
                            "npsListing": {
                                "serviceable": serviceable,
                                "promise": {
                                    "availability": {"isAvailable": {"value": True}, "maxQuantity": 1, "state": "AVAILABLE"},
                                    "serviceabilityOptions": [{
                                        "isServiceable": {"value": serviceable, "cause": cause} if cause else {"value": serviceable},
                                        "shipmentMovementType": "intra_city" if serviceable else "inter_zone",
                                    }],
                                },
                            },
                        }
                    }]
                }
            },
        }
    }


class FlipkartPincodeStockTests(unittest.TestCase):
    def test_parses_pid_and_listing_from_affiliate_url(self):
        target = checker.parse_flipkart_target(
            "https://www.flipkart.com/titan-metal-mechanical-analog-watch-men/p/itm704180f082dfa"
            "?pid=WATGKHHBTRGYG26M&lid=LSTWATGKHHBTRGYG26M5BUAWQ&affid=rohanpouri"
        )
        self.assertEqual(target["pid"], "WATGKHHBTRGYG26M")
        self.assertEqual(target["lid"], "LSTWATGKHHBTRGYG26M5BUAWQ")

    def test_rejects_url_without_pid(self):
        with self.assertRaises(ValueError):
            checker.parse_flipkart_target("https://www.flipkart.com/search?q=titan+watch")

    def test_accepts_product_url_without_pid(self):
        target = checker.parse_flipkart_target(
            "https://www.flipkart.com/muthoot-pappachan-24-995-k-1-g-gold-bar/p/itm82f097ab9fcde"
            "?src=ot&&affid=adminpais&affExtParam1=HPHC3014544"
        )
        self.assertIsNone(target["pid"])
        self.assertEqual(
            target["url"],
            "https://www.flipkart.com/muthoot-pappachan-24-995-k-1-g-gold-bar/p/itm82f097ab9fcde",
        )

    def test_reads_pid_from_the_product_page_sellers_link(self):
        html = (
            '<a href="/sellers?pid=CONHRGSUEXEGCSBA">See other sellers</a>'
            '<a href="/watch/p/itm123?pid=WATGY7VGERHN6E4Z">Recommended</a>'
        )
        self.assertEqual(checker.pid_from_product_html(html), "CONHRGSUEXEGCSBA")

    def test_ignores_several_unrelated_pid_fields(self):
        html = '"pid":"WATGY7VGERHN6E4Z" "pid":"CONHRGSUEXEGCSBA"'
        self.assertIsNone(checker.pid_from_product_html(html))

    def test_marks_serviceable_pincode_deliverable(self):
        row = checker.interpret_sellers_payload(sellers_payload(True), "751001", "Bhubaneswar")
        self.assertEqual(row["status"], "deliverable")
        self.assertEqual(row["delivery"], "Delivery by Tomorrow, Sunday")
        self.assertEqual(row["price"], 40993)
        self.assertEqual(row["seller"], "Wizrob Fashion")
        self.assertEqual(row["availability"], "AVAILABLE")
        self.assertEqual(row["shipment"], "intra_city")

    def test_marks_unserviceable_pincode(self):
        row = checker.interpret_sellers_payload(sellers_payload(False, "NS_NO_SERVICEABLE_VENDOR"), "560001", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertFalse(row["serviceable"])
        self.assertIn("NS_NO_SERVICEABLE_VENDOR", row["reasons"])

    def test_prefix_expands_to_one_thousand_pincodes(self):
        places = checker.pins_for_prefix("751")
        self.assertEqual(len(places), 1000)
        self.assertEqual(places[0]["pincode"], "751000")
        self.assertEqual(places[-1]["pincode"], "751999")

    def test_summary_lists_only_deliverable_pincodes(self):
        report = checker.summary(
            {"pid": "WATGKHHBTRGYG26M", "lid": None, "url": None},
            [
                checker.interpret_sellers_payload(sellers_payload(True), "751001", "Bhubaneswar"),
                checker.interpret_sellers_payload(sellers_payload(False, "NS_NO_SERVICEABLE_VENDOR"), "560001", "Bengaluru"),
            ],
        )
        self.assertEqual([row["pincode"] for row in report["deliverable"]], ["751001"])
        self.assertEqual(report["checked"], 2)


if __name__ == "__main__":
    unittest.main()
