import importlib.util
import json
import tempfile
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
        self.assertEqual(
            target["url"],
            "https://www.flipkart.com/titan-metal-mechanical-analog-watch-men/p/itm704180f082dfa"
            "?pid=WATGKHHBTRGYG26M&lid=LSTWATGKHHBTRGYG26M5BUAWQ",
        )

    def test_seller_lock_url_keeps_pid(self):
        target = checker.parse_flipkart_target(
            "https://www.flipkart.com/product/p/itmwathggfddygv6tjc?pid=WATHGGFDDYGV6TJC"
        )
        # Path-only URL would miss Fulfilled-by; lock helper must reattach pid.
        self.assertEqual(
            target["url"],
            "https://www.flipkart.com/product/p/itmwathggfddygv6tjc?pid=WATHGGFDDYGV6TJC",
        )
        self.assertEqual(
            checker.product_page_url_for_seller_lock(
                {"pid": "WATHGGFDDYGV6TJC", "lid": None, "url": "https://www.flipkart.com/product/p/itmwathggfddygv6tjc"}
            ),
            "https://www.flipkart.com/product/p/itmwathggfddygv6tjc?pid=WATHGGFDDYGV6TJC",
        )
        # Sticky lids must not pin the lock PDP to an OOS listing.
        self.assertEqual(
            checker.product_page_url_for_seller_lock(
                {
                    "pid": "WATHGWHZWXTHNDHP",
                    "lid": "LSTWATHGWHZWXTHNDHPUUHTK1",
                    "url": "https://www.flipkart.com/sonata/p/itm8eb8f533ce0b6?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1",
                }
            ),
            "https://www.flipkart.com/sonata/p/itm8eb8f533ce0b6?pid=WATHGWHZWXTHNDHP",
        )
        self.assertEqual(
            checker.product_page_url_for_seller_lock(
                {"pid": "WATHGWHZWXTHNDHP", "lid": "LSTWATHGWHZWXTHNDHPUUHTK1", "url": None}
            ),
            "https://www.flipkart.com/a/p/itmwathgwhzwxthndhp?pid=WATHGWHZWXTHNDHP",
        )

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

    def test_bengaluru_list_includes_560076(self):
        places = {item["pincode"]: item["place"] for item in checker.load_places(checker.DEFAULT_PLACES)}
        self.assertEqual(places["560076"], "Bengaluru")

    def test_pincode_widget_without_an_error_is_deliverable(self):
        payload = sellers_payload(False, "NO_MATCHING_PLAN_FOUND")
        payload["RESPONSE"]["pageContext"]["trackingDataV2"]["serviceable"] = False
        payload["RESPONSE"]["data"]["product_pincode_1"] = {
            "data": [{"value": {"type": "PincodeValue", "city": "Bangalore", "pincode": 560076}}]
        }
        row = checker.interpret_sellers_payload(payload, "560076", "Bengaluru")
        self.assertEqual(row["status"], "deliverable")
        self.assertEqual(row["place"], "Bengaluru")

    def test_pincode_widget_seller_error_stays_undeliverable(self):
        payload = sellers_payload(True)
        payload["RESPONSE"]["data"]["product_pincode_1"] = {
            "data": [{"value": {
                "type": "PincodeValue",
                "city": "Bangalore",
                "pincode": 560076,
                "errorCode": "NO_SERVICEABLE_SELLER",
                "errorMessage": "Currently out of stock for",
            }}]
        }
        # The explicit pincode error wins over a stale tracking flag when no
        # forward option is actually serviceable.
        payload["RESPONSE"]["data"]["product_seller_detail_1"]["data"][0]["value"]["npsListing"]["serviceable"] = False
        payload["RESPONSE"]["data"]["product_seller_detail_1"]["data"][0]["value"]["npsListing"]["promise"]["serviceabilityOptions"][0]["isServiceable"] = {
            "value": False,
            "cause": {"type": "NO_MATCHING_PLAN_FOUND"},
        }
        payload["RESPONSE"]["pageContext"]["trackingDataV2"]["serviceable"] = True
        row = checker.interpret_sellers_payload(payload, "560076", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")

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

    def test_reads_fulfilled_by_seller_from_product_html(self):
        html = (
            '9102 SuperCoins cashback on this product Fulfilled by Wizrob Fashion</div>'
            '{"finalPrice":{"value":1999}}'
        )
        self.assertEqual(checker.read_product_page_seller(html), "Wizrob Fashion")
        self.assertIsNone(checker.read_product_page_seller("Fulfilled by See other sellers"))
        self.assertTrue(checker.has_supercoin_banner(html))
        self.assertFalse(checker.has_supercoin_banner("Fulfilled by Wizrob Fashion"))
        # Presence without a parseable price is not eligible (>50% gate).
        self.assertFalse(
            checker.has_supercoin_banner(
                '9102 SuperCoins cashback on this product Fulfilled by Wizrob Fashion</div>'
            )
        )
        # Weak cashback (Tommy-style) must not count as banner.
        self.assertFalse(
            checker.has_supercoin_banner(
                '10 SuperCoins cashback with Plus {"finalPrice":{"value":13999}}'
            )
        )

    def test_interpret_banner_page_marks_supercoin_hits(self):
        hit = checker.interpret_banner_page(
            {
                "RESPONSE": {
                    "pageData": {
                        "title": "Sample Watch Title Here",
                        "sellerName": "Wizrob Fashion",
                        "finalPrice": {"value": 1999},
                        "note": "9102 SuperCoins cashback on this product",
                    }
                }
            },
            "110001",
            "Delhi",
        )
        miss = checker.interpret_banner_page({"RESPONSE": {"ok": True}}, "560001", "Bengaluru")
        self.assertEqual(hit["status"], "deliverable")
        self.assertTrue(hit["hasBanner"])
        self.assertEqual(hit["channel"], "banner")
        self.assertEqual(hit["coinAmount"], 9102)
        self.assertEqual(hit["seller"], "Wizrob Fashion")
        self.assertEqual(miss["status"], "not_deliverable")
        self.assertEqual(miss["reasons"], ["NO_SUPERCOIN_BANNER"])

    def test_banner_page_under_50_percent_is_not_a_hit(self):
        row = checker.interpret_banner_page(
            {
                "RESPONSE": {
                    "finalPrice": {"value": 2000},
                    "note": "551 SuperCoins cashback with Plus",
                    "productActionButtonData_0": {
                        "value": {"productActionButtonType": "BUY_NOW"},
                    },
                }
            },
            "110001",
            "Delhi",
        )
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("BANNER_UNDER_50", row["reasons"])

    def test_banner_page_change_address_is_not_a_hit(self):
        row = checker.interpret_banner_page(
            {
                "RESPONSE": {
                    "finalPrice": {"value": 1399},
                    "note": "1386 SuperCoins cashback with Plus",
                    "productActionButtonData_0": {
                        "value": {"productActionButtonType": "CHANGE_ADDRESS"},
                    },
                }
            },
            "560001",
            "Bengaluru",
        )
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("CHANGE_ADDRESS", row["reasons"])

    def test_banner_probe_pins_cover_metro_and_tier_c_only(self):
        rows = checker.expand_banner_probe_pins()
        pins = {pin for pin, _place in rows}
        places = {place for _pin, place in rows}
        self.assertGreaterEqual(len(pins), 2500)
        self.assertLess(len(pins), 8000)
        for place in (
            "Delhi", "Mumbai", "Bengaluru",
            "Warangal", "Vijayawada", "Ujjain", "Vapi", "Ambala", "Gandhinagar",
            "Kalyan", "Jamshedpur", "Jamnagar", "Tirupati", "Howrah", "Cuttack",
            "Hubballi", "Puducherry",
            "Raipur", "Bilaspur", "Bhawanipatna", "Sambalpur",
        ):
            self.assertIn(place, places)
        for place in ("Leh", "Port Blair", "Agartala", "Kohima", "Shimla"):
            self.assertNotIn(place, places)
        self.assertIn("110001", pins)
        self.assertIn("560001", pins)
        # Committed CSV should match the expand helper.
        csv_pins = {
            line.split(",", 1)[0]
            for line in checker.DEFAULT_BANNER_PROBE_PINS.read_text(encoding="utf-8").splitlines()[1:]
            if line.strip()
        }
        self.assertEqual(pins, csv_pins)

    def test_flipkart_channel_filters_pins_to_page_seller(self):
        wizrob = checker.interpret_sellers_payload(sellers_payload(True), "751001", "Bhubaneswar")
        other = dict(wizrob)
        other["pincode"] = "560001"
        other["place"] = "Bengaluru"
        other["seller"] = "BappaAssociates"
        filtered = checker.filter_results_by_page_seller(
            [wizrob, other],
            "Wizrob Fashion",
            channel="flipkart",
        )
        report = checker.summary(
            {"pid": "WATGKHHBTRGYG26M", "lid": None, "url": None},
            filtered,
            channel="flipkart",
            page_seller="Wizrob Fashion",
            has_banner=True,
        )
        self.assertEqual([row["pincode"] for row in report["deliverable"]], ["751001"])
        self.assertEqual(report["seller"], "Wizrob Fashion")
        self.assertEqual(report["pageSeller"], "Wizrob Fashion")
        self.assertTrue(report["hasBanner"])
        self.assertEqual(report["checked"], 2)

    def test_no_seller_filter_when_not_supercoin_eligible(self):
        """Non-eligible Flipkart products keep every deliverable seller (old behaviour)."""
        wizrob = checker.interpret_sellers_payload(sellers_payload(True), "751001", "Bhubaneswar")
        other = dict(wizrob)
        other["pincode"] = "560001"
        other["place"] = "Bengaluru"
        other["seller"] = "BappaAssociates"
        # page_seller=None mimics has_banner=False path in main().
        filtered = checker.filter_results_by_page_seller(
            [wizrob, other],
            None,
            channel="flipkart",
        )
        report = checker.summary(
            {"pid": "WATGKHHBTRGYG26M", "lid": None, "url": None},
            filtered,
            channel="flipkart",
            page_seller=None,
            has_banner=False,
        )
        self.assertEqual(
            sorted(row["pincode"] for row in report["deliverable"]),
            ["560001", "751001"],
        )
        self.assertIsNone(report["pageSeller"])
        self.assertFalse(report["hasBanner"])

    def test_product_serviceability_needs_available_and_serviceable(self):
        payload = {
            "RESPONSE": {
                "WATF4ZHHZXCSNGP4": {
                    "titles": {"title": "Titan Automatic Analog Watch"},
                    "listingSummary": {
                        "available": True,
                        "serviceable": False,
                        "listingId": "LSTWATF4ZHHZXCSNGP4JHWVJF",
                        "sellerInfo": {"name": "RetailNet"},
                        "pricing": {"finalPrice": {"value": 7993}},
                    },
                }
            }
        }
        row = checker.interpret_product_serviceability(payload, "WATF4ZHHZXCSNGP4", "560076", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("NOT_SERVICEABLE", row["reasons"])

    def test_minutes_serviceability_is_deliverable_when_buyable(self):
        payload = {
            "RESPONSE": {
                "WATF4ZHHZXCSNGP4": {
                    "titles": {"title": "Titan Automatic Analog Watch"},
                    "listingSummary": {
                        "available": True,
                        "serviceable": True,
                        "listingId": "LSTMINUTESWATCH0001",
                        "sellerInfo": {"name": "XONIGHT E-Commerce"},
                        "pricing": {"finalPrice": {"value": 7993}},
                    },
                }
            }
        }
        row = checker.interpret_product_serviceability(
            payload, "WATF4ZHHZXCSNGP4", "560076", "Bengaluru", channel="minutes"
        )
        self.assertEqual(row["status"], "deliverable")
        self.assertEqual(row["channel"], "minutes")
        self.assertEqual(row["delivery"], "Flipkart Minutes")

    def test_merge_prefers_minutes_when_both_channels_hit(self):
        flipkart = checker.interpret_sellers_payload(sellers_payload(True), "560076", "Bengaluru")
        minutes = {
            "pincode": "560076",
            "place": "Bengaluru",
            "status": "deliverable",
            "serviceable": True,
            "channel": "minutes",
            "delivery": "Flipkart Minutes",
            "seller": "XONIGHT E-Commerce",
            "title": "Titan Automatic Analog Watch",
            "price": 7993,
        }
        merged = checker.merge_pincode_results([flipkart, minutes], "560076", "Bengaluru")
        self.assertEqual(merged["status"], "deliverable")
        self.assertEqual(merged["channel"], "flipkart+minutes")
        self.assertIn("Flipkart Minutes", merged["delivery"])

    def test_change_address_cta_means_not_deliverable(self):
        payload = {"RESPONSE": {"slots": [{"widget": {"data": {
            "productActionButtonData_0": {"value": {"productActionButtonType": "CART_ADD", "text": "Add to cart"}},
            "productActionButtonData_1": {"value": {"productActionButtonType": "CHANGE_ADDRESS", "text": "Change Address"}},
        }}}]}}
        row = checker.interpret_action_buttons(payload, "110001", "Delhi")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("CHANGE_ADDRESS", row["reasons"])

    def test_buy_now_cta_without_change_address_is_deliverable(self):
        payload = {"RESPONSE": {"slots": [{"widget": {"data": {
            "productActionButtonData_0": {"value": {"productActionButtonType": "CART_ADD", "text": "Add to cart"}},
            "productActionButtonData_1": {"value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"}},
        }}}]}}
        payload["RESPONSE"]["note"] = "Fulfilled by XONIGHT E-Commerce by Today, 12 AM"
        row = checker.interpret_action_buttons(payload, "400001", "Mumbai")
        self.assertEqual(row["status"], "deliverable")
        self.assertEqual(row["delivery"], "Delivery by Today")
        self.assertEqual(row["seller"], "XONIGHT E-Commerce")

    def test_sellers_empty_stub_detected(self):
        self.assertTrue(checker.sellers_row_is_empty_stub({
            "status": "not_deliverable",
            "serviceable": False,
            "seller": None,
            "availability": None,
            "reasons": [],
        }))
        self.assertFalse(checker.sellers_row_is_empty_stub({
            "status": "not_deliverable",
            "serviceable": False,
            "seller": None,
            "availability": None,
            "reasons": ["NO_SERVICEABLE_SELLER"],
        }))
        self.assertFalse(checker.sellers_row_is_empty_stub({
            "status": "deliverable",
            "serviceable": True,
            "seller": "BUZZINDIA",
            "reasons": [],
        }))
        # API/timeout errors must not trigger page/fetch fallback.
        self.assertFalse(checker.sellers_row_is_empty_stub({
            "status": "error",
            "serviceable": False,
            "seller": None,
            "availability": None,
            "reasons": [],
            "error": "HTTP 429",
        }))

    def test_page_fetch_buy_box_with_buzzindia_is_deliverable(self):
        payload = {
            "RESPONSE": {
                "note": "Fulfilled by BUZZINDIA",
                "slots": [{"widget": {"data": {
                    "productActionButtonData_0": {
                        "value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"},
                    },
                }}}],
            }
        }
        row = checker.interpret_flipkart_page_stock(payload, "412207", "Pune")
        self.assertEqual(row["status"], "deliverable")
        self.assertEqual(row["seller"], "BUZZINDIA")
        self.assertEqual(row["source"], "page_fetch")

    def test_page_fetch_change_address_is_not_deliverable(self):
        payload = {
            "RESPONSE": {
                "slots": [{"widget": {"data": {
                    "productActionButtonData_0": {
                        "value": {"productActionButtonType": "CART_ADD", "text": "Add to cart"},
                    },
                    "productActionButtonData_1": {
                        "value": {"productActionButtonType": "CHANGE_ADDRESS", "text": "Change Address"},
                    },
                }}}],
            }
        }
        row = checker.interpret_flipkart_page_stock(payload, "560076", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("CHANGE_ADDRESS", row["reasons"])

    def test_page_fetch_ignores_recommendation_buy_now(self):
        # BUY_NOW outside productActionButtonData_* must not mark the pin deliverable.
        payload = {
            "RESPONSE": {
                "slots": [
                    {"widget": {"data": {
                        "productActionButtonData_0": {
                            "value": {"productActionButtonType": "NOTIFY_ME", "text": "Notify Me"},
                        },
                    }}},
                    {"widget": {"type": "RECOMMENDATION", "data": {
                        "cta": {"productActionButtonType": "BUY_NOW", "text": "Buy now"},
                    }}},
                ],
            }
        }
        row = checker.interpret_flipkart_page_stock(payload, "110001", "Delhi")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("NOTIFY_ME", row["reasons"])

    def test_page_fetch_fallback_only_for_metro_places(self):
        self.assertTrue(checker.place_allows_sellers_page_fallback({"place": "Pune", "pincode": "412207"}))
        self.assertTrue(checker.place_allows_sellers_page_fallback({"place": "Delhi", "pincode": "110001"}))
        self.assertTrue(checker.place_allows_sellers_page_fallback({"place": "Bengaluru", "pincode": "560001"}))
        self.assertTrue(checker.place_allows_sellers_page_fallback({"place": "Lucknow", "pincode": "226001"}))
        self.assertTrue(checker.place_allows_sellers_page_fallback({"place": "Bhubaneswar", "pincode": "751001"}))
        self.assertFalse(checker.place_allows_sellers_page_fallback({"place": "Raipur", "pincode": "492001"}))
        self.assertFalse(checker.place_allows_sellers_page_fallback({"place": "Jabalpur", "pincode": "482001"}))

    def test_minutes_needs_buy_now_and_two_hour_promise(self):
        payload = {"RESPONSE": {"slots": [{"widget": {"data": {
            "productActionButtonData_0": {"value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"}},
            "label_0": {"value": {"text": "Delivery in 45 mins"}},
        }}}]}}
        row = checker.interpret_minutes_page(payload, "560001", "Bengaluru")
        self.assertEqual(row["status"], "deliverable")
        self.assertEqual(row["channel"], "minutes")
        self.assertIn("45", row["delivery"] or "")

    def test_buy_now_without_fast_promise_is_not_minutes(self):
        payload = {"RESPONSE": {"slots": [{"widget": {"data": {
            "productActionButtonData_0": {"value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"}},
            "label_0": {"value": {"text": "by 11 Nov, Wed"}},
        }}}]}}
        row = checker.interpret_minutes_page(payload, "560001", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("NO_MINUTES_PROMISE", row.get("reasons") or [])

    def test_blank_minutes_widget_alone_is_not_enough(self):
        # Widget stubs appear even when UI shows Not deliverable / far-away SLA.
        payload = {
            "RESPONSE": {
                "slots": [
                    {
                        "widget": {
                            "data": {
                                "productActionButtonData_0": {
                                    "value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"}
                                },
                                "trackerData_1": {
                                    "tracking": {"contentTitle": "minutes_delivery_sla"}
                                },
                                "label_far": {"value": {"text": "by 11 Nov, Wed"}},
                                "default_fk_pp_delivery_widget_minutes_delivery_0": {
                                    "value": {
                                        "tagData_0": {"value": {"text": " "}},
                                        "icon_0": {"value": {"name": "TruckIconMoped"}},
                                        "label_0": {"value": {"text": "Delivery in"}},
                                    }
                                },
                            }
                        }
                    }
                ]
            }
        }
        row = checker.interpret_minutes_page(payload, "560011", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("NO_MINUTES_PROMISE", row.get("reasons") or [])

    def test_express_icon_alone_is_not_minutes(self):
        # Express + Minutes widget stubs appear even when Flipkart shows Not deliverable.
        payload = {
            "RESPONSE": {
                "slots": [
                    {
                        "widget": {
                            "data": {
                                "productActionButtonData_0": {
                                    "value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"}
                                },
                                "trackerData_1": {
                                    "tracking": {"contentTitle": "minutes_delivery_sla"}
                                },
                                "icon_express": {"value": {"name": "ExpressIconBold"}},
                                "default_fk_pp_delivery_widget_minutes_delivery_0": {
                                    "value": {
                                        "tagData_0": {"value": {"text": " "}},
                                        "icon_0": {"value": {"name": "TruckIconMoped"}},
                                        "label_0": {"value": {"text": "Delivery in"}},
                                    }
                                },
                            }
                        }
                    }
                ]
            }
        }
        row = checker.interpret_minutes_page(payload, "560076", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("NO_MINUTES_PROMISE", row.get("reasons") or [])

    def test_select_delivery_location_is_soft_miss(self):
        payload = {
            "RESPONSE": {
                "slots": [
                    {
                        "widget": {
                            "data": {
                                "productActionButtonData_0": {
                                    "value": {"productActionButtonType": "BUY_NOW", "text": "Buy now"}
                                },
                                "label_0": {"value": {"text": "Select delivery location"}},
                            }
                        }
                    }
                ]
            }
        }
        row = checker.interpret_minutes_page(payload, "560076", "Bengaluru")
        self.assertEqual(row["status"], "not_deliverable")
        self.assertIn("SELECT_LOCATION", row.get("reasons") or [])

    def test_junk_corporation_area_is_skipped(self):
        points = checker.area_points(
            {
                "pincode": "560011",
                "place": "Bangalore",
                "state": "Karnataka",
                "source": "quickcommercemap",
                "latitude": 12.9716,
                "longitude": 77.5946,
                "areas": ["Bengaluru Central City Corporation"],
            }
        )
        self.assertEqual(points, [])

    def test_sellers_miss_stays_flipkart_not_deliverable(self):
        sellers = checker.interpret_sellers_payload(sellers_payload(False), "302001", "Jaipur")
        sellers["channel"] = "flipkart"
        self.assertEqual(sellers["status"], "not_deliverable")
        self.assertEqual(sellers["channel"], "flipkart")

    def test_city_pins_use_shared_centroids(self):
        places = {item["pincode"]: item for item in checker.load_places(checker.DEFAULT_PLACES)}
        row = places["560076"]
        self.assertEqual(row["place"], "Bengaluru")
        self.assertIn("latitude", row)
        self.assertIn("longitude", row)
        body = checker.location_body_for_place(row)
        self.assertEqual(body["addressInfo"]["pincode"], "560076")
        self.assertEqual(body["addressInfo"]["city"], "Bengaluru")

    def test_city_pins_include_seeded_postal_areas(self):
        places = {item["pincode"]: item for item in checker.load_places(checker.DEFAULT_PLACES)}
        row = places["560076"]
        self.assertIn("areas", row)
        self.assertGreaterEqual(len(row["areas"]), 1)
        names = [
            area if isinstance(area, str) else str(area.get("name") or "")
            for area in row["areas"]
        ]
        self.assertTrue(any("Bannerghatta" in name or "Hulimavu" in name for name in names))

    def test_area_names_include_seeded_localities(self):
        place = {
            "pincode": "560076",
            "place": "Bengaluru",
            "areas": ["Hulimavu", {"name": "Mico Layout"}, "Hulimavu"],
        }
        names = checker.area_names(place)
        self.assertEqual(names[:2], ["Hulimavu", "Mico Layout"])
        self.assertIn("Bengaluru", names)

    def test_proxy_pool_round_robin_and_normalize(self):
        self.assertEqual(
            checker._normalize_proxy_url("http://user:pass@1.2.3.4:8080"),
            "http://user:pass@1.2.3.4:8080",
        )
        self.assertEqual(checker._normalize_proxy_url("10.0.0.1:3128"), "http://10.0.0.1:3128")
        self.assertIsNone(checker._normalize_proxy_url("# comment"))
        pool = checker.ProxyPool(["http://a:1", "http://b:2", "http://a:1"])
        self.assertEqual(len(pool), 2)
        self.assertEqual(pool.next(), "http://a:1")
        self.assertEqual(pool.next(), "http://b:2")
        self.assertEqual(pool.next(), "http://a:1")

    def test_load_proxy_list_from_env_string(self):
        proxies = checker.load_proxy_list(
            env_value="http://a:1, http://b:2\nhttp://a:1",
            file_path="/tmp/dealradar-missing-proxies.txt",
        )
        self.assertEqual(proxies, ["http://a:1", "http://b:2"])

    def test_parse_retry_after_seconds_and_missing(self):
        self.assertEqual(checker.parse_retry_after("12"), 12.0)
        self.assertIsNone(checker.parse_retry_after(None))
        self.assertIsNone(checker.parse_retry_after(""))

    def test_result_cache_removed(self):
        self.assertFalse(hasattr(checker, "ResultCache"))

    def test_maps_url_uses_exact_coordinates(self):
        url = checker.maps_url(12.902059, 77.601189, "Bilekahalli, Bangalore")
        self.assertEqual(url, "https://www.google.com/maps?q=12.902059,77.601189")
        self.assertNotIn("Bilekahalli", url)

    def test_apply_verified_coords_overlays_areas(self):
        places = [
            {
                "pincode": "560076",
                "place": "Bangalore",
                "state": "Karnataka",
                "areas": [
                    {"name": "Bilekahalli", "latitude": 1.0, "longitude": 2.0},
                    {"name": "Hulimavu"},
                ],
            }
        ]
        verified = {
            checker.verified_coord_key("560076", "Bilekahalli"): {
                "pincode": "560076",
                "name": "Bilekahalli",
                "address": "Bilekahalli, Bangalore",
                "latitude": 12.9021,
                "longitude": 77.6012,
                "mapsUrl": "https://www.google.com/maps?q=12.902100,77.601200",
                "coordSource": "flipkart-verified",
            }
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "verified.json"
            path.write_text(json.dumps(verified), encoding="utf-8")
            out = checker.apply_verified_coords_to_places(places, path)
        area = out[0]["areas"][0]
        self.assertEqual(area["coordSource"], "flipkart-verified")
        self.assertAlmostEqual(area["latitude"], 12.9021)
        self.assertAlmostEqual(area["longitude"], 77.6012)
        self.assertTrue(area["mapsUrl"])

    def test_area_points_prefer_flipkart_verified(self):
        points = checker.area_points(
            {
                "pincode": "560076",
                "place": "Bangalore",
                "state": "Karnataka",
                "areas": [
                    {
                        "name": "Hulimavu",
                        "latitude": 12.8793,
                        "longitude": 77.5958,
                        "coordSource": "arcgis",
                        "mapsUrl": "https://www.google.com/maps?q=12.879300,77.595800",
                    },
                    {
                        "name": "Bilekahalli",
                        "latitude": 12.9021,
                        "longitude": 77.6012,
                        "coordSource": "flipkart-verified",
                        "mapsUrl": "https://www.google.com/maps?q=12.902100,77.601200",
                    },
                ],
            }
        )
        self.assertEqual(points[0]["name"], "Bilekahalli")
        self.assertEqual(points[0]["coordSource"], "flipkart-verified")
        self.assertTrue(points[0]["mapsUrl"])

    def test_remember_flipkart_verified_hit_writes_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "remembered.json"
            checker.remember_flipkart_verified_hit(
                {
                    "status": "deliverable",
                    "channel": "minutes",
                    "shipment": "minutes",
                    "pincode": "560076",
                    "area": "BTM",
                    "address": "BTM, Bangalore",
                    "latitude": 12.91,
                    "longitude": 77.60,
                    "delivery": "Delivery in 45 mins",
                },
                path,
            )
            data = json.loads(path.read_text(encoding="utf-8"))
        key = checker.verified_coord_key("560076", "BTM")
        self.assertIn(key, data)
        self.assertEqual(data[key]["coordSource"], "flipkart-verified")
        self.assertIn("mapsUrl", data[key])

    def test_summary_includes_maps_url(self):
        report = checker.summary(
            {"pid": "WATF4ZHHZXCSNGP4", "lid": None, "url": None},
            [
                {
                    "status": "deliverable",
                    "pincode": "560076",
                    "place": "Bangalore",
                    "area": "Bilekahalli",
                    "address": "Bilekahalli, Bangalore",
                    "latitude": 12.9021,
                    "longitude": 77.6012,
                    "delivery": "Delivery in 30 mins",
                    "channel": "minutes",
                    "shipment": "minutes",
                    "availability": "AVAILABLE",
                    "seller": "XONIGHT",
                    "price": 1999,
                }
            ],
            channel="minutes",
        )
        hit = report["deliverable"][0]
        self.assertTrue(hit["mapsUrl"])
        self.assertIn("google.com/maps", hit["mapsUrl"])

    def test_jittered_delay_never_shorter_than_base(self):
        self.assertEqual(checker.jittered_delay(5.0, 0.0), 5.0)
        rng = __import__("random").Random(0)
        delayed = checker.jittered_delay(5.0, 2.0, rng)
        self.assertGreaterEqual(delayed, 5.0)
        self.assertLessEqual(delayed, 7.0)

    def test_rate_jitter_max_env(self):
        import os
        prev = os.environ.get("FLIPKART_429_JITTER_MAX")
        try:
            os.environ["FLIPKART_429_JITTER_MAX"] = "0"
            self.assertEqual(checker.rate_jitter_max(), 0.0)
            os.environ["FLIPKART_429_JITTER_MAX"] = "3.5"
            self.assertEqual(checker.rate_jitter_max(), 3.5)
            os.environ["FLIPKART_429_JITTER_MAX"] = "nope"
            self.assertEqual(checker.rate_jitter_max(), 2.0)
        finally:
            if prev is None:
                os.environ.pop("FLIPKART_429_JITTER_MAX", None)
            else:
                os.environ["FLIPKART_429_JITTER_MAX"] = prev

    def test_parse_dc_change_from_response_id(self):
        body = json.dumps({
            "ERROR_CODE": 2000,
            "ERROR_MESSAGE": "DC Change",
            "RESPONSE": {"id": "2"},
        })
        self.assertEqual(checker.parse_dc_change(406, body), "2")

    def test_parse_dc_change_falls_back_to_meta_dc_info(self):
        body = json.dumps({
            "ERROR_CODE": "2000",
            "META_INFO": {"dcInfo": {"id": "5"}},
        })
        self.assertEqual(checker.parse_dc_change(406, body), "5")

    def test_parse_dc_change_ignores_other_status(self):
        body = json.dumps({"ERROR_CODE": 2000, "RESPONSE": {"id": "2"}})
        self.assertIsNone(checker.parse_dc_change(400, body))
        self.assertIsNone(checker.parse_dc_change(406, '{"ERROR_CODE":999}'))

    def test_rome_url_for_dc(self):
        url = "https://www.flipkart.com/api/3/page/dynamic/product-sellers?pid=ABC"
        out = checker.rome_url_for_dc(url, "2")
        self.assertEqual(out, "https://2.rome.api.flipkart.com/api/3/page/dynamic/product-sellers?pid=ABC")

    def test_dc_routable_skips_location_update(self):
        self.assertFalse(checker._dc_routable(checker.LOCATION_UPDATE_URL))
        self.assertTrue(
            checker._dc_routable("https://www.flipkart.com/api/3/page/dynamic/product-sellers")
        )

    def test_pin_hit_stats_decay_and_order(self):
        now = 1_700_000_000.0
        stats: dict = {}
        checker.record_pin_hit(stats, "560001", "PID1", now=now - 86400)
        checker.record_pin_hit(stats, "110001", "PID1", now=now)
        places = [
            {"pincode": "400001", "place": "Mumbai"},
            {"pincode": "560001", "place": "Bengaluru"},
            {"pincode": "110001", "place": "Delhi"},
        ]
        ordered = checker.prioritize_by_pin_stats(places, stats, now=now)
        self.assertEqual([p["pincode"] for p in ordered], ["110001", "560001", "400001"])
        self.assertGreater(
            checker.pin_hit_score(stats, "110001", now=now),
            checker.pin_hit_score(stats, "560001", now=now),
        )

    def test_pin_stats_path_can_disable(self):
        import os
        prev = os.environ.get("FLIPKART_PIN_STATS")
        try:
            os.environ["FLIPKART_PIN_STATS"] = "0"
            self.assertIsNone(checker.pin_stats_path())
            os.environ["FLIPKART_PIN_STATS"] = "off"
            self.assertIsNone(checker.pin_stats_path())
        finally:
            if prev is None:
                os.environ.pop("FLIPKART_PIN_STATS", None)
            else:
                os.environ["FLIPKART_PIN_STATS"] = prev

    def test_save_and_load_pin_stats(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "flipkart-pin-hits.json"
            data = {"110001": {"score": 2.0, "hits": 2, "lastHitTs": 1.0}}
            checker.save_pin_stats(data, path)
            loaded = checker.load_pin_stats(path)
            self.assertEqual(loaded["110001"]["hits"], 2)

    def test_load_pin_stats_bad_json_returns_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "flipkart-pin-hits.json"
            path.write_text("{not-json", encoding="utf-8")
            self.assertEqual(checker.load_pin_stats(path), {})

    def test_append_pin_hit_events_merges_onto_disk(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "flipkart-pin-hits.json"
            checker.save_pin_stats(
                {"110001": {"score": 1.0, "hits": 1, "lastHitTs": 1_700_000_000.0}},
                path,
            )
            checker.append_pin_hit_events([("560001", "PID1"), ("110001", "PID1")], path)
            loaded = checker.load_pin_stats(path)
            self.assertEqual(loaded["560001"]["hits"], 1)
            self.assertEqual(loaded["110001"]["hits"], 2)

    def test_should_record_pin_hit_flipkart_only(self):
        self.assertTrue(
            checker.should_record_pin_hit(
                stats_enabled=True,
                page_seller="HSAtlastradeFashion",
                channel="flipkart",
                status="deliverable",
                pincode="110001",
            )
        )
        self.assertFalse(
            checker.should_record_pin_hit(
                stats_enabled=True,
                page_seller="HSAtlastradeFashion",
                channel="minutes",
                status="deliverable",
                pincode="110001",
            )
        )
        self.assertFalse(
            checker.should_record_pin_hit(
                stats_enabled=True,
                page_seller="HSAtlastradeFashion",
                channel="flipkart",
                status="not_deliverable",
                pincode="110001",
            )
        )

    def test_rate_gate_trip_keeps_exact_delay(self):
        import asyncio

        async def run() -> float:
            gate = checker.RateGate(jitter_max=2.0)
            before = __import__("time").monotonic()
            await gate.trip(1.0, 0)
            return gate._pause_until - before

        delay = asyncio.run(run())
        self.assertGreaterEqual(delay, 0.99)
        self.assertLessEqual(delay, 1.05)

    def test_max_dc_hops_constant(self):
        self.assertGreaterEqual(checker.MAX_DC_HOPS, 2)

    def test_attach_city_centroids_geo_bias_only(self):
        places = checker.attach_city_centroids([
            {"pincode": "110001", "place": "Delhi"},
            {"pincode": "999999", "place": "UnknownNowhereCityXYZ"},
        ])
        delhi = places[0]
        self.assertIsNotNone(delhi.get("latitude"))
        self.assertIsNotNone(delhi.get("longitude"))
        self.assertIsNone(delhi.get("mapsUrl"))
        self.assertEqual(delhi.get("coordSource"), "city-centroid")
        unknown = places[1]
        self.assertIsNone(unknown.get("latitude"))

    def test_enrich_row_from_place_uses_pincode_maps(self):
        place = {"pincode": "202390", "place": "Bulandshahr", "latitude": 28.4, "longitude": 77.8, "coordSource": "city-centroid"}
        row = checker.enrich_row_from_place(
            {"pincode": "202390", "place": "Bulandshahr", "status": "deliverable", "seller": "HS"},
            place,
        )
        self.assertNotIn("latitude", row)
        self.assertNotIn("longitude", row)
        self.assertEqual(row["coordSource"], "pincode")
        self.assertIn("202390", row["mapsUrl"])
        self.assertIn("maps/search", row["mapsUrl"])

    def test_maps_url_for_pincode(self):
        url = checker.maps_url_for_pincode("245208", "Ghaziabad")
        self.assertTrue(url.startswith("https://www.google.com/maps/search/?api=1&query="))
        self.assertIn("245208", url)


if __name__ == "__main__":
    unittest.main()
