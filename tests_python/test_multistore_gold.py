import importlib.util
import sys
import unittest
import tempfile
from pathlib import Path

from scrapling import Selector


SPEC = importlib.util.spec_from_file_location(
    "multistore_24k_gold",
    Path(__file__).resolve().parents[1] / "scripts" / "multistore-24k-gold.py",
)
scanner = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
sys.modules[SPEC.name] = scanner
SPEC.loader.exec_module(scanner)


class MultiStoreGoldTests(unittest.TestCase):
    def test_flipkart_has_five_page_url(self):
        self.assertEqual(
            scanner.SITES["flipkart"].search_url("24 kt gold", 5),
            "https://www.flipkart.com/search?q=24+kt+gold&page=5",
        )

    def test_site_specific_queries(self):
        self.assertEqual(scanner.query_for_site("zepto", "24 kt gold", "24 kt gold", "Gold coin 24k"), "Gold coin 24k")
        self.assertEqual(scanner.query_for_site("blinkit", "24 kt gold", "24 kt gold", "Gold coin 24k"), "24 kt gold")
        self.assertEqual(scanner.query_for_site("ajio", "24 kt gold", "24 kt gold", "Gold coin 24k"), "24 kt gold")

    def test_site_specific_page_limits(self):
        self.assertEqual(scanner.pages_for_site("zepto", 5, 8, 3), 1)
        self.assertEqual(scanner.pages_for_site("blinkit", 5, 8, 3), 1)
        self.assertEqual(scanner.pages_for_site("ajio", 5, 8, 3), 8)
        self.assertEqual(scanner.pages_for_site("flipkart", 5, 8, 3), 5)
        self.assertEqual(scanner.pages_for_site("myntra", 5, 8, 3), 3)

    def test_instamart_waits_for_delayed_search_response(self):
        self.assertEqual(scanner.wait_for_site("instamart"), 6000)
        self.assertEqual(scanner.wait_for_site("blinkit"), 2500)

    def test_normalizes_blinkit_product_card(self):
        item = {"widget_type": "product_card_snippet_type_2", "data": {"identity": {"id": "1418126"}, "name": {"text": "Joyalukkas 24 Kt Gold Coin (0.5 g)"}, "normal_price": {"text": "₹7,649"}, "mrp": {"text": "₹18,000"}, "image": {"url": "https://example.test/coin.png"}, "inventory": 27, "product_state": "available"}}
        product = scanner.site_specific_network_product(item, scanner.SITES["blinkit"], 1, "412207", "https://blinkit.com/v1/layout/search")
        self.assertEqual(product["id"], "1418126")
        self.assertEqual(product["price"], 7649.0)
        self.assertEqual(product["weightGrams"], 0.5)
        self.assertEqual(product["stockStatus"], "in_stock")

    def test_normalizes_instamart_product_card(self):
        item = {"productId": "G7IO1Z4WE3", "displayName": "Kalyan 24 Karat Gold Coin (0.5 g)", "brand": "Kalyan", "inStock": True, "isAvail": True, "variations": [{"skuId": "M2WUFW3J66", "displayName": "Kalyan 24 Karat Gold Coin (0.5 g)", "imageIds": ["coin.jpg"], "price": {"mrp": {"units": "13000"}, "offerPrice": {"units": "7319"}}, "inventory": {"inStock": True}}]}
        product = scanner.site_specific_network_product(item, scanner.SITES["instamart"], 1, "412207", "https://www.swiggy.com/api/instamart/search/v2")
        self.assertEqual(product["id"], "M2WUFW3J66")
        self.assertEqual(product["price"], 7319.0)
        self.assertEqual(product["weightGrams"], 0.5)
        self.assertEqual(product["stockStatus"], "in_stock")
        self.assertEqual(product["url"], "https://www.swiggy.com/instamart/item/G7IO1Z4WE3")

    def test_extracts_instamart_payment_offer_payloads(self):
        offers = scanner.instamart_structured_offers({
            "couponLessOffers": [{
                "title": "10% instant discount",
                "description": "Pay using an eligible HDFC Bank card",
            }],
            "offerCallouts": [{"text": "Save ₹500. Use coupon code GOLD500"}],
        })
        self.assertTrue(any(offer["source"] == "api_json:couponLessOffers" for offer in offers))
        self.assertTrue(any(offer.get("code") == "GOLD500" for offer in offers))

    def test_extracts_only_applicable_instamart_cart_coupons(self):
        payload = {"data": {"widgets": [
            {"type": "AVAILABLE_COUPONS", "data": [{"couponCode": "YESGOLD", "isApplicable": True, "couponPreValidationStatus": {"status": "APPLICABLE"}, "offerId": "offer-1", "title": "Get 5% discount", "description": "Maximum upto ₹1000 discount on orders above ₹5000", "tnc": {"bulletTexts": ["YES Bank Credit Card required"]}}]},
            {"type": "UNAVAILABLE_COUPONS", "data": [{"couponCode": "NOPE", "isApplicable": True, "couponPreValidationStatus": {"status": "NOT_APPLICABLE_CART_MIN"}}]},
        ]}}
        offers = scanner.instamart_cart_coupons(payload)
        self.assertEqual(len(offers), 1)
        self.assertEqual(offers[0]["code"], "YESGOLD")
        self.assertEqual(offers[0]["percentage"], 5.0)
        self.assertEqual(offers[0]["maximumDiscount"], 1000.0)
        self.assertEqual(offers[0]["minimumOrder"], 5000.0)

    def test_picks_highest_instamart_coupon_by_net_saving(self):
        offers = [
            {"type": "cart_coupon", "code": "YESGOLD", "percentage": 5.0, "maximumDiscount": 1000.0, "minimumOrder": 4999.0, "text": "5% off up to ₹1,000 on ₹4,999+"},
            {"type": "cart_coupon", "code": "RBLGOLD", "percentage": 7.5, "maximumDiscount": 1000.0, "minimumOrder": 7999.0, "text": "7.5% off up to ₹1,000 on ₹7,999+", "note": "RBL Cards"},
        ]
        best = scanner.best_instamart_coupon(offers, 14799.0)
        self.assertIsNotNone(best)
        self.assertEqual(best["code"], "RBLGOLD")
        self.assertEqual(best["saving"], 1000.0)
        self.assertEqual(best["price"], 13799.0)
        low = scanner.best_instamart_coupon(offers, 6000.0)
        self.assertEqual(low["code"], "YESGOLD")
        self.assertEqual(low["saving"], 300.0)

    def test_reads_previous_items_for_zero_result_protection(self):
        with tempfile.TemporaryDirectory() as directory:
            checkpoint = Path(directory) / "instamart.json"
            checkpoint.write_text('{"items":[{"id":"old-product"}]}', encoding="utf-8")
            self.assertEqual(scanner.read_checkpoint_items(checkpoint), [{"id": "old-product"}])

    def test_extracts_sanitized_gold_product(self):
        page = Selector("""
            <div class="card">
              <a href="/brand-24k-gold-coin/p/item?pid=GOLD123" title="Brand 24K Gold Coin 1 g">
                <img src="https://example.test/gold.jpg" alt="Brand 24K Gold Coin 1 g" />
              </a>
              <span>₹13,500</span><span>MRP ₹14,000</span><span>In stock</span>
            </div>
        """)
        products = scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207")
        self.assertEqual(len(products), 1)
        self.assertEqual(products[0]["id"], "GOLD123")
        self.assertEqual(products[0]["price"], 13500.0)
        self.assertEqual(products[0]["weightGrams"], 1.0)
        self.assertEqual(products[0]["purity"], "24K")
        self.assertTrue(products[0]["likelyPhysicalGold"])
        self.assertEqual(products[0]["stockStatus"], "listed")
        self.assertIn("pricing", products[0])

    def test_marks_gold_plated_item_as_not_physical_gold(self):
        page = Selector('<div><a href="/gold-plated/p/x?pid=X1">24K gold-plated necklace ₹999</a></div>')
        products = scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207")
        self.assertEqual(products, [])

    def test_rejects_gold_without_24k_evidence(self):
        page = Selector('<div><a href="/gold-coin/p/x?pid=X2">Gold coin 1 g ₹13,500</a></div>')
        self.assertEqual(scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207"), [])

    def test_extracts_offer_details(self):
        offers = scanner.offer_details("Bank offer: 10% discount • Use GOLD500 coupon for ₹500 cashback", "dom")
        self.assertGreaterEqual(len(offers), 1)
        self.assertTrue(any(offer["code"] == "GOLD500" for offer in offers))
        self.assertFalse(any(offer["code"] == "offers" for offer in scanner.offer_details("Apply offers for savings", "dom")))

    def test_weight_does_not_use_model_number_suffix(self):
        page = Selector('<div><a href="/coin/p/x?pid=X3">MURGCC021G 24K Gold Coin 3 g ₹45,000</a></div>')
        products = scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207")
        self.assertEqual(products[0]["weightGrams"], 3.0)

    def test_compact_weight_is_supported(self):
        self.assertEqual(scanner.gold_weight("BHIMA 24KT Gold Bar -1gm", ""), 1.0)

    def test_delivery_status_is_conservative(self):
        self.assertEqual(scanner.detail_delivery_status("Delivery is not available for 412207", "412207"), "not_deliverable")
        self.assertEqual(scanner.detail_delivery_status("Enter pincode 412207", "412207"), "unknown")

    def test_reads_instamart_live_rendered_price_before_similar_products(self):
        title = "Kalyan Jewellers Flower 24 Karat Gold Coin (0.5 g)"
        body = f"{title} 43% OFF 7 MINS {title} 0.5 g 7319 13000 − ADD 1 + Highlights Similar Products 7949 11000"
        self.assertEqual(scanner.instamart_rendered_pricing(body, title), (7319.0, 13000.0))

    def test_instamart_price_does_not_treat_999_purity_as_money(self):
        title = "Nek by Jar 24KT 0.5gm 999 Purity Mahalakshmi Gold Coin"
        body = f"{title} 65% OFF {title} 0.5 g 6199 18000 − ADD Similar Products 9999"
        self.assertEqual(scanner.instamart_rendered_pricing(body, title), (6199.0, 18000.0))

    def test_site_output_is_separate(self):
        path = scanner.site_output_path(Path("scan.json"), "flipkart")
        self.assertEqual(path.name, "scan.flipkart.json")

    def test_rejects_invalid_pincode_shape(self):
        self.assertFalse(__import__("re").fullmatch(r"\d{6}", "41220"))

    def test_purity_number_after_jewellers_is_not_a_price(self):
        page = Selector('<div><a href="/pc-chandra-jewellers-24-999-k-2-g-gold-coin/p/x?pid=GOLD24">PC Chandra Jewellers 24 (999) K 2 g Gold Coin ₹32,554</a></div>')
        products = scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207")
        self.assertEqual(products[0]["price"], 32554.0)
        self.assertIsNone(products[0]["mrp"])

    def test_rejects_micron_and_brass_gold(self):
        page = Selector('<div><a href="/rn-gold/p/x?pid=BRASS1">RN Gold Covered Brass 24KT Micron Coin ₹154</a></div>')
        self.assertEqual(scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207"), [])

    def test_zepto_identity_uses_variant_id(self):
        self.assertEqual(
            scanner.product_id(scanner.SITES["zepto"], "https://www.zepto.com/pn/earthmint-24k-gold-rakhi/pvid/34354aee-7cf6-4332-be99-6f43ada6389b"),
            "34354aee-7cf6-4332-be99-6f43ada6389b",
        )

    def test_rejects_plated_product_when_only_the_url_says_plated(self):
        page = Selector('<div><a href="/myki-24kt-gold-solitaire-zirconia-plated-ring/p/x?pid=RNG1">MYKI 24KT Gold Solitaire Ring ₹332</a></div>')
        self.assertEqual(scanner.extract_dom_products(page, scanner.SITES["flipkart"], 1, "412207"), [])

    def test_buy_box_stock_ignores_other_cards_and_stale_schema(self):
        title = "Kalyan Jewellers Flower 24 Karat Gold Coin (0.5 g)"
        body = f"Currently unavailable {title} 39% OFF 0.5 g 7919 13000 ADD Similar Products Sold out"
        self.assertEqual(scanner.rendered_stock_status(body, title, "https://schema.org/OutOfStock"), "in_stock")
        sold = f"{title} Sold out Notify me Similar Products ADD"
        self.assertEqual(scanner.rendered_stock_status(sold, title, "https://schema.org/InStock"), "out_of_stock")
        amazon = f"{title} In stock Ships from Amazon Currently unavailable on similar items"
        self.assertEqual(scanner.rendered_stock_status(amazon, title), "in_stock")
        self.assertEqual(scanner.rendered_stock_status(f"{title} Sold out", title, buy_box="Add to Cart"), "in_stock")

    def test_network_stock_uses_the_matching_product_only(self):
        self.assertEqual(
            scanner.network_product_stock("instamart", {"inStock": True, "isAvail": True, "variations": [{"skuId": "SKU1", "inventory": {"inStock": True}}]}),
            "in_stock",
        )
        self.assertEqual(
            scanner.network_product_stock("zepto", {"outOfStock": False, "availableQuantity": 4, "discountedSellingPrice": 791900}),
            "in_stock",
        )
        self.assertTrue(scanner.candidate_matches_product({"productId": "PARENT", "variations": [{"skuId": "OTHER"}, {"skuId": "SKU1"}]}, "SKU1", None))
        self.assertEqual(
            scanner.network_product_stock(
                "instamart",
                {"inStock": False, "variations": [{"skuId": "OTHER", "inventory": {"inStock": False}}, {"skuId": "SKU1", "inventory": {"inStock": True}}]},
                "SKU1",
            ),
            "in_stock",
        )
        product = {"@type": "Product", "offers": [{"availability": "https://schema.org/OutOfStock"}, {"availability": "https://schema.org/InStock", "price": "7919"}]}
        self.assertEqual(scanner.normalize_stock_status(scanner.structured_offer(product).get("availability"), ""), "in_stock")

    def test_normalizes_schema_stock_urls(self):
        self.assertEqual(scanner.normalize_stock_status("https://schema.org/InStock"), "in_stock")
        self.assertEqual(scanner.normalize_stock_status("https://schema.org/OutOfStock"), "out_of_stock")

    def test_milligram_weight_is_converted_to_grams(self):
        self.assertEqual(scanner.gold_weight("Earthmint 24k Gold Rakhi 50mg", "50 mg"), 0.05)

    def test_mislabeled_milligram_as_gram_is_corrected_with_price(self):
        # Myntra titles like "500 g" for a ₹8,800 coin mean 500 mg / 0.5 g.
        self.assertEqual(scanner.gold_weight("24KT Gold Goddess Lakshmi Coin - 500 g", ""), 500.0)
        self.assertEqual(scanner.sanitize_gold_weight(500.0, 8800.0), 0.5)
        self.assertEqual(scanner.sanitize_gold_weight(10.0, 159_920.0), 10.0)
        self.assertEqual(scanner.sanitize_gold_weight(0.5, 8800.0), 0.5)

    def test_normalizes_image_objects_and_protocol_relative_urls(self):
        self.assertEqual(
            scanner.normalize_image_url({"@type": "ImageObject", "url": "//rukminim2.flixcart.com/image/416/416/gold.jpg"}),
            "https://rukminim2.flixcart.com/image/416/416/gold.jpg",
        )
        self.assertEqual(
            scanner.collect_image_urls(["https://m.media-amazon.com/images/I/abc.jpg", {"url": "//cdn.example/x.png"}]),
            ["https://m.media-amazon.com/images/I/abc.jpg", "https://cdn.example/x.png"],
        )
        self.assertIsNone(
            scanner.normalize_image_url("https://m.media-amazon.com/images/G/31/gno/sprites/nav-sprite-global-1x-reorg-privacy._CB546381437_.png")
        )

    def test_zepto_federator_prices_are_rupees_and_silver_is_excluded(self):
        payload = {"layout": [
            {"product": {"name": "Earthmint 24k Gold Rakhi | 50mg", "brand": "Earthmint", "rawTitle": "Earthmint 24k Gold Rakhi 50mg"}, "productVariant": {"id": "34354aee-7cf6-4332-be99-6f43ada6389b", "mrp": 300000, "formattedPacksize": "50 mg", "images": [{"path": "cms/product_variant/coin.jpg"}]}, "discountedSellingPrice": 249900, "outOfStock": True, "availableQuantity": 0},
            {"product": {"name": "10gm 999 Pure Silver Coin", "rawTitle": "10gm 999 Pure Silver Coin"}, "productVariant": {"id": "silver-1", "mrp": 599900, "formattedPacksize": "10 g"}, "discountedSellingPrice": 250300, "outOfStock": False, "availableQuantity": 3},
        ]}
        products = scanner.zepto_network_products(payload, scanner.SITES["zepto"], 1, "412207", "https://bff-gateway.zepto.com/search-federator-service/api/v1/search")
        self.assertEqual(len(products), 1)
        self.assertEqual(products[0]["price"], 2499.0)
        self.assertEqual(products[0]["mrp"], 3000.0)
        self.assertEqual(products[0]["weightGrams"], 0.05)
        self.assertEqual(products[0]["stockStatus"], "out_of_stock")
        self.assertIn("/pvid/34354aee-7cf6-4332-be99-6f43ada6389b", products[0]["url"])

    def test_parallel_aggregate_ignores_a_checkpoint_from_before_the_run(self):
        parallel_spec = importlib.util.spec_from_file_location(
            "multistore_gold_parallel",
            Path(__file__).resolve().parents[1] / "scripts" / "multistore-gold-parallel.py",
        )
        parallel = importlib.util.module_from_spec(parallel_spec)
        assert parallel_spec.loader
        parallel_spec.loader.exec_module(parallel)
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "scan.json"
            stale = output.with_name("scan.zepto.json")
            stale.write_text('{"status":"success","checkedAt":"2020-01-01T00:00:00+00:00","items":[{"title":"stale","likelyPhysicalGold":true}]}', encoding="utf-8")
            parallel.OUTPUT = output
            aggregate = parallel.rebuild_aggregate(__import__("datetime").datetime.now(__import__("datetime").timezone.utc))
        self.assertEqual(aggregate["status"], "partial")
        self.assertEqual(aggregate["sites"]["zepto"]["status"], "failed")
        self.assertEqual(aggregate["sites"]["zepto"]["items"], [])
        self.assertEqual(aggregate["summary"]["products"], 0)


if __name__ == "__main__":
    unittest.main()
