#!/usr/bin/env python3
"""Independent multi-store 24K gold search POC powered by Scrapling.

This collector intentionally does not import, modify, or write to the existing
Flipkart SuperCoins scanner/database. It stores a sanitized JSON checkpoint.
Cookies, authorization headers, network bodies, and browser storage are never
written to the output.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import parse_qsl, quote_plus, urlencode, urljoin, urlparse, urlunparse

from dotenv import load_dotenv
from scrapling.fetchers import StealthySession

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")

DEFAULT_QUERY = "24 kt gold"
DEFAULT_BLINKIT_QUERY = "24 kt gold"
DEFAULT_ZEPTO_QUERY = "Gold coin 24k"
DEFAULT_PINCODE = "412207"
DEFAULT_LOCATION_QUERY = "Kharadi, Pune"
DEFAULT_OUTPUT = ROOT / ".dealradar" / "multistore-24k-gold.json"
DEFAULT_PROFILE = ROOT / ".scrapling" / "multistore-24k-gold-profile"
# "Rs" must not match the trailing letters of a word such as "Jewellers 24".
PRICE_PATTERN = re.compile(r"(?<![A-Za-z])(?:₹|Rs\.?)\s*([\d,]+(?:\.\d+)?)", re.I)
MRP_PATTERN = re.compile(r"(?:MRP|M\.R\.P\.?|list price)\s*[:₹ ]+(?:₹|Rs\.?)?\s*([\d,]+(?:\.\d+)?)", re.I)
WEIGHT_PATTERN = re.compile(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(?:g|gm|gram|grams)\b", re.I)
PURITY_PATTERN = re.compile(r"\b(24\s*(?:k|kt|karat)|999(?:\.9)?)\b", re.I)
NEGATIVE_GOLD_PATTERN = re.compile(r"gold[- ]?(?:plated|tone|colour|color|coated|covered)|imitation|artificial|\bmicron\b|\bbrass\b|\bplated\b", re.I)
STOCK_OUT_PATTERN = re.compile(r"out of stock|currently unavailable|not available|sold out", re.I)
NOT_DELIVERABLE_PATTERN = re.compile(r"not deliverable|cannot be delivered|delivery (?:is )?not available|does not deliver", re.I)
DISCOUNT_PATTERN = re.compile(r"(?:upto\s*)?(\d+(?:\.\d+)?)\s*%\s*(?:off|discount)", re.I)
COUPON_PATTERN = re.compile(r"(?i:use|apply|coupon(?:\s+code)?)\s+([A-Z][A-Z0-9_-]{3,20})")
OFFER_PATTERN = re.compile(r"coupon|promo\s*code|use\s+code|cashback|bank offer|payment offers?|card (?:offer|discount)|instant discount|special price|free delivery|exchange offer|supercoins?", re.I)


@dataclass(frozen=True)
class Site:
    key: str
    label: str
    origin: str
    search_template: str
    link_patterns: tuple[str, ...]
    page_parameter: str | None = None
    location_required: bool = False

    def search_url(self, query: str, page: int) -> str:
        encoded = quote_plus(query)
        url = self.search_template.format(query=encoded, page=page)
        if page > 1 and self.page_parameter and "{page}" not in self.search_template:
            parsed = urlparse(url)
            query_values = dict(parse_qsl(parsed.query, keep_blank_values=True))
            query_values[self.page_parameter] = str(page)
            return urlunparse((*parsed[:4], urlencode(query_values), ""))
        return url


SITES: dict[str, Site] = {
    "flipkart": Site("flipkart", "Flipkart", "https://www.flipkart.com", "https://www.flipkart.com/search?q={query}&page={page}", ('a[href*="/p/"]',)),
    "amazon_in": Site("amazon_in", "Amazon", "https://www.amazon.in", "https://www.amazon.in/s?k={query}&page={page}", ('div[data-asin] a[href*="/dp/"]', 'a[href*="/dp/"]')),
    "tatacliq": Site("tatacliq", "Tata CLiQ", "https://www.tatacliq.com", "https://www.tatacliq.com/search/?searchCategory=all&text={query}&page={page}", ('a[href*="/p-"]', 'a[href*="/product/"]')),
    "myntra": Site("myntra", "Myntra", "https://www.myntra.com", "https://www.myntra.com/{query}?rawQuery={query}&p={page}", ('a[href*="/buy"]', 'li.product-base a')),
    "ajio": Site("ajio", "AJIO", "https://www.ajio.com", "https://www.ajio.com/search/?text={query}&page={page}", ('a[href*="/p/"]',)),
    "blinkit": Site("blinkit", "Blinkit", "https://blinkit.com", "https://blinkit.com/s/?q={query}&page={page}", ('a[href*="/prn/"]',), location_required=True),
    "instamart": Site("instamart", "Instamart", "https://www.swiggy.com", "https://www.swiggy.com/instamart/search?query={query}&page={page}", ('a[href*="/instamart/item/"]', 'a[href*="/instamart/city/"]'), location_required=True),
    "zepto": Site("zepto", "Zepto", "https://www.zepto.com", "https://www.zepto.com/search?query={query}&page={page}", ('a[href*="/pn/"]', 'a[href*="/product/"]'), location_required=True),
    "shopsy": Site("shopsy", "Shopsy", "https://www.shopsy.in", "https://www.shopsy.in/search?q={query}&page={page}", ('a[href*="/p/"]',)),
}


def emit(event: str, **details: Any) -> None:
    print(json.dumps({"event": event, **details}, ensure_ascii=False), flush=True)


def compact(value: Any, limit: int = 1500) -> str | None:
    if value is None:
        return None
    text = " ".join(html.unescape(str(value)).split())
    return text[:limit] if text else None


def numeric(value: Any) -> float | None:
    match = re.search(r"\d[\d,]*(?:\.\d+)?", str(value or ""))
    return float(match.group(0).replace(",", "")) if match else None


def strict_24k_physical_gold(value: str) -> bool:
    return bool(re.search(r"\bgold\b", value, re.I) and PURITY_PATTERN.search(value) and not NEGATIVE_GOLD_PATTERN.search(value) and not re.search(r"\bsilver\b", value, re.I))


def is_strict_gold_listing(title: str | None, url: str | None = None) -> bool:
    """The product's own title must be 24K gold. Nearby cards and plated URLs do not qualify."""
    if not title or not strict_24k_physical_gold(title):
        return False
    haystack = f"{title} {(url or '').replace('-', ' ').replace('/', ' ')}"
    return not NEGATIVE_GOLD_PATTERN.search(haystack) and not re.search(r"\bsilver\b", haystack, re.I)


def normalize_stock_status(value: Any, fallback: str = "unknown") -> str:
    text = compact(value, 200) or ""
    token = re.sub(r"[^a-z]", "", text.casefold())
    if "outofstock" in token or token in {"soldout", "unavailable", "false"}:
        return "out_of_stock"
    if token in {"instock", "available", "true"} or token.endswith("instock"):
        return "in_stock"
    if text in {"listed", "unknown", "in_stock", "out_of_stock"}:
        return text
    return fallback


def card_prices(card_text: str) -> list[float]:
    cleaned = re.sub(r"(?<![A-Za-z])(?:₹|Rs\.?)\s*[\d,]+(?:\.\d+)?\s*off\b", " ", card_text, flags=re.I)
    prices = [float(value.replace(",", "")) for value in PRICE_PATTERN.findall(cleaned)]
    return [price for price in prices if price >= 100]


def selling_and_mrp(prices: list[float], mrp_hint: float | None = None) -> tuple[float | None, float | None]:
    values = [price for price in prices if price >= 100]
    if mrp_hint is not None and mrp_hint >= 100:
        values.append(mrp_hint)
    if not values:
        return None, None
    selling = min(values)
    higher = [price for price in values if price > selling]
    return selling, max(higher) if higher else None


# Titles sometimes print milligram coin sizes as grams ("500 g" for 500 mg / 0.5 g).
COMMON_MG_AS_G = {50.0, 100.0, 200.0, 250.0, 500.0, 750.0, 1000.0}
# Retail 24K is far above this; a lower implied ₹/g means the gram parse is wrong.
MIN_PLAUSIBLE_RATE_PER_GRAM = 4_000.0


def gold_weight(title: str, fallback: str) -> float | None:
    # Product model codes commonly end in values such as "021G". When the
    # title also contains a human-readable weight, the final match is the
    # product weight (e.g. "...021G ... 3 g Gold Coin").
    title_matches = WEIGHT_PATTERN.findall(title)
    if title_matches:
        return numeric(title_matches[-1])
    contextual = re.search(r"(\d+(?:\.\d+)?)\s*(?:g|gm|gram|grams)\b(?=\s*(?:gold|coin|bar|sizes?|$|-))", fallback, re.I)
    if contextual:
        return numeric(contextual.group(1))
    milligrams = re.search(r"(?<![\d.])(\d+(?:\.\d+)?)\s*mg\b", f"{title} {fallback}", re.I)
    weight = numeric(milligrams.group(1)) if milligrams else None
    return weight / 1000 if weight else None


def sanitize_gold_weight(weight_g: float | None, price: float | None) -> float | None:
    """Correct milligram coin sizes that were labelled as grams in the title."""
    if weight_g is None or weight_g <= 0:
        return None
    if price is None or price <= 0:
        return weight_g
    rate = price / weight_g
    if rate >= MIN_PLAUSIBLE_RATE_PER_GRAM:
        return weight_g
    if weight_g not in COMMON_MG_AS_G:
        return weight_g
    as_grams = weight_g / 1000.0
    if as_grams > 0 and price / as_grams >= MIN_PLAUSIBLE_RATE_PER_GRAM:
        return as_grams
    return weight_g


def offer_details(value: str, source: str) -> list[dict[str, Any]]:
    offers: list[dict[str, Any]] = []
    seen: set[str] = set()
    chunks = re.split(r"[\n|•]+|(?<=[.!?])\s+", value)
    for chunk in chunks:
        text = compact(chunk, 500)
        if not text or not OFFER_PATTERN.search(text):
            continue
        normalized = text.casefold()
        if normalized in seen:
            continue
        seen.add(normalized)
        coupon = COUPON_PATTERN.search(text)
        amount = PRICE_PATTERN.search(text)
        percentage = DISCOUNT_PATTERN.search(text)
        offer_type = "coupon" if re.search(r"coupon|\buse\b|\bapply\b", text, re.I) else "cashback" if re.search(r"cashback|supercoins?", text, re.I) else "bank" if re.search(r"bank|card", text, re.I) else "other"
        offers.append({
            "type": offer_type,
            "text": text,
            "code": coupon.group(1) if coupon else None,
            "amount": numeric(amount.group(1)) if amount else None,
            "percentage": numeric(percentage.group(1)) if percentage else None,
            "source": source,
        })
    return offers[:30]


def scalar_texts(value: Any) -> list[str]:
    if isinstance(value, dict):
        return [text for child in value.values() for text in scalar_texts(child)]
    if isinstance(value, list):
        return [text for child in value for text in scalar_texts(child)]
    text = compact(value, 500)
    return [text] if text and not text.isdigit() else []


def instamart_structured_offers(variation: dict[str, Any]) -> list[dict[str, Any]]:
    offers: list[dict[str, Any]] = []
    fields = {
        "couponLessOffers": "payment_offer",
        "offerPanels": "payment_offer",
        "offerCallouts": "offer",
        "stealDealInfo": "offer",
    }
    for field, offer_type in fields.items():
        raw = variation.get(field)
        if not raw:
            continue
        entries = raw if isinstance(raw, list) else [raw]
        for entry in entries:
            text = compact(" · ".join(dict.fromkeys(scalar_texts(entry))), 1500)
            if not text:
                continue
            parsed = offer_details(text, f"api_json:{field}")
            offers.extend(parsed or [{"type": offer_type, "text": text, "code": None, "amount": None, "percentage": None, "source": f"api_json:{field}"}])
    return offers[:50]


def parse_instamart_coupon_rules(text: str) -> dict[str, float | None]:
    """Parse Instamart coupon copy like '7.5% off up to ₹1,000 on ₹7,999+'."""
    combined = text or ""
    percentage = numeric(DISCOUNT_PATTERN.search(combined).group(1)) if DISCOUNT_PATTERN.search(combined) else None
    flat_match = re.search(r"\bflat\s*₹\s*([\d,]+)", combined, re.I)
    maximum_match = re.search(r"(?:max(?:imum)?\s+)?(?:up\s*to|upto)\s*₹\s*([\d,]+)", combined, re.I)
    minimum_match = re.search(
        r"(?:on|above|over|(?:orders?|payments?|transactions?)\s+(?:of\s+)?(?:above|over))\s*₹\s*([\d,]+)",
        combined,
        re.I,
    )
    return {
        "amount": numeric(flat_match.group(1)) if flat_match else None,
        "percentage": percentage,
        "maximumDiscount": numeric(maximum_match.group(1)) if maximum_match else None,
        "minimumOrder": numeric(minimum_match.group(1)) if minimum_match else None,
    }


def coupon_saving_for_price(list_price: float, offer: dict[str, Any]) -> float:
    if not isinstance(list_price, (int, float)) or list_price <= 0:
        return 0.0
    minimum = offer.get("minimumOrder")
    if isinstance(minimum, (int, float)) and list_price < minimum:
        return 0.0
    percentage = offer.get("percentage")
    if isinstance(percentage, (int, float)) and percentage > 0:
        raw = list_price * float(percentage) / 100.0
        maximum = offer.get("maximumDiscount")
        if isinstance(maximum, (int, float)) and maximum > 0:
            raw = min(raw, float(maximum))
        return round(raw, 2)
    amount = offer.get("amount")
    if isinstance(amount, (int, float)) and amount > 0:
        maximum = offer.get("maximumDiscount")
        capped = min(float(amount), float(maximum)) if isinstance(maximum, (int, float)) and maximum > 0 else float(amount)
        return round(min(capped, list_price), 2)
    return 0.0


def best_instamart_coupon(offers: list[dict[str, Any]], list_price: float | None) -> dict[str, Any] | None:
    """Pick the highest-net-saving Instamart coupon for this list price."""
    if not isinstance(list_price, (int, float)) or list_price <= 0:
        return None
    best: dict[str, Any] | None = None
    best_net = float("-inf")
    for offer in offers:
        if not isinstance(offer, dict):
            continue
        if offer.get("type") not in {"cart_coupon", "coupon"}:
            continue
        code = compact(offer.get("code"), 80)
        if not code:
            continue
        saving = coupon_saving_for_price(float(list_price), offer)
        if saving <= 0:
            continue
        fee = float(offer.get("fee") or 0)
        if fee < 0:
            fee = 0.0
        net = saving - fee
        payable = round(float(list_price) - saving + fee, 2)
        if best is None or net > best_net or (net == best_net and saving > float(best.get("saving") or 0)):
            best_net = net
            best = {
                "code": code,
                "label": compact(offer.get("text"), 500),
                "saving": saving,
                "fee": fee,
                "price": payable,
                "note": compact(offer.get("note"), 200),
                "kind": "pct" if offer.get("percentage") else "flat" if offer.get("amount") else None,
                "value": offer.get("percentage") if offer.get("percentage") else offer.get("amount"),
                "maxOff": offer.get("maximumDiscount"),
                "minPrice": offer.get("minimumOrder"),
                "source": offer.get("source") or "instamart",
            }
    return best


def instamart_cart_coupons(payload: Any) -> list[dict[str, Any]]:
    """Normalize only coupons that Instamart pre-validates for the live cart."""
    data = payload.get("data") if isinstance(payload, dict) and isinstance(payload.get("data"), dict) else {}
    widgets = data.get("widgets") if isinstance(data.get("widgets"), list) else []
    offers: list[dict[str, Any]] = []
    for widget in widgets:
        if not isinstance(widget, dict) or widget.get("type") != "AVAILABLE_COUPONS":
            continue
        entries = widget.get("data") if isinstance(widget.get("data"), list) else []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            validation = entry.get("couponPreValidationStatus") if isinstance(entry.get("couponPreValidationStatus"), dict) else {}
            if entry.get("isApplicable") is not True or validation.get("status") != "APPLICABLE":
                continue
            title = compact(entry.get("title"), 500) or "Applicable Instamart coupon"
            description = compact(entry.get("description"), 700)
            combined = " · ".join(value for value in (title, description) if value)
            rules = parse_instamart_coupon_rules(combined)
            tnc = entry.get("tnc") if isinstance(entry.get("tnc"), dict) else {}
            terms = [compact(value, 400) for value in tnc.get("bulletTexts", []) if compact(value, 400)][:12] if isinstance(tnc.get("bulletTexts"), list) else []
            note = None
            for term in terms:
                if re.search(r"\b(?:card|bank|rbl|yes|hdfc|sbi|axis|icici)\b", term or "", re.I):
                    note = term
                    break
            offers.append({
                "type": "cart_coupon",
                "text": combined,
                "code": compact(entry.get("couponCode"), 80),
                "amount": rules["amount"],
                "percentage": rules["percentage"],
                "maximumDiscount": rules["maximumDiscount"],
                "minimumOrder": rules["minimumOrder"],
                "offerId": compact(entry.get("offerId"), 100),
                "terms": terms,
                "note": note,
                "source": "instamart_cart_coupon_api",
                "applicability": "APPLICABLE",
            })
    return offers


def page_offer_details(page: Any, body_text: str) -> list[dict[str, Any]]:
    offers: list[dict[str, Any]] = []
    for raw in page.css("body ::text").getall():
        text = compact(raw, 500)
        if text and OFFER_PATTERN.search(text):
            offers.extend(offer_details(text, "rendered_dom"))
    for match in re.finditer(r"₹\s*([\d,]+)\s*off\s*Apply\s*([A-Za-z][A-Za-z0-9 ]{2,50}?(?:Credit|Debit)?\s*Card)", body_text, re.I):
        offers.append({"type": "bank", "text": compact(match.group(0), 500), "code": None, "amount": numeric(match.group(1)), "percentage": None, "source": "rendered_dom"})
    for match in re.finditer(r"Buy at\s*₹\s*([\d,]+)\s*Apply offers", body_text, re.I):
        offers.append({"type": "effective_price", "text": compact(match.group(0), 500), "code": None, "amount": numeric(match.group(1)), "percentage": None, "source": "rendered_dom"})
    return offers


def native_fields(item: dict[str, Any]) -> dict[str, Any]:
    """Retain useful site-specific scalar fields without saving raw payloads."""
    allowed = re.compile(
        r"^(?:brand|category|subCategory|productType|variant|size|weight|grammage|purity|karat|rating|ratingCount|reviewCount|discount|discountPercent|offerPrice|sellingPrice|price|mrp|availability|inStock|stockStatus|seller|merchant|deliveryTime|eta|coupon|offer)$",
        re.I,
    )
    return {
        str(key): value
        for key, value in item.items()
        if allowed.match(str(key)) and isinstance(value, (str, int, float, bool))
    }


def json_ld_product(page: Any) -> dict[str, Any]:
    for raw in page.css('script[type="application/ld+json"]::text').getall():
        try:
            parsed = json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            continue
        for candidate in iter_dicts(parsed):
            if str(candidate.get("@type", "")).lower() == "product":
                return candidate
    return {}


def structured_offer(product: dict[str, Any]) -> dict[str, Any]:
    """Read availability from a single Offer or from the first in-stock Offer in a list."""
    offers = product.get("offers")
    if isinstance(offers, dict):
        return offers
    if isinstance(offers, list):
        records = [offer for offer in offers if isinstance(offer, dict)]
        for offer in records:
            if normalize_stock_status(offer.get("availability"), "") == "in_stock":
                return offer
        return records[0] if records else {}
    return {}


def normalize_image_url(value: Any) -> str | None:
    if isinstance(value, dict):
        value = value.get("url") or value.get("contentUrl") or value.get("src") or value.get("@id")
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text.startswith("//"):
        text = f"https:{text}"
    if text.startswith("http://"):
        text = f"https://{text[len('http://'):]}"
    if not text.startswith("https://"):
        return None
    lowered = text.casefold()
    # Skip tracking pixels, chrome chrome, and Amazon/Flipkart UI sprites.
    banned = (
        "1x1",
        "pixel",
        "spacer",
        "data:image",
        "nav-sprite",
        "/gno/sprites/",
        "sprites/nav",
        "transparent-pixel",
        "grey-pixel",
        "placeholder",
        "loading-icon",
        "favicon",
    )
    if any(token in lowered for token in banned):
        return None
    return compact(text, 2000)


def collect_image_urls(*values: Any) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()

    def add(candidate: Any) -> None:
        url = normalize_image_url(candidate)
        if not url or url in seen:
            return
        seen.add(url)
        found.append(url)

    for value in values:
        if isinstance(value, list):
            for entry in value:
                if isinstance(entry, list):
                    for nested in entry:
                        add(nested)
                else:
                    add(entry)
        else:
            add(value)
    return found


def product_page_images(page: Any, product: dict[str, Any], item: dict[str, Any]) -> list[str]:
    images = collect_image_urls(product.get("image"), product.get("imageUrl"), item.get("imageUrl"), item.get("image"))
    if images:
        return images
    for selector in (
        'meta[property="og:image"]::attr(content)',
        'meta[name="og:image"]::attr(content)',
        'meta[property="og:image:secure_url"]::attr(content)',
        'meta[name="twitter:image"]::attr(content)',
        'link[rel="image_src"]::attr(href)',
    ):
        images = collect_image_urls(*page.css(selector).getall())
        if images:
            return images
    for selector in (
        "#landingImage::attr(src)",
        "#landingImage::attr(data-old-hires)",
        "#imgTagWrapperId img::attr(src)",
        "img[data-a-dynamic-image]::attr(data-old-hires)",
        "img[data-a-dynamic-image]::attr(src)",
        'img[src*="rukminim"]::attr(src)',
        'img[src*="flixcart"]::attr(src)',
        'img[src*="myntraassets"]::attr(src)',
        'img[src*="/images/I/"]::attr(src)',
        'img[data-src*="rukminim"]::attr(data-src)',
        'img[data-src*="/images/I/"]::attr(data-src)',
        "img[itemprop=image]::attr(src)",
        ".image-grid-image::attr(src)",
        ".image-grid-image::attr(style)",
    ):
        raw_values = page.css(selector).getall()
        # Myntra sometimes puts the URL inside background-image:url(...).
        expanded: list[str] = []
        for value in raw_values:
            if not isinstance(value, str):
                continue
            if "url(" in value:
                match = re.search(r"url\((['\"]?)(https?:)?//([^)'\"]+)\1\)", value)
                if match:
                    host_path = match.group(3)
                    expanded.append(f"https://{host_path}")
                    continue
            expanded.append(value)
        images = collect_image_urls(*expanded)
        if images:
            return images
    return []


IN_STOCK_TEXT = re.compile(r"\b(?:in stock|add to bag|add to cart|buy now|ADD)\b", re.I)
OUT_STOCK_TEXT = re.compile(r"\b(?:out of stock|sold out|currently unavailable|notify me)\b", re.I)


def product_text_window(body_text: str, title: str | None, radius: int = 900) -> str:
    if not body_text:
        return ""
    window = body_text
    if title:
        start = body_text.casefold().find(title.casefold())
        if start >= 0:
            window = body_text[start:start + len(title) + radius]
    else:
        window = body_text[:radius]
    cutoff = re.search(r"\b(?:similar products|you may also like|customers who bought|sponsored products)\b", window, re.I)
    if cutoff:
        window = window[:cutoff.start()]
    return window


def rendered_stock_status(body_text: str, title: str | None, availability: Any = None, buy_box: str = "") -> str:
    """Stock follows this product's buy box, not sold-out copy from other cards."""
    window = compact(f"{buy_box} {product_text_window(body_text, title)}", 4000) or ""
    available = IN_STOCK_TEXT.search(window)
    unavailable = OUT_STOCK_TEXT.search(window)
    if available and (not unavailable or available.start() <= unavailable.start()):
        return "in_stock"
    if unavailable:
        return "out_of_stock"
    schema = normalize_stock_status(availability, "")
    if schema in {"in_stock", "out_of_stock"}:
        return schema
    return "listed"


def candidate_matches_product(candidate: dict[str, Any], product_id: str | list[str] | tuple[str, ...] | None, title: str | None) -> bool:
    wanted = [str(value) for value in product_id if value] if isinstance(product_id, (list, tuple, set)) else ([str(product_id)] if product_id else [])
    ids: list[str] = []
    for key in ("id", "productId", "skuId", "product_id"):
        if candidate.get(key) is not None:
            ids.append(str(candidate.get(key)))
    identity = candidate.get("identity") if isinstance(candidate.get("identity"), dict) else {}
    if identity.get("id") is not None:
        ids.append(str(identity.get("id")))
    data = candidate.get("data") if isinstance(candidate.get("data"), dict) else {}
    data_identity = data.get("identity") if isinstance(data.get("identity"), dict) else {}
    for value in (data.get("product_id"), data_identity.get("id")):
        if value is not None:
            ids.append(str(value))
    variant = candidate.get("productVariant") if isinstance(candidate.get("productVariant"), dict) else {}
    if variant.get("id") is not None:
        ids.append(str(variant.get("id")))
    variations = candidate.get("variations") if isinstance(candidate.get("variations"), list) else []
    for variation in variations:
        if isinstance(variation, dict) and variation.get("skuId") is not None:
            ids.append(str(variation.get("skuId")))
    if any(value in ids for value in wanted):
        return True
    names = [
        candidate.get("displayName"),
        candidate.get("name"),
        candidate.get("title"),
        (candidate.get("product") or {}).get("name") if isinstance(candidate.get("product"), dict) else None,
        nested_text(data.get("name") or data.get("display_name")) if data else None,
    ]
    if variations and isinstance(variations[0], dict):
        names.append(variations[0].get("displayName"))
    if title and any(isinstance(name, str) and name.casefold() == title.casefold() for name in names):
        return True
    return False


def network_product_stock(site_key: str, candidate: dict[str, Any], product_id: str | None = None) -> str | None:
    if site_key == "zepto" and "outOfStock" in candidate:
        quantity = numeric(candidate.get("availableQuantity"))
        if candidate.get("outOfStock") is True or quantity == 0:
            return "out_of_stock"
        if candidate.get("outOfStock") is False or (quantity is not None and quantity > 0):
            return "in_stock"
    if site_key == "blinkit":
        data = candidate.get("data") if isinstance(candidate.get("data"), dict) else candidate
        if not any(key in data for key in ("inventory", "is_sold_out", "product_state")):
            return None
        inventory = numeric(data.get("inventory"))
        state = str(data.get("product_state") or "").casefold()
        if data.get("is_sold_out") is True or state in {"unavailable", "sold_out", "out_of_stock"} or inventory == 0:
            return "out_of_stock"
        if (inventory is not None and inventory > 0) or state in {"available", "in_stock"}:
            return "in_stock"
    if site_key == "instamart" and isinstance(candidate.get("variations"), list) and candidate.get("variations"):
        variations = [variation for variation in candidate["variations"] if isinstance(variation, dict)]
        chosen = next((variation for variation in variations if product_id and str(variation.get("skuId") or "") == str(product_id)), None)
        if chosen is None and len(variations) == 1:
            chosen = variations[0]
        inventory = (chosen or {}).get("inventory") if isinstance((chosen or {}).get("inventory"), dict) else {}
        # The selected sku's inventory is the stock signal. A sibling weight
        # on the same parent product must not decide this card.
        if inventory.get("inStock") is True:
            return "in_stock"
        if inventory.get("inStock") is False:
            return "out_of_stock"
        if candidate.get("inStock") is True and candidate.get("isAvail") is not False:
            return "in_stock"
        if candidate.get("inStock") is False or candidate.get("isAvail") is False:
            return "out_of_stock"
    return None


def buy_box_text(page: Any) -> str:
    """Visible buy-box controls. These decide stock ahead of the rest of the page."""
    chunks: list[str] = []
    for selector in (
        "#availability ::text",
        "#desktop_buybox ::text",
        "#add-to-cart-button ::text",
        "#buy-now-button ::text",
        "input[name='submit.add-to-cart']::attr(value)",
        "input[name='submit.buy-now']::attr(value)",
        ".pdp-add-to-bag ::text",
        ".pdp-action ::text",
        "[data-testid*='add-to-bag'] ::text",
        "[data-testid*='addToCart'] ::text",
    ):
        try:
            chunks.extend(value for value in page.css(selector).getall() if isinstance(value, str))
        except Exception:
            continue
    # Button text from the whole page is noisy. Keep the short action labels.
    labels = []
    for value in chunks:
        text = compact(value, 80) or ""
        if IN_STOCK_TEXT.search(text) or OUT_STOCK_TEXT.search(text):
            labels.append(text)
    return compact(" ".join(dict.fromkeys(labels)), 800) or ""


def detail_delivery_status(body_text: str, pincode: str, availability: Any = None) -> str:
    visible = re.split(r"Object\.assign|PRELOADED_STATE|window\.", body_text, maxsplit=1)[0][:4000]
    stock = normalize_stock_status(availability, "")
    if NOT_DELIVERABLE_PATTERN.search(visible):
        return "not_deliverable"
    if stock == "out_of_stock":
        return "out_of_stock"
    if stock == "in_stock":
        return "deliverable" if pincode and pincode in visible else "unknown"
    if pincode in visible and re.search(r"deliver|delivery|shipping", visible, re.I):
        return "deliverable"
    return "unknown"


def instamart_rendered_pricing(body_text: str, title: str | None) -> tuple[float | None, float | None]:
    """Read the selected product's visible price, not stale JSON-LD/search data."""
    if not title:
        return None, None
    start = body_text.casefold().find(title.casefold())
    if start < 0:
        return None, None
    # The rendered product header is: title, quantity, discount, live price,
    # MRP, ADD. Limit the window so similar-product prices cannot leak in.
    header = body_text[start:start + len(title) + 260]
    add_index = re.search(r"\bADD\b", header, re.I)
    if add_index:
        header = header[:add_index.start()]
    # Product titles can contain purity numbers such as 999 and weights/model
    # numbers. Remove repeated title text before identifying monetary values.
    header = re.sub(re.escape(title), " ", header, flags=re.I)
    values = [numeric(value) for value in re.findall(r"(?<![%\d.])(\d[\d,]{2,}(?:\.\d+)?)(?!\s*(?:g|gm|%|k|kt)\b)", header, re.I)]
    prices = [value for value in values if value is not None and value >= 100]
    if not prices:
        return None, None
    selling = prices[-2] if len(prices) >= 2 else prices[-1]
    mrp = prices[-1] if len(prices) >= 2 and prices[-1] >= selling else None
    return selling, mrp


def enrich_product(session: Any, site: Site, item: dict[str, Any], pincode: str, location_query: str, headless: bool) -> dict[str, Any]:
    url = item.get("url")
    if not url:
        return item
    session.network.clear()
    page = session.fetch(url, timeout=60_000, wait=6_000 if site.key == "instamart" else 2_200, page_action=detail_page_action(site, pincode, location_query, headless))
    body_text = compact(" ".join(page.css("body ::text").getall()), 20_000) or ""
    product = json_ld_product(page)
    structured_offers = structured_offer(product)
    aggregate = product.get("aggregateRating") if isinstance(product.get("aggregateRating"), dict) else {}
    image_urls = product_page_images(page, product, item)
    network_offers: list[dict[str, Any]] = []
    endpoints: set[str] = set()
    network_stock: str | None = None
    identity_ids = [str(item.get("id"))] if item.get("id") else []
    parent_match = re.search(r"/instamart/item/([^/?#]+)", str(item.get("url") or ""))
    if parent_match:
        identity_ids.append(parent_match.group(1))
    for response in session.network.search(include_static=False, limit=None):
        response_url = str(response.url)
        is_instamart_data = site.key == "instamart" and ("/api/instamart/" in response_url or "/widgets" in response_url)
        if "json" not in str(response.headers.get("content-type", "")).lower() and not is_instamart_data:
            continue
        try:
            payload = response.json()
        except Exception:
            continue
        endpoint = urlunparse((*urlparse(response.url)[:3], "", "", ""))
        if site.key == "instamart" and "/checkout/v2/im-coupons" in response_url:
            network_offers.extend(instamart_cart_coupons(payload))
            endpoints.add(endpoint)
            continue
        for candidate in iter_dicts(payload):
            searchable = " • ".join(dict.fromkeys(scalar_texts(candidate)))
            if OFFER_PATTERN.search(searchable):
                network_offers.extend(offer_details(searchable, "api_json"))
                endpoints.add(endpoint)
            if network_stock is None and candidate_matches_product(candidate, identity_ids, item.get("title")):
                network_stock = network_product_stock(site.key, candidate, str(item.get("id") or "") or None)
    offers = [
        offer for offer in [*page_offer_details(page, body_text), *network_offers]
        if offer.get("type") != "other" and not re.search(r"free delivery", str(offer.get("text") or ""), re.I)
    ]
    unique_offers: list[dict[str, Any]] = []
    seen_offers: set[tuple[Any, ...]] = set()
    for offer in offers:
        key = (offer.get("type"), offer.get("text"), offer.get("code"), offer.get("amount"), offer.get("percentage"))
        if key not in seen_offers:
            seen_offers.add(key)
            unique_offers.append(offer)
    rendered_price, rendered_mrp = instamart_rendered_pricing(body_text, item.get("title")) if site.key == "instamart" else (None, None)
    structured_price = numeric(structured_offers.get("price") or structured_offers.get("lowPrice"))
    structured_mrp = numeric(structured_offers.get("highPrice") or structured_offers.get("listPrice"))
    if structured_price is not None and structured_price < 100:
        structured_price = None
    if structured_mrp is not None and structured_mrp < 100:
        structured_mrp = None
    price = rendered_price or structured_price or item.get("price")
    mrp = rendered_mrp or structured_mrp or item.get("mrp")
    if price and mrp and mrp < price:
        mrp = item.get("mrp") if item.get("mrp") and item.get("mrp") > price else None
    seller_value = structured_offers.get("seller")
    seller = compact(seller_value.get("name")) if isinstance(seller_value, dict) else compact(seller_value)
    if not seller and (seller_match := re.search(r"Fulfilled by\s+([A-Za-z0-9_.& -]{2,80})", body_text, re.I)):
        seller = compact(seller_match.group(1), 100)
    delivery_status = detail_delivery_status(body_text, pincode, structured_offers.get("availability"))
    discovered = item.get("title")
    structured_name = compact(product.get("name"), 500)
    if discovered and structured_name and structured_name.casefold() in discovered.casefold() and len(discovered) > len(structured_name):
        title = discovered
    else:
        title = structured_name or discovered
    rendered_stock = rendered_stock_status(body_text, title, structured_offers.get("availability"), buy_box_text(page))
    if rendered_stock == "in_stock":
        stock_status = "in_stock"
    elif network_stock:
        stock_status = network_stock
    else:
        stock_status = rendered_stock
    best_coupon = best_instamart_coupon(unique_offers, float(price)) if site.key == "instamart" and isinstance(price, (int, float)) else None
    enriched = {
        **item,
        "title": title,
        "description": compact(product.get("description"), 4000),
        "price": price,
        "mrp": mrp,
        "pricing": {
            "sellingPrice": price,
            "mrp": mrp,
            "discountPercentage": round((mrp - price) / mrp * 100, 2) if price and mrp and mrp > price else item.get("pricing", {}).get("discountPercentage"),
        },
        "imageUrl": image_urls[0] if image_urls else item.get("imageUrl"),
        "imageUrls": image_urls[:10],
        "brand": compact(product.get("brand", {}).get("name")) if isinstance(product.get("brand"), dict) else compact(product.get("brand")),
        "seller": seller,
        "rating": numeric(aggregate.get("ratingValue")),
        "reviewCount": int(numeric(aggregate.get("reviewCount") or aggregate.get("ratingCount")) or 0) or None,
        "stockStatus": stock_status,
        "delivery": {"pincode": pincode, "location": location_query, "status": delivery_status},
        "offers": unique_offers[:100],
        "bestCoupon": best_coupon,
        "payablePrice": best_coupon.get("price") if isinstance(best_coupon, dict) else price,
        "detailCheckedAt": datetime.now(timezone.utc).isoformat(),
        "detailEvidence": {"type": "rendered_product_page" if rendered_price else "product_page", "networkEndpoints": sorted(endpoints), "renderedPrice": rendered_price, "renderedMrp": rendered_mrp},
        "siteData": {**item.get("siteData", {}), "detail": native_fields({**product, **structured_offers}), "detailText": compact(body_text, 5000)},
    }
    return enriched


def canonical_url(site: Site, value: str) -> str | None:
    parsed = urlparse(urljoin(site.origin, value))
    allowed_host = urlparse(site.origin).hostname
    if parsed.scheme not in {"http", "https"} or parsed.hostname != allowed_host:
        return None
    keep = {key: val for key, val in parse_qsl(parsed.query) if key.lower() in {"pid", "asin", "sku", "variant"}}
    return urlunparse(("https", parsed.netloc, parsed.path.rstrip("/"), "", urlencode(keep), ""))


def nearest_product_text(link: Any) -> str:
    node = link
    best = compact(" ".join(link.css("::text").getall())) or ""
    for _ in range(7):
        node = getattr(node, "parent", None)
        if node is None:
            break
        candidate = compact(" ".join(node.css("::text").getall()), 3000) or ""
        # A parent that contains several prices is the results grid, not this card.
        if len(card_prices(candidate)) > 2:
            break
        if len(candidate) >= len(best):
            best = candidate
        if card_prices(candidate) and len(candidate) >= 20:
            break
    return best


def extract_title(link: Any, card_text: str) -> str | None:
    candidates = [
        link.attrib.get("title"),
        link.attrib.get("aria-label"),
        " ".join(link.css("img::attr(alt)").getall()),
        " ".join(link.css("::text").getall()),
    ]
    for candidate in candidates:
        title = compact(candidate, 500)
        if title and len(title) >= 5:
            return title
    if card_text:
        return compact(card_text.split("₹", 1)[0], 500)
    return None


def product_id(site: Site, url: str) -> str:
    parsed = urlparse(url)
    query = dict(parse_qsl(parsed.query))
    for key in ("pid", "asin", "sku", "variant"):
        if query.get(key):
            return query[key]
    if site.key == "amazon_in" and "/dp/" in parsed.path:
        return parsed.path.split("/dp/", 1)[1].split("/", 1)[0]
    if "/pvid/" in parsed.path:
        return parsed.path.split("/pvid/", 1)[1].split("/", 1)[0]
    if "/prid/" in parsed.path:
        return parsed.path.split("/prid/", 1)[1].split("/", 1)[0]
    return hashlib.sha256(f"{site.key}:{url}".encode()).hexdigest()[:24]


def extract_dom_products(page: Any, site: Site, page_number: int, pincode: str) -> list[dict[str, Any]]:
    products: list[dict[str, Any]] = []
    seen: set[str] = set()
    for selector in site.link_patterns:
        for link in page.css(selector):
            url = canonical_url(site, link.attrib.get("href", ""))
            if not url or url in seen:
                continue
            card_text = nearest_product_text(link)
            title = extract_title(link, card_text)
            if not is_strict_gold_listing(title, url):
                continue
            seen.add(url)
            prices = card_prices(card_text)
            mrp_match = MRP_PATTERN.search(card_text)
            selling, mrp = selling_and_mrp(prices, numeric(mrp_match.group(1)) if mrp_match else None)
            searchable = f"{title or ''} {card_text}"
            weight = gold_weight(title or "", searchable)
            purity_match = PURITY_PATTERN.search(title or "")
            likely_physical = True
            discount = round((mrp - selling) / mrp * 100, 2) if selling and mrp and mrp > selling else None
            location_verified = pincode in " ".join(page.css("body ::text").getall())
            products.append({
                "id": product_id(site, url),
                "site": site.key,
                "siteLabel": site.label,
                "title": title or "Gold product",
                "url": url,
                "imageUrl": compact(link.css("img::attr(src)").get() or link.css("img::attr(data-src)").get(), 2000),
                "price": selling,
                "mrp": mrp,
                "pricing": {"sellingPrice": selling, "mrp": mrp, "discountPercentage": discount},
                "currency": "INR",
                "weightGrams": weight,
                "purity": compact(purity_match.group(1).upper().replace(" ", "")) if purity_match else None,
                "likelyPhysicalGold": likely_physical,
                "stockStatus": "out_of_stock" if STOCK_OUT_PATTERN.search(card_text) else "listed",
                "delivery": {"pincode": pincode, "status": "listed_for_pincode" if site.location_required and location_verified else "location_unverified"},
                "offers": offer_details(card_text, "rendered_dom"),
                "searchPage": page_number,
                "source": {"type": "rendered_dom", "selector": selector},
                "siteData": {"displayedText": compact(card_text, 3000), "displayedPrices": prices[:10]},
                "observedAt": datetime.now(timezone.utc).isoformat(),
                "rawSummary": compact(card_text),
            })
    return products


def iter_dicts(value: Any) -> Iterable[dict[str, Any]]:
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from iter_dicts(child)
    elif isinstance(value, list):
        for child in value:
            yield from iter_dicts(child)


def nested_text(value: Any) -> str | None:
    if isinstance(value, dict):
        return compact(value.get("text"))
    return compact(value)


def money_units(value: Any) -> float | None:
    if isinstance(value, dict):
        units = numeric(value.get("units"))
        nanos = numeric(value.get("nanos")) or 0
        return units + nanos / 1_000_000_000 if units is not None else None
    return numeric(value)


def slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.casefold()).strip("-")


def zepto_rupees(value: Any) -> float | None:
    amount = numeric(value)
    # Zepto's federator prices are integer paise.
    return round(amount / 100, 2) if amount is not None else None


def zepto_product(item: dict[str, Any], site: Site, page_number: int, pincode: str, endpoint: str) -> dict[str, Any] | None:
    product = item.get("product") if isinstance(item.get("product"), dict) else None
    variant = item.get("productVariant") if isinstance(item.get("productVariant"), dict) else None
    if not product or not variant or "discountedSellingPrice" not in item:
        return None
    title = compact(product.get("name") or product.get("rawTitle"), 500)
    variant_id = variant.get("id") or item.get("id")
    if not title or not variant_id:
        return None
    slug = slugify(product.get("rawTitle") or title)
    url = f"{site.origin}/pn/{slug}/pvid/{variant_id}"
    if not is_strict_gold_listing(title, url):
        return None
    price = zepto_rupees(item.get("discountedSellingPrice"))
    mrp = zepto_rupees(variant.get("mrp") if variant.get("mrp") is not None else item.get("mrp"))
    if price and mrp and mrp < price:
        mrp = None
    images = variant.get("images") if isinstance(variant.get("images"), list) else []
    image_path = images[0].get("path") if images and isinstance(images[0], dict) else None
    pack = compact(variant.get("formattedPacksize"), 80) or ""
    out_of_stock = item.get("outOfStock") is True or numeric(item.get("availableQuantity")) == 0
    return {
        "id": str(variant_id), "site": site.key, "siteLabel": site.label, "title": title, "url": url,
        "imageUrl": f"https://cdn.zeptonow.com/production/{image_path}" if image_path else None,
        "price": price, "mrp": mrp,
        "pricing": {"sellingPrice": price, "mrp": mrp, "discountPercentage": round((mrp - price) / mrp * 100, 2) if price and mrp and mrp > price else numeric(item.get("discountPercent"))},
        "currency": "INR", "weightGrams": gold_weight(title, pack),
        "purity": compact(PURITY_PATTERN.search(title).group(1).upper().replace(" ", "")) if PURITY_PATTERN.search(title) else None,
        "likelyPhysicalGold": True, "stockStatus": "out_of_stock" if out_of_stock else "in_stock",
        "delivery": {"pincode": pincode, "status": "not_deliverable" if out_of_stock else "listed_for_pincode"},
        "offers": [], "searchPage": page_number, "source": {"type": "api_json", "endpoint": endpoint},
        "siteData": {"brand": product.get("brand"), "availableQuantity": item.get("availableQuantity"), "packsize": pack, "outOfStock": out_of_stock},
        "observedAt": datetime.now(timezone.utc).isoformat(), "rawSummary": compact(f"{title} {pack}"),
    }


def zepto_network_products(payload: Any, site: Site, page_number: int, pincode: str, endpoint: str) -> list[dict[str, Any]]:
    products: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in iter_dicts(payload):
        product = zepto_product(item, site, page_number, pincode, endpoint)
        if not product or product["id"] in seen:
            continue
        seen.add(str(product["id"]))
        products.append(product)
    return products


def site_specific_network_product(item: dict[str, Any], site: Site, page_number: int, pincode: str, endpoint: str) -> dict[str, Any] | None:
    if site.key == "zepto":
        return zepto_product(item, site, page_number, pincode, endpoint)
    if site.key == "blinkit" and str(item.get("widget_type", "")).startswith("product_card"):
        data = item.get("data") if isinstance(item.get("data"), dict) else {}
        title = nested_text(data.get("name") or data.get("display_name"))
        raw_id = data.get("product_id") or (data.get("identity") or {}).get("id")
        if not title or not raw_id or not is_strict_gold_listing(title):
            return None
        price = numeric(nested_text(data.get("normal_price")))
        mrp = numeric(nested_text(data.get("mrp")))
        inventory = numeric(data.get("inventory"))
        image = data.get("image") if isinstance(data.get("image"), dict) else {}
        brand = nested_text(data.get("brand_name"))
        sold_out = data.get("is_sold_out") is True or str(data.get("product_state") or "").casefold() in {"unavailable", "out_of_stock", "sold_out"} or inventory == 0
        url = f"{site.origin}/prn/{slugify(title)}/prid/{raw_id}"
        return {
            "id": str(raw_id), "site": site.key, "siteLabel": site.label, "title": title, "url": url,
            "imageUrl": compact(image.get("url"), 2000), "price": price, "mrp": mrp,
            "pricing": {"sellingPrice": price, "mrp": mrp, "discountPercentage": round((mrp - price) / mrp * 100, 2) if price and mrp and mrp > price else None},
            "currency": "INR", "weightGrams": gold_weight(title, title), "purity": compact(PURITY_PATTERN.search(title).group(1).upper().replace(" ", "")) if PURITY_PATTERN.search(title) else None,
            "likelyPhysicalGold": True, "stockStatus": "out_of_stock" if sold_out else "in_stock",
            "delivery": {"pincode": pincode, "status": "listed_for_pincode"}, "offers": offer_details(json.dumps(data, ensure_ascii=False), "api_json"),
            "searchPage": page_number, "source": {"type": "api_json", "endpoint": endpoint},
            "siteData": {"brand": brand, "inventory": inventory, "merchantId": data.get("merchant_id"), "productState": data.get("product_state")},
            "observedAt": datetime.now(timezone.utc).isoformat(), "rawSummary": compact(title),
        }
    if site.key == "instamart" and item.get("productId") and isinstance(item.get("variations"), list) and item.get("variations"):
        variation = item["variations"][0] if isinstance(item["variations"][0], dict) else {}
        title = compact(item.get("displayName") or variation.get("displayName"), 500)
        raw_id = variation.get("skuId") or item.get("productId")
        if not title or not raw_id or not is_strict_gold_listing(title):
            return None
        price_data = variation.get("price") if isinstance(variation.get("price"), dict) else {}
        price = money_units(price_data.get("offerPrice"))
        mrp = money_units(price_data.get("mrp"))
        images = variation.get("imageIds") if isinstance(variation.get("imageIds"), list) else []
        image_url = f"https://media-assets.swiggy.com/swiggy/image/upload/{images[0]}" if images else None
        in_stock = item.get("inStock") is True and item.get("isAvail") is True and (variation.get("inventory") or {}).get("inStock") is not False
        # Instamart's canonical web detail route uses the parent productId.
        # skuId identifies the selected purchasable variant but is not a valid
        # standalone page route.
        url = f"{site.origin}/instamart/item/{item['productId']}"
        rating = variation.get("rating") if isinstance(variation.get("rating"), dict) else {}
        structured_offers = instamart_structured_offers(variation)
        return {
            "id": str(raw_id), "site": site.key, "siteLabel": site.label, "title": title, "url": url,
            "imageUrl": image_url, "price": price, "mrp": mrp,
            "pricing": {"sellingPrice": price, "mrp": mrp, "discountPercentage": round((mrp - price) / mrp * 100, 2) if price and mrp and mrp > price else None},
            "currency": "INR", "weightGrams": gold_weight(title, compact(variation.get("quantityDescription")) or title),
            "purity": compact(PURITY_PATTERN.search(title).group(1).upper().replace(" ", "")) if PURITY_PATTERN.search(title) else None,
            "likelyPhysicalGold": True, "stockStatus": "in_stock" if in_stock else "out_of_stock",
            "delivery": {"pincode": pincode, "status": "listed_for_pincode" if in_stock else "not_deliverable"},
            "offers": structured_offers, "searchPage": page_number,
            "source": {"type": "api_json", "endpoint": endpoint},
            "siteData": {"brand": item.get("brand") or variation.get("brandName"), "productId": item.get("productId"), "rating": numeric(rating.get("value")), "ratingCount": rating.get("count"), "category": variation.get("category"), "subCategory": variation.get("subCategoryType"), "offerDataChecked": True, "offerContainersWithData": [field for field in ("couponLessOffers", "offerPanels", "offerCallouts", "stealDealInfo") if variation.get(field)]},
            "observedAt": datetime.now(timezone.utc).isoformat(), "rawSummary": compact(title),
        }
    return None


def extract_network_products(session: Any, site: Site, page_number: int, pincode: str) -> list[dict[str, Any]]:
    products: list[dict[str, Any]] = []
    seen: set[str] = set()
    for response in session.network.search(include_static=False, limit=None):
        content_type = str(response.headers.get("content-type", "")).lower()
        if "json" not in content_type:
            continue
        try:
            payload = response.json()
        except Exception:
            continue
        endpoint = urlunparse((*urlparse(response.url)[:3], "", "", ""))
        for item in iter_dicts(payload):
            specialized = site_specific_network_product(item, site, page_number, pincode, endpoint)
            if specialized:
                identity = str(specialized["id"])
                if identity not in seen:
                    seen.add(identity)
                    products.append(specialized)
                continue
            title = compact(item.get("title") or item.get("name") or item.get("productName"), 500)
            if not title:
                continue
            url_value = item.get("url") or item.get("productUrl") or item.get("deeplink") or item.get("link")
            url = canonical_url(site, str(url_value)) if url_value else None
            product_marker = item.get("productId") or item.get("skuId") or item.get("sku") or item.get("price") or item.get("sellingPrice") or item.get("imageUrl") or item.get("image") or url
            if not product_marker:
                continue
            raw_id = item.get("productId") or item.get("skuId") or item.get("sku") or item.get("id")
            identity = str(raw_id or url or "")
            if not identity or identity in seen:
                continue
            seen.add(identity)
            combined = compact(json.dumps(item, ensure_ascii=False), 4000) or title
            if not is_strict_gold_listing(title, url):
                continue
            price = numeric(item.get("price") or item.get("sellingPrice") or item.get("finalPrice") or item.get("offerPrice"))
            mrp = numeric(item.get("mrp") or item.get("listPrice") or item.get("maximumRetailPrice"))
            weight = gold_weight(title, combined)
            purity_match = PURITY_PATTERN.search(combined)
            stock_value = compact(item.get("stockStatus") or item.get("availability") or item.get("inStock"))
            products.append({
                "id": str(raw_id or product_id(site, url or identity)),
                "site": site.key,
                "siteLabel": site.label,
                "title": title,
                "url": url,
                "imageUrl": compact(item.get("imageUrl") or item.get("image") or item.get("thumbnail"), 2000),
                "price": price,
                "mrp": mrp,
                "pricing": {"sellingPrice": price, "mrp": mrp, "discountPercentage": round((mrp - price) / mrp * 100, 2) if price and mrp and mrp > price else numeric(item.get("discountPercent") or item.get("discount"))},
                "currency": "INR",
                "weightGrams": weight,
                "purity": compact(purity_match.group(1).upper().replace(" ", "")) if purity_match else None,
                "likelyPhysicalGold": True,
                "stockStatus": stock_value or "unknown",
                "delivery": {"pincode": pincode, "status": "unknown"},
                "offers": offer_details(combined, "api_json"),
                "searchPage": page_number,
                "source": {"type": "api_json", "endpoint": endpoint},
                "siteData": native_fields(item),
                "observedAt": datetime.now(timezone.utc).isoformat(),
                "rawSummary": compact(combined),
            })
    return products


def location_action(pincode: str, location_query: str):
    def apply(page: Any) -> None:
        page.wait_for_timeout(1000)
        body_text = page.locator("body").inner_text()
        area_name = location_query.split(",", 1)[0].strip()
        header = body_text[:800]
        # Product cards behind the location modal also say "4 MINS". That ETA
        # is not a saved address while Instamart is still asking for one.
        location_prompt = re.search(r"add your location|change your location|search for an area or address|select location", body_text[:5000], re.I)
        saved_store = area_name.casefold() in header.casefold() or (re.search(r"\b\d+\s*mins?\b", header, re.I) and "select location" not in header.casefold())
        if saved_store and not location_prompt:
            return
        trigger_patterns = ["Add your location", "Select delivery location", "Select Location", "Enter location", "Choose location", "Set location", "Delivery location", "Delivery to"]
        for label in trigger_patterns:
            locator = page.get_by_text(label, exact=True)
            if not locator.count():
                locator = page.get_by_text(label, exact=False)
            if locator.count():
                try:
                    locator.first.click(timeout=1500)
                    page.wait_for_timeout(1200)
                    break
                except Exception:
                    pass
        if not any(page.get_by_text(label, exact=False).count() for label in trigger_patterns):
            for selector in ('button[aria-label*="location" i]', '[data-testid*="location" i]', '[class*="location" i]'):
                candidate = page.locator(selector)
                if candidate.count():
                    try:
                        candidate.first.click(timeout=1500)
                        page.wait_for_timeout(700)
                        break
                    except Exception:
                        continue
        scopes = [page, *[frame for frame in page.frames if frame != page.main_frame]]
        inputs = []
        for scope in scopes:
            inputs.extend([
                scope.get_by_placeholder("Search for an area or address", exact=True),
                scope.locator('[role="textbox"][aria-label*="address" i]'),
                scope.locator('input[placeholder*="pincode" i]'),
                scope.locator('input[placeholder*="location" i]'),
                scope.locator('input[aria-label*="pincode" i]'),
                scope.locator('input[placeholder*="address" i]'),
            ])
        for locator in inputs:
            if not locator.count():
                continue
            try:
                locator.first.fill(location_query, timeout=2000)
                page.wait_for_timeout(2200)
                area_name = location_query.split(",", 1)[0].strip()
                for scope in scopes:
                    matching_suggestion = scope.get_by_text(re.compile(re.escape(area_name), re.I), exact=False)
                    if matching_suggestion.count():
                        for index in range(matching_suggestion.count()):
                            candidate = matching_suggestion.nth(index)
                            try:
                                if candidate.is_visible():
                                    candidate.click(timeout=2500)
                                    page.wait_for_timeout(3500)
                                    return
                            except Exception:
                                continue
                    suggestions = scope.locator('[role="option"], [data-testid*="address" i], [class*="suggestion" i]')
                    if suggestions.count():
                        for index in range(suggestions.count()):
                            suggestion = suggestions.nth(index)
                            try:
                                if area_name.casefold() in suggestion.inner_text().casefold():
                                    suggestion.click(timeout=2500)
                                    page.wait_for_timeout(3500)
                                    return
                            except Exception:
                                continue
                for label in ("Apply", "Confirm", "Submit", "Use this location"):
                    button = page.get_by_text(label, exact=False)
                    if button.count():
                        button.first.click(timeout=1500)
                        page.wait_for_timeout(1500)
                        return
                locator.first.press("Enter")
                page.wait_for_timeout(1500)
                return
            except Exception:
                continue
        # Instamart currently paints the location search control without an
        # accessible textbox in some sessions. Anchor the click to the visible
        # "Use current location" button, then still require a Kharadi-labelled
        # suggestion before accepting the location.
        current_location_button = page.get_by_text("Use current location", exact=False)
        if current_location_button.count():
            try:
                box = current_location_button.first.bounding_box()
                if box:
                    page.mouse.click(box["x"] - (box["width"] * 0.8), box["y"] + (box["height"] / 2))
                    page.wait_for_timeout(1400)
                    painted_input = page.locator('input[placeholder*="Search for area" i]')
                    try:
                        painted_input.first.wait_for(state="visible", timeout=5000)
                        painted_input.first.fill(location_query, timeout=3000)
                        emit("multistore_location_query_entered", requestedLocation=location_query, method="textbox")
                    except Exception as error:
                        emit("multistore_location_query_fallback", requestedLocation=location_query, error=str(error))
                        page.keyboard.press("Meta+A")
                        page.keyboard.type(location_query, delay=45)
                    page.wait_for_timeout(2500)
                    area_name = location_query.split(",", 1)[0].strip()
                    matches = page.get_by_text(re.compile(re.escape(area_name), re.I), exact=False)
                    match_texts = []
                    for index in range(min(matches.count(), 12)):
                        try:
                            value = compact(matches.nth(index).inner_text(), 300)
                            if value:
                                match_texts.append(value)
                        except Exception:
                            continue
                    emit("multistore_location_suggestions", requestedLocation=location_query, suggestions=match_texts)
                    try:
                        page.screenshot(path=str(ROOT / ".dealradar" / "instamart-location-suggestions.png"), full_page=False)
                    except Exception:
                        pass
                    ordered_indexes = list(range(matches.count()))
                    for index in ordered_indexes:
                        candidate = matches.nth(index)
                        if candidate.is_visible():
                            candidate_text = compact(candidate.inner_text(), 300) or ""
                            normalized = candidate_text.casefold()
                            if normalized != area_name.casefold() and not normalized.startswith(f"{area_name.casefold()} "):
                                continue
                            result_row = candidate.locator("xpath=../..")
                            if result_row.count():
                                result_row.click(timeout=2500)
                            else:
                                candidate.click(timeout=2500)
                            page.wait_for_timeout(3500)
                            return
            except Exception as error:
                emit("multistore_location_visual_fallback_failed", requestedLocation=location_query, error=str(error))
        if not getattr(page, "_dealradar_location_logged", False):
            try:
                button_texts = [compact(value, 120) for value in page.locator("button").all_inner_texts()]
                placeholders = []
                for scope in scopes:
                    placeholders.extend(scope.locator("input, [role=textbox]").evaluate_all("els => els.map(el => el.getAttribute('placeholder') || el.getAttribute('aria-label') || '')"))
                body_start = compact(page.locator("body").inner_text(), 700)
                emit("multistore_location_state", requestedLocation=location_query, locationVisible=location_query.split(",", 1)[0].casefold() in (body_start or "").casefold(), pincodeVisible=pincode in (body_start or ""), buttons=[value for value in button_texts if value][:15], inputs=[value for value in placeholders if value][:10], frames=len(page.frames), bodyStart=body_start)
                page._dealradar_location_logged = True
            except Exception:
                pass
    return apply


def authenticated_location_action(site: Site, pincode: str, location_query: str, headless: bool):
    set_location = location_action(pincode, location_query)

    def apply(page: Any) -> None:
        if site.key == "instamart":
            login = page.get_by_text("Log in to continue shopping", exact=False)
            if login.count() and login.first.is_visible():
                if headless:
                    raise RuntimeError("Instamart Playwright session is logged out. Run once with --no-headless and complete login/location setup.")
                emit("multistore_login_required", site=site.key, action="Complete login and select the delivery location in the opened browser window")
                deadline = time.time() + 300
                while time.time() < deadline:
                    page.wait_for_timeout(1000)
                    if not login.count() or not login.first.is_visible():
                        break
                else:
                    raise RuntimeError("Timed out waiting for Instamart login.")
        set_location(page)
        if site.key == "instamart":
            page.wait_for_timeout(1200)
            confirm = page.get_by_text("Confirm Location", exact=False)
            if confirm.count():
                try:
                    confirm.first.click(timeout=2500)
                    page.wait_for_timeout(3000)
                except Exception:
                    pass
            if "/instamart" not in page.url:
                page.goto(f"{site.origin}/instamart", wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(2500)
            current_body = page.locator("body").inner_text()
            header_text = current_body[:4000]
            if location_query.split(",", 1)[0].casefold() not in header_text.casefold():
                try:
                    page.screenshot(path=str(ROOT / ".dealradar" / "instamart-location-debug.png"), full_page=False)
                except Exception:
                    pass
                raise RuntimeError(f"Instamart location '{location_query}' was not confirmed; refusing to collect generic prices.")
            page.locator("body").evaluate("(body) => body.dataset.dealradarLocationConfirmed = 'true'")
            emit("multistore_location_confirmed", site=site.key, location=location_query)

    return apply


def detail_page_action(site: Site, pincode: str, location_query: str, headless: bool):
    def apply(page: Any) -> None:
        if site.key != "instamart":
            return
        page.wait_for_timeout(2500)
        # Add the SKU so Instamart can validate cart coupons for this product.
        for label in ("Add to cart", "Add item", "ADD", "Add"):
            locator = page.get_by_role("button", name=re.compile(rf"^{re.escape(label)}$", re.I))
            if not locator.count():
                locator = page.get_by_text(label, exact=True)
            if locator.count():
                try:
                    locator.first.click(timeout=2200)
                    page.wait_for_timeout(2200)
                    break
                except Exception:
                    continue
        # Open coupon / offer sheets so /checkout/v2/im-coupons is requested.
        for label in (
            "Apply Coupon",
            "Apply coupon",
            "View coupons",
            "Coupons",
            "Payment offers",
            "Apply offers",
            "View all offers",
            "Offers",
        ):
            locator = page.get_by_text(label, exact=False)
            if locator.count():
                try:
                    locator.first.click(timeout=1800)
                    page.wait_for_timeout(2800)
                    break
                except Exception:
                    continue

    return apply


def atomic_write(output: Path, payload: dict[str, Any]) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(output)


def site_output_path(output: Path, site: str) -> Path:
    suffix = output.suffix or ".json"
    return output.with_name(f"{output.stem}.{site}{suffix}")


def query_for_site(site: str, default_query: str, blinkit_query: str, zepto_query: str) -> str:
    if site == "blinkit":
        return blinkit_query
    if site == "zepto":
        return zepto_query
    return default_query


def pages_for_site(site: str, flipkart_pages: int, ajio_pages: int, other_pages: int) -> int:
    if site == "flipkart":
        return max(1, flipkart_pages)
    if site == "ajio":
        return max(1, ajio_pages)
    if site in {"blinkit", "zepto"}:
        return 1
    return max(1, other_pages)


def wait_for_site(site: str) -> int:
    # Instamart renders its cards from a delayed search/v2 response. Returning
    # at the generic quick-commerce timeout misses an otherwise valid payload.
    # Zepto's search call is answered by the browser only after the CORS
    # response is fulfilled, and Instamart renders cards from a delayed search.
    return 6_000 if site in {"instamart", "zepto"} else 2_500 if SITES[site].location_required else 1_800


def snapshot(query: str, pincode: str, results: dict[str, Any], status: str) -> dict[str, Any]:
    items = [item for site in results.values() for item in site.get("items", [])]
    return {
        "schemaVersion": 1,
        "status": status,
        "query": query,
        "pincode": pincode,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "summary": {
            "sitesAttempted": len(results),
            "sitesSucceeded": sum(1 for site in results.values() if site.get("status") == "success"),
            "products": len(items),
            "likelyPhysicalGold": sum(1 for item in items if item.get("likelyPhysicalGold")),
        },
        "sites": results,
    }


def merge_products(existing: list[dict[str, Any]], incoming: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    for item in [*existing, *incoming]:
        key = (str(item.get("site")), str(item.get("id") or item.get("url")))
        previous = merged.get(key, {})
        merged[key] = {**previous, **{name: value for name, value in item.items() if value is not None}}
    return list(merged.values())


def read_checkpoint_items(checkpoint: Path) -> list[dict[str, Any]]:
    try:
        payload = json.loads(checkpoint.read_text(encoding="utf-8"))
        items = payload.get("items") if isinstance(payload, dict) else None
        if not isinstance(items, list):
            return []
        # Remove fields produced by the retired local-model verifier when an
        # older checkpoint is retained after a zero-result scan.
        for item in items:
            if isinstance(item, dict):
                item.pop("goldVerification", None)
        return items
    except (OSError, json.JSONDecodeError):
        return []


def zepto_request_setup(payloads: list[Any]):
    """Replay Zepto's search response so the page can read it.

    The federator returns HTTP 200 without an Access-Control-Allow-Origin
    header. The browser then hides the body and the site paints a login error
    even though the JSON is valid. Fulfilling the same response makes it readable.
    """

    def setup(page: Any) -> None:
        def handle(route: Any) -> None:
            if "search-federator-service" not in route.request.url:
                route.continue_()
                return
            try:
                response = route.fetch()
                body = response.text()
                try:
                    payloads.append(json.loads(body))
                except json.JSONDecodeError:
                    pass
                route.fulfill(response=response)
            except Exception as error:
                emit("multistore_zepto_request_failed", error=str(error))
                route.continue_()

        page.route("**/search-federator-service/**", handle)

    return setup


def scan_site(site: Site, query: str, pincode: str, location_query: str, pages: int, headless: bool, delay: float, profile: Path, enrich_details: bool, max_details: int, checkpoint: Path) -> dict[str, Any]:
    result: dict[str, Any] = {"label": site.label, "status": "running", "pagesRequested": pages, "pagesScanned": 0, "detailsChecked": 0, "items": [], "errors": []}
    zepto_payloads: list[Any] = []
    # The first Instamart profile was polluted by an invalid generated detail
    # route during the POC. Start a clean persistent profile without deleting
    # any user/browser data.
    site_profile = profile / ("instamart-v2" if site.key == "instamart" else site.key)
    site_profile.mkdir(parents=True, exist_ok=True)
    try:
        with StealthySession(
            headless=headless,
            real_chrome=True,
            user_data_dir=str(site_profile),
            record_requests=True,
            max_recorded_requests=500,
            max_pages=1,
            google_search=False,
            locale="en-IN",
            timezone_id="Asia/Kolkata",
        ) as session:
            # Blinkit and Zepto already persist a delivery store in the browser
            # profile. Re-running the area picker selects a different dark store
            # and the prices change underneath the same query.
            if site.key == "instamart":
                session.fetch(
                    f"{site.origin}/instamart",
                    timeout=60_000,
                    wait=4_000,
                    page_action=authenticated_location_action(site, pincode, location_query, headless),
                )
                emit("multistore_location_confirmed", site=site.key, location=location_query)
            for page_number in range(1, pages + 1):
                session.network.clear()
                url = site.search_url(query, page_number)
                page = session.fetch(
                    url,
                    timeout=60_000,
                    wait=wait_for_site(site.key),
                    page_setup=zepto_request_setup(zepto_payloads) if site.key == "zepto" else None,
                    page_action=None,
                )
                dom_items = extract_dom_products(page, site, page_number, pincode)
                api_items = extract_network_products(session, site, page_number, pincode)
                zepto_items = [
                    product
                    for payload in zepto_payloads
                    for product in zepto_network_products(payload, site, page_number, pincode, "https://bff-gateway.zepto.com/search-federator-service/api/v1/search")
                ] if site.key == "zepto" else []
                before = len(result["items"])
                result["items"] = [item for item in merge_products(result["items"], [*dom_items, *api_items, *zepto_items]) if is_strict_gold_listing(item.get("title"), item.get("url"))]
                result["pagesScanned"] += 1
                emit("multistore_page_checked", site=site.key, page=page_number, found=len(result["items"]) - before, total=len(result["items"]), url=url)
                atomic_write(checkpoint, {"schemaVersion": 1, "site": site.key, "query": query, "pincode": pincode, "checkedAt": datetime.now(timezone.utc).isoformat(), **result})
                time.sleep(delay)
            if enrich_details and result["items"]:
                detail_total = len(result["items"]) if max_details == 0 else min(len(result["items"]), max_details)
                for index in range(detail_total):
                    try:
                        enriched = enrich_product(session, site, result["items"][index], pincode, location_query, headless)
                        if is_strict_gold_listing(enriched.get("title"), enriched.get("url")):
                            result["items"][index] = enriched
                        else:
                            result["items"][index] = None
                        result["detailsChecked"] += 1
                        current = result["items"][index] or enriched
                        emit(
                            "multistore_product_enriched",
                            site=site.key,
                            current=index + 1,
                            total=detail_total,
                            offers=len(current.get("offers", [])),
                            delivery=current.get("delivery", {}).get("status"),
                            kept=result["items"][index] is not None,
                        )
                    except Exception as error:
                        result["errors"].append({"stage": "detail", "productId": result["items"][index].get("id"), "error": compact(error, 500)})
                        emit("multistore_product_enrichment_failed", site=site.key, productId=result["items"][index].get("id"), error=str(error))
                    atomic_write(checkpoint, {"schemaVersion": 1, "site": site.key, "query": query, "pincode": pincode, "checkedAt": datetime.now(timezone.utc).isoformat(), **{**result, "items": [item for item in result["items"] if item]}})
                    time.sleep(delay)
        if result["status"] == "running":
            result["items"] = [item for item in result["items"] if item and is_strict_gold_listing(item.get("title"), item.get("url"))]
            result["status"] = "success"
    except Exception as error:
        result["status"] = "failed"
        result["errors"].append(compact(error, 1000))
        emit("multistore_site_failed", site=site.key, error=str(error))
    return result


def setup_instamart_session(profile: Path, query: str) -> None:
    """Keep a headed persistent browser open until the operator confirms setup."""
    site = SITES["instamart"]
    site_profile = profile / "instamart-v2"
    site_profile.mkdir(parents=True, exist_ok=True)
    with StealthySession(
        headless=False,
        real_chrome=True,
        user_data_dir=str(site_profile),
        record_requests=False,
        max_pages=1,
        google_search=False,
        locale="en-IN",
        timezone_id="Asia/Kolkata",
    ) as session:
        session.fetch(site.search_url(query, 1), timeout=60_000, wait=3_000)
        emit("multistore_session_setup_waiting", site="instamart", action="Log in, select the exact delivery address, then confirm in the terminal")
        input("Press Enter only after Instamart login and delivery location are set: ")
        page = session.fetch(site.search_url(query, 1), timeout=60_000, wait=6_000)
        body_text = compact(" ".join(page.css("body ::text").getall()), 3000) or ""
        if "Log in to continue shopping" in body_text:
            raise RuntimeError("Instamart session is still logged out; setup was not saved.")
        emit("multistore_session_setup_complete", site="instamart")


def import_instamart_coupon_response(response_path: Path, checkpoint: Path, product_id: str) -> None:
    payload = json.loads(response_path.read_text(encoding="utf-8"))
    coupons = instamart_cart_coupons(payload)
    snapshot_payload = json.loads(checkpoint.read_text(encoding="utf-8"))
    items = snapshot_payload.get("items") if isinstance(snapshot_payload, dict) else None
    if not isinstance(items, list):
        raise RuntimeError("Instamart checkpoint does not contain products.")
    matched = 0
    checked_at = datetime.now(timezone.utc).isoformat()
    for item in items:
        if not isinstance(item, dict) or str((item.get("siteData") or {}).get("productId")) != product_id:
            continue
        item["offers"] = coupons
        item["siteData"] = {**(item.get("siteData") or {}), "offerDataChecked": True, "cartCouponCheckedAt": checked_at}
        matched += 1
    if not matched:
        raise RuntimeError(f"Product {product_id} was not found in the Instamart checkpoint.")
    atomic_write(checkpoint, snapshot_payload)
    emit("multistore_cart_coupons_imported", productId=product_id, applicableCoupons=len(coupons), checkpoint=str(checkpoint))


def main() -> int:
    parser = argparse.ArgumentParser(description="Scrape public 24 kt gold search results from multiple Indian marketplaces.")
    parser.add_argument("--query", default=os.getenv("MULTISTORE_GOLD_QUERY", DEFAULT_QUERY))
    parser.add_argument("--pincode", default=os.getenv("MULTISTORE_GOLD_PINCODE", DEFAULT_PINCODE))
    parser.add_argument("--location", default=os.getenv("MULTISTORE_GOLD_LOCATION", DEFAULT_LOCATION_QUERY))
    parser.add_argument("--sites", default=os.getenv("MULTISTORE_GOLD_SITES", ",".join(SITES)))
    parser.add_argument("--flipkart-pages", type=int, default=int(os.getenv("MULTISTORE_GOLD_FLIPKART_PAGES", "5")))
    parser.add_argument("--ajio-pages", type=int, default=int(os.getenv("MULTISTORE_GOLD_AJIO_PAGES", "8")))
    parser.add_argument("--other-pages", type=int, default=int(os.getenv("MULTISTORE_GOLD_OTHER_PAGES", "3")))
    parser.add_argument("--blinkit-query", default=os.getenv("MULTISTORE_GOLD_BLINKIT_QUERY", DEFAULT_BLINKIT_QUERY))
    parser.add_argument("--zepto-query", default=os.getenv("MULTISTORE_GOLD_ZEPTO_QUERY", DEFAULT_ZEPTO_QUERY))
    parser.add_argument("--delay", type=float, default=float(os.getenv("MULTISTORE_GOLD_DELAY_SECONDS", "1.2")))
    parser.add_argument("--headless", action=argparse.BooleanOptionalAction, default=os.getenv("MULTISTORE_GOLD_HEADLESS", "true").lower() == "true")
    parser.add_argument("--enrich-details", action=argparse.BooleanOptionalAction, default=os.getenv("MULTISTORE_GOLD_ENRICH_DETAILS", "true").lower() == "true")
    parser.add_argument("--max-detail-products", type=int, default=int(os.getenv("MULTISTORE_GOLD_MAX_DETAIL_PRODUCTS", "0")), help="0 enriches every discovered strict-24K product")
    parser.add_argument("--setup-instamart-session", action="store_true", help="Open the persistent browser and wait for manual login/location setup")
    parser.add_argument("--import-instamart-coupons", type=Path, help="Import a captured Instamart im-coupons JSON response into the sanitized checkpoint")
    parser.add_argument("--coupon-product-id", help="Instamart parent productId associated with the captured cart coupon response")
    parser.add_argument("--output", type=Path, default=Path(os.getenv("MULTISTORE_GOLD_OUTPUT", str(DEFAULT_OUTPUT))))
    parser.add_argument("--checkpoints-only", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()

    requested = [value.strip() for value in args.sites.split(",") if value.strip()]
    unknown = [value for value in requested if value not in SITES]
    if unknown:
        parser.error(f"Unknown sites: {', '.join(unknown)}. Available: {', '.join(SITES)}")
    if not re.fullmatch(r"\d{6}", args.pincode):
        parser.error("--pincode must contain exactly six digits")

    profile = Path(os.getenv("MULTISTORE_GOLD_PROFILE_DIR", str(DEFAULT_PROFILE))).resolve()
    if args.setup_instamart_session:
        setup_instamart_session(profile, args.query)
        return 0
    if args.import_instamart_coupons:
        if not args.coupon_product_id:
            parser.error("--coupon-product-id is required with --import-instamart-coupons")
        import_instamart_coupon_response(args.import_instamart_coupons.resolve(), site_output_path(args.output.resolve(), "instamart"), args.coupon_product_id)
        return 0
    results: dict[str, Any] = {}
    emit("multistore_scan_started", query=args.query, pincode=args.pincode, sites=requested)
    for key in requested:
        site = SITES[key]
        site_query = query_for_site(key, args.query, args.blinkit_query, args.zepto_query)
        pages = pages_for_site(key, args.flipkart_pages, args.ajio_pages, args.other_pages)
        site_checkpoint = site_output_path(args.output.resolve(), key)
        results[key] = scan_site(site, site_query, args.pincode, args.location, pages, args.headless, max(0.5, args.delay), profile, args.enrich_details, max(0, args.max_detail_products), site_checkpoint)
        atomic_write(site_checkpoint, {
            "schemaVersion": 1,
            "site": key,
            "query": site_query,
            "pincode": args.pincode,
            "checkedAt": datetime.now(timezone.utc).isoformat(),
            **results[key],
        })
        if not args.checkpoints_only:
            atomic_write(args.output.resolve(), snapshot(args.query, args.pincode, results, "running"))
    failed = [key for key, value in results.items() if value.get("status") != "success"]
    payload = snapshot(args.query, args.pincode, results, "complete" if not failed else "partial")
    if not args.checkpoints_only:
        atomic_write(args.output.resolve(), payload)
    emit("multistore_scan_complete", output=str(args.output.resolve()), failedSites=failed, **payload["summary"])
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
