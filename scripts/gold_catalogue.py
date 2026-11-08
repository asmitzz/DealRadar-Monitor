#!/usr/bin/env python3
"""Collect a 24K gold catalogue for the brands we track.

Flipkart, Amazon and Myntra come from public search pages. Blinkit, Zepto and
Instamart are the store that delivers to Kharadi, Pune. Cookies, request
headers and raw page bodies are not written to disk.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / "data" / "gold-catalogue.json"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
PINCODE = "412207"
LOCATION = "Kharadi, Pune"
FLIPKART_SID = "mcr,73x"
PAGE_CAP = 25
PRICE_BANDS = (("0", "15000"), ("15000", "40000"), ("40000", "100000"), ("100000", "Max"))

# Canonical name, search query, and title aliases.
BRANDS: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("Aspect Bullion & Refinery", "Aspect Bullion 24k", ("aspect bullion",)),
    ("Muthoot Pappachan", "Muthoot Pappachan 24k", ("muthoot",)),
    ("Malabar Gold & Diamonds", "Malabar 24k gold", ("malabar",)),
    ("Kalyan Jewellers", "Kalyan Jewellers 24k", ("kalyan",)),
    ("C. Krishniah Chetty Jewellers", "Krishniah Chetty 24k", ("krishniah chetty", "krishnaiah chetty")),
    ("Bangalore Refinery", "Bangalore Refinery 24k", ("bangalore refinery",)),
    ("Joyalukkas", "Joyalukkas 24k", ("joyalukkas",)),
    ("BHIMA", "BHIMA 24k gold", ("bhima",)),
    ("MMTC-PAMP", "MMTC PAMP 24k", ("mmtc", "mmtc-pamp", "mmtc pamp")),
    ("P.C. Chandra Jewellers", "PC Chandra 24k gold", ("p.c. chandra", "p.c chandra", "pc chandra", "chandra jeweller")),
    ("P. N. Gadgil Jewellers", "Gadgil 24k gold", ("gadgil",)),
    ("PNG Jewellers", "PNG Jewellers 24k", ("png jeweller",)),
    ("Kalamandir", "Kalamandir 24k", ("kalamandir",)),
    ("Jar Gold", "Jar Gold 24k", ("jar gold", "nek by jar")),
    ("PMJ Jewels", "PMJ Jewels 24k", ("pmj",)),
    ("Augmont", "Augmont 24k gold", ("augmont",)),
    ("GRT Jewellers", "GRT Jewellers 24k", ("grt jeweller",)),
    ("Indriya", "Indriya 24k gold", ("indriya",)),
    ("Mia by Tanishq", "Mia by Tanishq 24k", ("mia by tanishq",)),
    ("Reliance Jewels", "Reliance Jewels 24k", ("reliance jewels",)),
    ("WHP Jewellers", "WHP Jewellers 24k", ("whp jeweller",)),
    ("Kundan", "Kundan 24k gold", ("kundan",)),
    ("Parshwa Padmavati Gold", "Parshwa Padmavati 24k", ("parshwa", "padmavati gold")),
    ("CGR", "CGR 24k gold", ("cgr",)),
    ("Euphoria Jewellery", "Euphoria Jewellery 24k", ("euphoria jewellery",)),
    ("KISNA", "KISNA 24k gold", ("kisna",)),
    ("Angara", "Angara 24k gold", ("angara",)),
    ("CASAJOYA", "CASAJOYA 24k", ("casajoya",)),
)
EXCLUDED = (
    "ferron",
    "nipura",
    "ratnalaya",
    "earth mint",
    "earthmint",
    "ghare",
    "jagdamba",
    "touch925",
    "zen diamond",
)
PURE = re.compile(r"\b(?:24\s*(?:k|kt|karat)|9999|995|999)\b", re.I)
REJECT = re.compile(
    r"plated|micron|brass|imitation|artificial|gold[- ]covered|\bsilver\b|22\s*(?:k|kt|karat)|\b916\b",
    re.I,
)


def emit(event: str, **details: Any) -> None:
    print(json.dumps({"event": event, **details}, ensure_ascii=False), flush=True)


def fetch_text(url: str, timeout: float = 30, attempts: int = 3) -> str:
    request = urllib.request.Request(url, headers={"Accept": "text/html,application/json", "User-Agent": USER_AGENT, "Accept-Language": "en-IN,en;q=0.9"})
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


def _alias_hit(text: str, alias: str) -> bool:
    return re.search(rf"(?<![a-z0-9]){re.escape(alias)}(?![a-z0-9])", text) is not None


def match_brand(title: str, brand_field: str | None = None) -> str | None:
    text = f"{brand_field or ''} {title}".casefold()
    if any(_alias_hit(text, name) for name in EXCLUDED):
        return None
    found: list[str] = []
    for canonical, _query, aliases in BRANDS:
        if any(_alias_hit(text, alias) for alias in aliases):
            found.append(canonical)
    unique = list(dict.fromkeys(found))
    if len(unique) == 1:
        return unique[0]
    return None


def is_tracked_gold(title: str, brand_field: str | None = None) -> str | None:
    if not title or not PURE.search(title) or REJECT.search(title):
        return None
    return match_brand(title, brand_field)


def watch_catalog():
    spec = importlib.util.spec_from_file_location("flipkart_watch_catalog", ROOT / "scripts" / "flipkart_watch_catalog.py")
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


def flipkart_url(query: str, page: int, price_from: str | None = None, price_to: str | None = None) -> str:
    filters = []
    if price_from and price_to:
        filters = [f"facets.price_range.from={price_from}", f"facets.price_range.to={price_to}"]
    encoded = "&".join("p%5B%5D=" + urllib.parse.quote(urllib.parse.quote(item, safe=""), safe="") for item in filters)
    url = (
        "https://www.flipkart.com/search?q="
        + urllib.parse.quote(query)
        + "&sid="
        + urllib.parse.quote(FLIPKART_SID, safe="")
        + f"&page={page}"
    )
    return f"{url}&{encoded}" if encoded else url


def result_total(html: str) -> int | None:
    match = re.search(r"of\s+([\d,]+)\s+results", html)
    return int(match.group(1).replace(",", "")) if match else None


def flipkart_records(html: str) -> list[dict[str, Any]]:
    catalog = watch_catalog()
    records: list[dict[str, Any]] = []
    for card in catalog.parse_product_cards(html):
        titles = card.get("titles") if isinstance(card.get("titles"), dict) else {}
        title = " ".join(str(titles.get("title") or "").split())
        brand_field = titles.get("superTitle") if isinstance(titles.get("superTitle"), str) else None
        brand = is_tracked_gold(title, brand_field)
        product_id = card.get("id") if isinstance(card.get("id"), str) else None
        if not brand or not product_id or not re.fullmatch(r"[A-Z0-9]{16}", product_id):
            continue
        price = catalog.live_price(card)
        base_url = card.get("baseUrl") if isinstance(card.get("baseUrl"), str) else ""
        path = base_url.split("?", 1)[0] if base_url.startswith("/") else f"/gold/p/itm{product_id.lower()}"
        records.append({
            "site": "flipkart",
            "id": product_id,
            "title": title[:300],
            "brand": brand,
            "price": price,
            "url": f"https://www.flipkart.com{path}?pid={product_id}",
            "purity": "24K",
        })
    return records


def collect_flipkart_query(query: str, price_from: str | None = None, price_to: str | None = None) -> tuple[list[dict[str, Any]], int | None]:
    first = fetch_text(flipkart_url(query, 1, price_from, price_to))
    total = result_total(first)
    pages = PAGE_CAP if total is None else min(PAGE_CAP, max(1, (total + 39) // 40))
    found: dict[str, dict[str, Any]] = {}
    for page in range(1, pages + 1):
        html = first if page == 1 else fetch_text(flipkart_url(query, page, price_from, price_to))
        rows = flipkart_records(html)
        if not rows and page > 1:
            break
        for row in rows:
            found[row["id"]] = row
        if html.count('"productInfo":') < 40:
            break
        time.sleep(0.25)
    return list(found.values()), total


def collect_flipkart(query: str) -> list[dict[str, Any]]:
    rows, total = collect_flipkart_query(query)
    if total is not None and total > PAGE_CAP * 40:
        found: dict[str, dict[str, Any]] = {}
        for price_from, price_to in PRICE_BANDS:
            band_rows, _band_total = collect_flipkart_query(query, price_from, price_to)
            for row in band_rows:
                found[row["id"]] = row
        return list(found.values())
    return rows


def amazon_records(html: str) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    seen: set[str] = set()
    patterns = (
        r'<img[^>]*alt="([^"]{8,240})"',
        r'<h2[^>]*aria-label="([^"]{8,240})"',
    )
    for pattern in patterns:
        for match in re.finditer(pattern, html):
            title = " ".join(match.group(1).replace("&amp;", "&").split())
            title = re.sub(r"^Sponsored Ad\s*-\s*", "", title)
            forward = html[match.end():match.end() + 8000]
            forward_asin = re.search(r"/dp/([A-Z0-9]{10})", forward)
            if forward_asin:
                asin = forward_asin.group(1)
            else:
                window = html[max(0, match.start() - 8000):match.start()]
                asins = re.findall(r'data-asin="([A-Z0-9]{10})"', window)
                if not asins:
                    continue
                asin = asins[-1]
            brand = is_tracked_gold(title)
            if not brand or asin in seen:
                continue
            seen.add(asin)
            price_match = re.search(r'a-price-whole">([0-9,]+)', forward)
            price = int(price_match.group(1).replace(",", "")) if price_match else None
            records.append({
                "site": "amazon",
                "id": asin,
                "title": title[:300],
                "brand": brand,
                "price": price,
                "url": f"https://www.amazon.in/dp/{asin}",
                "purity": "24K",
            })
    return records


def collect_amazon(query: str) -> list[dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for page in range(1, 4):
        html = fetch_text("https://www.amazon.in/s?k=" + urllib.parse.quote(query) + f"&page={page}")
        rows = amazon_records(html)
        if not rows:
            break
        before = len(found)
        for row in rows:
            found[row["id"]] = row
        if len(found) == before:
            break
        time.sleep(0.3)
    return list(found.values())


def myntra_records(html: str) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    seen: set[str] = set()
    for match in re.finditer(r'"productId"\s*:\s*(\d+)', html):
        product_id = match.group(1)
        if product_id in seen:
            continue
        window = html[max(0, match.start() - 900):match.start() + 2800]
        name_match = re.search(r'"productName"\s*:\s*"((?:\\.|[^"\\]){8,220})"', window)
        if not name_match:
            continue
        title = bytes(name_match.group(1), "utf-8").decode("unicode_escape", "replace")
        title = " ".join(title.split())
        brand_match = re.search(r'"brand"\s*:\s*"((?:\\.|[^"\\]){2,80})"', window)
        brand_field = bytes(brand_match.group(1), "utf-8").decode("unicode_escape", "replace") if brand_match else None
        brand = is_tracked_gold(title, brand_field)
        if not brand:
            continue
        price_match = re.search(r'"price"\s*:\s*(\d+)', window)
        href = re.search(r'"landingPageUrl"\s*:\s*"([^"]+)"', window) or re.search(rf'href="([^"]*{product_id}/buy)"', html)
        url = href.group(1).encode("utf-8").decode("unicode_escape") if href else None
        if url and url.startswith("/"):
            url = "https://www.myntra.com" + url
        elif url and not url.startswith("http"):
            url = "https://www.myntra.com/" + url
        seen.add(product_id)
        records.append({
            "site": "myntra",
            "id": product_id,
            "title": title[:300],
            "brand": brand,
            "price": int(price_match.group(1)) if price_match else None,
            "url": url,
            "purity": "24K",
        })
    return records


def collect_myntra(query: str) -> list[dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for page in range(1, 4):
        html = fetch_text("https://www.myntra.com/gold-coin?rawQuery=" + urllib.parse.quote(query) + f"&p={page}")
        rows = myntra_records(html)
        if not rows:
            break
        before = len(found)
        for row in rows:
            found[row["id"]] = row
        if len(found) == before:
            break
        time.sleep(0.3)
    return list(found.values())


def collect_http() -> list[dict[str, Any]]:
    products: dict[tuple[str, str], dict[str, Any]] = {}
    for brand, query, _aliases in BRANDS:
        for site, collector in (("flipkart", collect_flipkart), ("amazon", collect_amazon), ("myntra", collect_myntra)):
            try:
                rows = collector(query)
            except Exception as error:
                emit("gold_catalogue_search_failed", site=site, brand=brand, error=str(error))
                continue
            kept = [row for row in rows if row["brand"] == brand]
            for row in kept:
                products[(row["site"], row["id"])] = row
            emit("gold_catalogue_brand_site", site=site, brand=brand, kept=len(kept))
    return list(products.values())


def quick_records(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for item in items:
        title = str(item.get("title") or "")
        brand_field = None
        site_data = item.get("siteData") if isinstance(item.get("siteData"), dict) else {}
        if isinstance(site_data.get("brand"), str):
            brand_field = site_data["brand"]
        brand = is_tracked_gold(title, brand_field or (item.get("brand") if isinstance(item.get("brand"), str) else None))
        if not brand or not item.get("id"):
            continue
        price = item.get("price")
        records.append({
            "site": item.get("site"),
            "id": str(item.get("id")),
            "title": title[:300],
            "brand": brand,
            "price": int(price) if isinstance(price, (int, float)) else None,
            "url": item.get("url"),
            "purity": "24K",
            "location": LOCATION,
            "pincode": PINCODE,
        })
    return records


QUICK_QUERIES = {
    "blinkit": (
        "24 kt gold",
        "24k gold",
        "gold coin",
        "gold bar",
        "24 karat gold",
        "joyalukkas gold",
        "kalyan gold",
        "mmtc gold",
        "muthoot gold",
        "malabar gold",
    ),
    "zepto": (
        "Gold coin 24k",
        "24k gold",
        "gold coin",
        "gold bar",
        "24 karat gold",
        "joyalukkas gold",
        "kalyan gold",
        "mmtc gold",
        "muthoot gold",
        "malabar gold",
    ),
    "instamart": ("24k gold",),
}


def collect_quick() -> list[dict[str, Any]]:
    spec = importlib.util.spec_from_file_location("multistore_24k_gold", ROOT / "scripts" / "multistore-24k-gold.py")
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules["multistore_24k_gold"] = module
    spec.loader.exec_module(module)
    profile = ROOT / ".scrapling" / "multistore-24k-gold-profile"
    found: dict[tuple[str, str], dict[str, Any]] = {}
    for key, queries in QUICK_QUERIES.items():
        for query in queries:
            checkpoint = ROOT / ".dealradar" / f"gold-catalogue-{key}.json"
            try:
                result = module.scan_site(
                    module.SITES[key], query, PINCODE, LOCATION, 1, True, 0.8, profile, False, 0, checkpoint,
                )
            except Exception as error:
                emit("gold_catalogue_quick_failed", site=key, query=query, error=str(error))
                continue
            rows = quick_records(result.get("items") or [])
            for row in rows:
                found[(row["site"], row["id"])] = row
            emit(
                "gold_catalogue_quick",
                site=key,
                query=query,
                status=result.get("status"),
                scanned=len(result.get("items") or []),
                kept=len(rows),
            )
    return list(found.values())


def write_output(path: Path, products: list[dict[str, Any]]) -> None:
    products = sorted(products, key=lambda item: (item["brand"], item["site"], item["title"]))
    payload = {
        "collectedAt": datetime.now(timezone.utc).isoformat(),
        "location": {"place": LOCATION, "pincode": PINCODE, "appliesTo": ["blinkit", "zepto", "instamart"]},
        "brands": [brand for brand, _query, _aliases in BRANDS],
        "excludedBrands": ["Ferron Creations", "Nipura Lux", "RATNALAYA", "Earth Mint", "Ghare's", "Sri Jagdamba Pearls", "Touch925", "Zen Diamond India"],
        "count": len(products),
        "products": products,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Collect the tracked 24K gold catalogue")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--skip-quick", action="store_true", help="Skip Blinkit, Zepto and Instamart")
    args = parser.parse_args()
    products = collect_http()
    write_output(args.output, products)
    emit("gold_catalogue_http_saved", count=len(products), output=str(args.output))
    if not args.skip_quick:
        products.extend(collect_quick())
        deduped = {(item["site"], item["id"]): item for item in products}
        products = list(deduped.values())
        write_output(args.output, products)
    emit("gold_catalogue_complete", count=len(products), output=str(args.output))


if __name__ == "__main__":
    main()
