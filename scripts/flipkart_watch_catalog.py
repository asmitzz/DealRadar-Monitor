#!/usr/bin/env python3
"""Collect Flipkart watch pids without a logged-in session.

Search pages expose Flipkart Assured, brand and selling price. Rating is read
from the public product page. A pid is kept when it is Assured, priced over
₹2000, and rated 3.5 or higher, or has no rating at all.

Cookies, request headers and raw upstream bodies are never written to disk.
"""

from __future__ import annotations

import argparse
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / "data" / "flipkart-watch-targets.json"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
PAGE_SIZE = 40
PAGE_CAP = 25
MIN_PRICE = 2000
MIN_RATING = 3.5
PRICE_BANDS = (("2000", "5000"), ("5000", "10000"), ("10000", "20000"), ("20000", "Max"))
AUDIENCES = ("Men", "Women", "Boys", "Girls", "Couple", "Boys & Girls", "Men & Women")

# Flipkart facet title, and the query used when that brand has no facet.
BRANDS: tuple[tuple[str, str], ...] = (
    ("TIMEX", "watch"),
    ("Titan", "watch"),
    ("Unltd.", "watch"),
    ("Fastrack", "watch"),
    ("TOMMY HILFIGER", "watch"),
    ("CASIO", "watch"),
    ("SONATA", "watch"),
    ("EXTRI", "watch"),
    ("GUESS", "watch"),
    ("INVICTA", "watch"),
    ("Chhota Bheem", "chhota bheem watch"),
    ("COACH", "watch"),
    ("FOSSIL", "watch"),
    ("French Connection", "watch"),
    ("MICHAEL KORS", "watch"),
    ("MVMT", "watch"),
    ("NAUTICA", "watch"),
    ("PETER ENGLAND", "watch"),
    ("Skechers", "watch"),
    ("WROGN", "watch"),
    ("Calvin Klein", "watch"),
    ("CARLTON LONDON", "watch"),
    ("D1 MILANO", "watch"),
    ("DIESEL", "watch"),
    ("EMPORIO ARMANI", "watch"),
    ("Epic", "epic watch"),
    ("Ingersoll", "watch"),
    ("Kenneth Cole", "watch"),
    ("LEE COOPER", "watch"),
    ("MAXIMA", "watch"),
    ("PROVOGUE", "watch"),
    ("SLAZENGER", "watch"),
    ("Zoop From Titan", "watch"),
)


def brand_matches(super_title: str | None, brand: str) -> bool:
    if not super_title:
        return False
    left = super_title.casefold().strip()
    right = brand.casefold().strip()
    return left == right or left.startswith(right + " ")


def keep_rating(rating: float | None) -> bool:
    return rating is None or rating >= MIN_RATING


def parse_result_total(html: str) -> int | None:
    match = re.search(r"of\s+([\d,]+)\s+results", html)
    if not match:
        return None
    return int(match.group(1).replace(",", ""))


def parse_product_cards(html: str) -> list[dict[str, Any]]:
    cards: list[dict[str, Any]] = []
    start = 0
    while True:
        marker = html.find('"productInfo":', start)
        if marker < 0:
            break
        value_at = html.find('"value":', marker)
        if value_at < 0 or value_at - marker > 15_000:
            start = marker + 12
            continue
        cursor = value_at + len('"value":')
        while cursor < len(html) and html[cursor].isspace():
            cursor += 1
        if cursor >= len(html) or html[cursor] != "{":
            start = marker + 12
            continue
        depth = 0
        end = None
        for index in range(cursor, min(len(html), cursor + 250_000)):
            char = html[index]
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
                if depth == 0:
                    end = index + 1
                    break
        if end is None:
            break
        try:
            value = json.loads(html[cursor:end])
        except json.JSONDecodeError:
            start = end
            continue
        if isinstance(value, dict):
            cards.append(value)
        start = end
    return cards


def live_price(card: dict[str, Any]) -> int | None:
    prices = (card.get("pricing") or {}).get("prices") if isinstance(card.get("pricing"), dict) else None
    if not isinstance(prices, list):
        return None
    for price in prices:
        if isinstance(price, dict) and price.get("strikeOff") is False and isinstance(price.get("value"), (int, float)):
            return int(price["value"])
    return None


def card_record(card: dict[str, Any], requested_brand: str) -> dict[str, Any] | None:
    titles = card.get("titles") if isinstance(card.get("titles"), dict) else {}
    brand = titles.get("superTitle") if isinstance(titles.get("superTitle"), str) else None
    product_id = card.get("id") if isinstance(card.get("id"), str) else None
    if not product_id or not re.fullmatch(r"[A-Z0-9]{16}", product_id):
        return None
    if not brand_matches(brand, requested_brand):
        return None
    flags = card.get("flags") if isinstance(card.get("flags"), dict) else {}
    if flags.get("enableFlipkartAdvantage") is not True:
        return None
    price = live_price(card)
    if price is None or price <= MIN_PRICE:
        return None
    base_url = card.get("baseUrl") if isinstance(card.get("baseUrl"), str) else ""
    path = base_url.split("?", 1)[0] if base_url.startswith("/") else f"/watch/p/itm{product_id.lower()}"
    title = titles.get("title") if isinstance(titles.get("title"), str) else requested_brand
    listing_id = card.get("listingId") if isinstance(card.get("listingId"), str) else None
    return {
        "pid": product_id,
        "listingId": listing_id,
        "title": " ".join(title.split())[:300],
        "brand": brand,
        "price": price,
        "assured": True,
        "url": f"https://www.flipkart.com{path}?pid={product_id}",
    }


def parse_rating(html: str) -> tuple[float | None, int | None]:
    product_rating = re.search(
        r'"individualRatingsCount"\s*:\s*\[[^\]]*\],\s*"rating"\s*:\s*([0-9]+(?:\.[0-9]+)?),\s*"ratingsCount"\s*:\s*([0-9]+)',
        html,
    )
    if product_rating:
        rating = float(product_rating.group(1))
        count = int(product_rating.group(2))
        if count <= 0:
            return None, None
        return rating, count
    block = re.search(r'"aggregateRating"\s*:\s*\{(.{0,400}?)\}', html)
    if not block:
        return None, None
    rating_match = re.search(r'"ratingValue"\s*:\s*([0-9]+(?:\.[0-9]+)?)', block.group(1))
    count_match = re.search(r'"ratingCount"\s*:\s*([0-9]+)', block.group(1))
    if not count_match:
        count_match = re.search(r'"reviewCount"\s*:\s*([0-9]+)', block.group(1))
    count = int(count_match.group(1)) if count_match else 0
    if not rating_match or count <= 0:
        return None, None
    return float(rating_match.group(1)), count


def search_url(query: str, page: int, filters: list[str]) -> str:
    encoded = "&".join(
        "p%5B%5D=" + urllib.parse.quote(urllib.parse.quote(item, safe=""), safe="")
        for item in filters
    )
    return (
        "https://www.flipkart.com/search?q="
        + urllib.parse.quote(query)
        + f"&sid=r18%2Cf13&marketplace=FLIPKART&as=off&as-show=off&page={page}&{encoded}"
    )


def fetch_text(url: str, timeout: float = 30, attempts: int = 3) -> str:
    request = urllib.request.Request(url, headers={"Accept": "text/html", "User-Agent": USER_AGENT})
    last_error = "request failed"
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError) as error:
            last_error = str(error)
            if attempt + 1 < attempts:
                time.sleep(0.6 * (attempt + 1))
    raise RuntimeError(last_error)


def filters_for(brand: str, price_from: str, price_to: str, audience: str | None, use_brand_facet: bool) -> list[str]:
    selected = ["facets.fulfilled_by[]=F-Assured", f"facets.price_range.from={price_from}", f"facets.price_range.to={price_to}"]
    if use_brand_facet:
        selected.insert(0, f"facets.brand[]={brand}")
    if audience:
        selected.append(f"facets.ideal_for[]={audience}")
    return selected


def collect_slice(brand: str, query: str, price_from: str, price_to: str, audience: str | None, use_brand_facet: bool) -> tuple[list[dict[str, Any]], int | None, bool]:
    filters = filters_for(brand, price_from, price_to, audience, use_brand_facet)
    first = fetch_text(search_url(query, 1, filters))
    total = parse_result_total(first)
    pages = PAGE_CAP if total is None else min(PAGE_CAP, max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE))
    found: dict[str, dict[str, Any]] = {}
    truncated = bool(total and total > PAGE_CAP * PAGE_SIZE)
    for page in range(1, pages + 1):
        html = first if page == 1 else fetch_text(search_url(query, page, filters))
        page_cards = parse_product_cards(html)
        if not page_cards:
            break
        for card in page_cards:
            record = card_record(card, brand)
            if record:
                found[record["pid"]] = record
        if len(page_cards) < PAGE_SIZE:
            break
    return list(found.values()), total, truncated


def collect_brand(brand: str, query: str, use_brand_facet: bool) -> dict[str, Any]:
    products: dict[str, dict[str, Any]] = {}
    slices: list[dict[str, Any]] = []
    for price_from, price_to in PRICE_BANDS:
        rows, total, truncated = collect_slice(brand, query, price_from, price_to, None, use_brand_facet)
        if truncated:
            rows = []
            for audience in AUDIENCES:
                audience_rows, audience_total, audience_truncated = collect_slice(brand, query, price_from, price_to, audience, use_brand_facet)
                slices.append({"priceFrom": price_from, "priceTo": price_to, "audience": audience, "reported": audience_total, "kept": len(audience_rows), "truncated": audience_truncated})
                for row in audience_rows:
                    products[row["pid"]] = row
        else:
            slices.append({"priceFrom": price_from, "priceTo": price_to, "audience": None, "reported": total, "kept": len(rows), "truncated": False})
            for row in rows:
                products[row["pid"]] = row
    return {"brand": brand, "products": list(products.values()), "slices": slices}


def attach_rating(product: dict[str, Any]) -> dict[str, Any]:
    html = fetch_text(product["url"])
    rating, count = parse_rating(html)
    product = dict(product)
    product["rating"] = rating
    product["ratingCount"] = count
    product["keep"] = keep_rating(rating)
    return product


def write_output(path: Path, brands: list[dict[str, Any]], products: list[dict[str, Any]]) -> None:
    kept = [product for product in products if product.get("keep", True)]
    payload = {
        "collectedAt": datetime.now(timezone.utc).isoformat(),
        "filters": {
            "assured": "F-Assured",
            "minPriceExclusive": MIN_PRICE,
            "minRating": MIN_RATING,
            "unratedKept": True,
            "brands": [brand for brand, _query in BRANDS],
        },
        "brandRuns": brands,
        "count": len(kept),
        "products": [{key: product.get(key) for key in ("pid", "listingId", "title", "brand", "price", "rating", "ratingCount", "assured", "url")} for product in kept],
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Collect Assured watch pids over ₹2000")
    parser.add_argument("--brand", action="append", default=[], help="Limit to one Flipkart brand facet. Repeatable.")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--skip-ratings", action="store_true")
    args = parser.parse_args()
    selected = BRANDS
    if args.brand:
        wanted = {item.casefold() for item in args.brand}
        selected = tuple(item for item in BRANDS if item[0].casefold() in wanted or item[1].casefold() in wanted)
        if not selected:
            raise SystemExit("No matching brand. Use the facet name, for example Titan or WROGN.")
    workers = max(1, args.workers)
    brand_runs: list[dict[str, Any]] = []
    products: list[dict[str, Any]] = []
    for brand, query in selected:
        use_brand_facet = query == "watch"
        print(json.dumps({"event": "brand_started", "brand": brand}), flush=True)
        result = collect_brand(brand, query, use_brand_facet)
        rows = result["products"]
        if not args.skip_ratings and rows:
            rated: list[dict[str, Any]] = []
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [pool.submit(attach_rating, row) for row in rows]
                for future in as_completed(futures):
                    try:
                        rated.append(future.result())
                    except Exception as error:
                        print(json.dumps({"event": "rating_failed", "brand": brand, "error": str(error)[:180]}), flush=True)
            rows = [row for row in rated if row.get("keep")]
        products.extend(rows)
        summary = {"brand": brand, "kept": len(rows), "slices": result["slices"]}
        brand_runs.append(summary)
        write_output(args.output, brand_runs, products)
        print(json.dumps({"event": "brand_complete", **summary}), flush=True)
    print(json.dumps({"event": "catalog_complete", "products": len(products), "output": str(args.output)}), flush=True)


if __name__ == "__main__":
    main()
