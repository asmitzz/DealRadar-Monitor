#!/usr/bin/env python3
"""Scrapling-powered Flipkart catalogue discovery (+ optional SuperCoin checks).

Preferred flow for deals hunting:
  1) --discover-only  → parallel HTTP search collects PIDs/URLs into DB + pids jsonl
  2) npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --pids-file …  → parallel page/fetch probe

Default discovery is watches (brand × audience). Override or widen with:
  FLIPKART_SCRAPLING_SEARCH_QUERIES   comma-separated full search strings (replaces brand matrix)
  FLIPKART_SCRAPLING_CATEGORY_QUERIES comma-separated extras merged onto the brand matrix
  FLIPKART_SCRAPLING_MIN_PRICE       Flipkart search price facet (e.g. 1000)

Cookies, headers and raw upstream bodies are never written to disk.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from math import ceil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urljoin, urlparse, urlunparse
from urllib.request import Request, urlopen

import psycopg
from dotenv import load_dotenv
from psycopg.types.json import Jsonb
from scrapling.fetchers import StealthySession

ROOT = Path(__file__).resolve().parents[1]
# override=True: shell often exports a truncated FLIPKART_COOKIE (first token before `;`).
load_dotenv(ROOT / ".env", override=True)

QUERY = os.getenv("FLIPKART_SCRAPLING_QUERY_LABEL", "supercoins-catalogue").strip() or "supercoins-catalogue"
DEFAULT_BRANDS = (
    "Titan", "Fastrack", "Casio", "Timex", "Sonata", "Fossil", "Citizen", "Seiko",
    "Tommy Hilfiger", "Daniel Klein", "Maxima", "Giordano", "Guess", "Police", "Skagen",
    "Michael Kors", "Armani Exchange", "Emporio Armani", "Diesel", "Calvin Klein", "Roadster",
    "French Connection", "Noise", "boAt", "Fire-Boltt",
)
DEFAULT_CATEGORY_QUERIES = (
    "men perfume",
    "women perfume",
    "sunglasses for men",
    "sunglasses for women",
    "backpack bags",
    "laptop bag",
    "wallet for men",
    "handbag for women",
    "bluetooth headphones",
    "neckband earphones",
    "smart watch",
    "power bank 20000mah",
    "trimmer for men",
    "hair dryer",
    "face wash for women",
    "running shoes for men",
    "sneakers for women",
    "gold plated jewellery",
    "silver jewellery women",
    "cookware set",
    "water bottle steel",
    "tshirt for men",
    "kurti for women",
    "sandal for women",
    "formal shoes for men",
)


def _split_csv(raw: str | None) -> tuple[str, ...]:
    if not raw or not raw.strip():
        return ()
    return tuple(part.strip() for part in raw.split(",") if part.strip())


BRANDS = tuple(
    brand.strip() for brand in os.getenv("FLIPKART_SCRAPLING_BRANDS", ",".join(DEFAULT_BRANDS)).split(",") if brand.strip()
)
AUDIENCES = tuple(
    audience.strip().lower() for audience in os.getenv("FLIPKART_SCRAPLING_AUDIENCES", "men,women").split(",") if audience.strip()
)
_WATCH_TYPE_QUERIES = (
    "watches for men",
    "watches for women",
    "analog watch for men",
    "analog watch for women",
    "digital watch for men",
    "smart watch",
    "luxury watch",
    "chronograph watch",
    "couple watches",
    "automatic watch",
)
_WATCH_QUERIES = tuple(
    dict.fromkeys(
        list(_WATCH_TYPE_QUERIES)
        + [f"{brand} watch for {audience}" for brand in BRANDS for audience in AUDIENCES]
    )
)
_EXPLICIT_QUERIES = _split_csv(os.getenv("FLIPKART_SCRAPLING_SEARCH_QUERIES"))
_CATEGORY_ENV = _split_csv(os.getenv("FLIPKART_SCRAPLING_CATEGORY_QUERIES"))
_INCLUDE_DEFAULT_CATEGORIES = os.getenv("FLIPKART_SCRAPLING_INCLUDE_CATEGORIES", "false").lower() in {
    "1", "true", "yes", "on",
}
_CATEGORY_QUERIES = _CATEGORY_ENV or (DEFAULT_CATEGORY_QUERIES if _INCLUDE_DEFAULT_CATEGORIES else ())
if _EXPLICIT_QUERIES:
    SEARCH_QUERIES = _EXPLICIT_QUERIES
elif _CATEGORY_QUERIES:
    SEARCH_QUERIES = tuple(dict.fromkeys(_WATCH_QUERIES + _CATEGORY_QUERIES))
else:
    SEARCH_QUERIES = _WATCH_QUERIES
# Optional brand facet (e.g. Titan) + sort permutations. Flipkart search pagination
# soft-caps around page 25–26; sorts reshuffle ranking so more PIDs surface.
BRAND_FACET = (os.getenv("FLIPKART_SCRAPLING_BRAND_FACET") or "").strip() or None
_SORTS = _split_csv(os.getenv("FLIPKART_SCRAPLING_SORTS"))
# Empty sort entry = default relevance.
SEARCH_SORTS: tuple[str | None, ...] = tuple(
    dict.fromkeys([None, *(_SORTS or ())])
) if _SORTS else (None,)
COIN_PATTERN = re.compile(r"(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product", re.I)
PRICE_PATTERN = re.compile(r"₹\s*([\d,]+(?:\.\d+)?)")
OUTPUT = Path(os.getenv("FLIPKART_SCRAPLING_OUTPUT", ".dealradar/flipkart-supercoin-watches.json")).resolve()
PIDS_FILE = Path(os.getenv("FLIPKART_SCRAPLING_PIDS_FILE", ".tmp/flipkart-discovered-pids.jsonl")).resolve()
PROFILE = Path(os.getenv("FLIPKART_SCRAPLING_PROFILE_DIR", ".scrapling/flipkart-profile")).resolve()
# Zero means no artificial limit: discovery continues until Flipkart returns a
# page with no product URLs (or max pages). Positive values remain useful for quick tests.
PAGE_LIMIT = max(0, int(os.getenv("FLIPKART_SCRAPLING_PAGES", "0")))
PRODUCT_LIMIT = max(0, int(os.getenv("FLIPKART_SCRAPLING_MAX_PRODUCTS", "0")))
# When set, every search job runs through max_pages even if later pages are empty/dupes.
PAGINATE_FULL = os.getenv("FLIPKART_SCRAPLING_PAGINATE_FULL", "").lower() in {
    "1", "true", "yes", "on",
}
MIN_PRICE = max(0, int(os.getenv("FLIPKART_SCRAPLING_MIN_PRICE", "0")))
DELAY_SECONDS = max(0.5, float(os.getenv("FLIPKART_SCRAPLING_DELAY_SECONDS", "1.2")))
LOGIN_WAIT_SECONDS = max(30, int(os.getenv("FLIPKART_SCRAPLING_LOGIN_WAIT_SECONDS", "300")))
INTERVAL_SECONDS = max(300, int(os.getenv("FLIPKART_SCRAPLING_INTERVAL_SECONDS", "1800")))
HEADLESS = os.getenv("FLIPKART_SCRAPLING_HEADLESS", "false").lower() == "true"
DISCOVERY_ONLY = os.getenv("FLIPKART_SCRAPLING_DISCOVERY_ONLY", "false").lower() in {
    "1", "true", "yes", "on",
}
BROWSER_DISCOVERY = os.getenv("FLIPKART_SCRAPLING_BROWSER_DISCOVERY", "false").lower() in {
    "1", "true", "yes", "on",
}
DATABASE_URL = os.getenv("DATABASE_URL")
# Discover-only brand deep scans only need pids jsonl — skip Neon by default.
SKIP_DB = os.getenv("FLIPKART_SCRAPLING_SKIP_DB", "").lower() in {"1", "true", "yes", "on"} or (
    DISCOVERY_ONLY and os.getenv("FLIPKART_SCRAPLING_KEEP_DB", "").lower() not in {"1", "true", "yes", "on"}
)
if SKIP_DB:
    DATABASE_URL = None
# Parallel search discovery (HTTP) + optional parallel PDP checks.
DISCOVERY_WORKERS = max(1, min(64, int(os.getenv("FLIPKART_SCRAPLING_DISCOVERY_WORKERS", "32"))))
CHECK_WORKERS = max(1, min(128, int(os.getenv("FLIPKART_SCRAPLING_CHECK_WORKERS", "96"))))
FETCH_TIMEOUT_SECONDS = max(5, int(os.getenv("FLIPKART_SCRAPLING_FETCH_TIMEOUT_SECONDS", "15")))
PRODUCT_HREF_RE = re.compile(r"""href=["']([^"']*?/p/[^"']*?)["']""", re.I)
PRODUCT_URL_RE = re.compile(r"""https://www\.flipkart\.com/[^"'\\\s]+?/p/[^"'\\\s]+""", re.I)
PAGE_FETCH_URL = "https://www.flipkart.com/api/4/page/fetch"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
TITLE_PATTERN = re.compile(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)["\']', re.I)
TITLE_JSON_PATTERN = re.compile(r'"title"\s*:\s*"((?:\\.|[^"\\])*)"')
OFFER_KEYWORDS = re.compile(r"supercoins?|cashback|coupon|discount|bank offer|additional benefits?|special price|exchange offer", re.I)
RESULT_RANGE_PATTERN = re.compile(r"Showing\s+([\d,]+)\s*[–—-]\s*([\d,]+)\s+of\s+([\d,]+)\s+results", re.I)
VARIANT_KEY_PATTERN = re.compile(r"variant|swatch|color|size", re.I)
# Flipkart PIDs are typically 3-letter category prefix + 13 alnum (WAT…, SHO…, BAG…).
PRODUCT_ID_PATTERN = re.compile(r"[A-Z]{3}[A-Z0-9]{13}")


def _read_flipkart_cookie_from_dotenv() -> str:
    """Parse FLIPKART_COOKIE from .env even when the process env is truncated."""
    try:
        for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
            if not line.startswith("FLIPKART_COOKIE="):
                continue
            value = line[len("FLIPKART_COOKIE="):].strip()
            if (value.startswith('"') and value.endswith('"')) or (value.startswith("'") and value.endswith("'")):
                value = value[1:-1]
            return value.strip()
    except OSError:
        return ""
    return ""


def flipkart_cookie() -> str:
    cookie = (os.getenv("FLIPKART_COOKIE") or os.getenv("FLIPKART_COOKIE_HEADER") or "").strip()
    # Truncated shell exports keep only `T=…` (no `;`) and hide SuperCoins banners / thin search.
    if cookie and ";" not in cookie:
        from_file = _read_flipkart_cookie_from_dotenv()
        if from_file and len(from_file) > len(cookie):
            os.environ["FLIPKART_COOKIE"] = from_file
            cookie = from_file
    if not cookie:
        raise RuntimeError("FLIPKART_COOKIE (or FLIPKART_COOKIE_HEADER) is required for parallel discovery/checks.")
    return cookie


def extract_product_urls_from_html(html: str) -> list[str]:
    found: list[str] = []
    seen_local: set[str] = set()
    for match in PRODUCT_HREF_RE.finditer(html or ""):
        normalized = normalize_product_url(match.group(1))
        if normalized and normalized not in seen_local:
            seen_local.add(normalized)
            found.append(normalized)
    for match in PRODUCT_URL_RE.finditer(html or ""):
        normalized = normalize_product_url(match.group(0))
        if normalized and normalized not in seen_local:
            seen_local.add(normalized)
            found.append(normalized)
    return found


def fetch_search_page_http(
    search_query: str,
    page_number: int,
    cookie: str,
    *,
    sort: str | None = None,
    brand: str | None = None,
) -> dict[str, Any]:
    url = build_search_url(search_query, page_number, sort=sort, brand=brand)
    html = http_fetch(
        url,
        headers={
            "Accept": "text/html,application/xhtml+xml",
            "User-Agent": USER_AGENT,
            "Cookie": cookie,
            "Referer": "https://www.flipkart.com/",
        },
    )
    urls = extract_product_urls_from_html(html)
    pagination = None
    if match := RESULT_RANGE_PATTERN.search(html):
        start, end, total = (int(value.replace(",", "")) for value in match.groups())
        page_size = max(1, end - start + 1)
        pagination = {
            "start": start,
            "end": end,
            "total": total,
            "pageSize": page_size,
            "totalPages": ceil(total / page_size),
        }
    return {
        "query": search_query,
        "sort": sort,
        "brand": brand if brand is not None else BRAND_FACET,
        "jobKey": search_job_key(search_query, sort, brand),
        "jobLabel": search_job_label(search_query, sort, brand),
        "page": page_number,
        "url": url,
        "productUrls": urls,
        "pagination": pagination,
    }


def page_uri_from_product_url(url: str) -> str | None:
    try:
        parsed = urlparse(url)
        uri = f"{parsed.path}{parsed.search}"
        return uri if len(uri) > 1 else None
    except Exception:
        return None


def http_fetch(url: str, *, method: str = "GET", headers: dict[str, str] | None = None, body: bytes | None = None) -> str:
    request = Request(url, data=body, headers=headers or {}, method=method)
    with urlopen(request, timeout=FETCH_TIMEOUT_SECONDS) as response:
        return response.read().decode("utf-8", errors="replace")


def probe_page_fetch(url: str, cookie: str) -> str:
    page_uri = page_uri_from_product_url(url)
    if not page_uri:
        raise RuntimeError("bad pageUri")
    payload = json.dumps({
        "pageUri": page_uri,
        "pageContext": {"trackingContext": {"context": {}}, "networkSpeed": 10000},
    }).encode("utf-8")
    raw = http_fetch(
        PAGE_FETCH_URL,
        method="POST",
        headers={
            "Accept": "*/*",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
            "X-User-Agent": f"{USER_AGENT} FKUA/website/42/website/Desktop",
            "Origin": "https://www.flipkart.com",
            "Referer": url,
            "Cookie": cookie,
        },
        body=payload,
    )
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise RuntimeError("empty page/fetch")
    encoded = json.dumps(data, ensure_ascii=False)
    if "productActionButtonType" not in encoded:
        raise RuntimeError("page/fetch missing buy-box signals")
    return encoded


def probe_html(url: str, cookie: str) -> str:
    return http_fetch(
        url,
        headers={
            "Accept": "text/html",
            "User-Agent": USER_AGENT,
            "Cookie": cookie,
        },
    )


def probe_one_http(url: str, cookie: str) -> tuple[str, str]:
    """Same gate order as catalog probe: page/fetch first, HTML if no SuperCoins banner text."""
    try:
        raw = probe_page_fetch(url, cookie)
        if COIN_PATTERN.search(raw):
            return raw, "page_fetch"
        try:
            return probe_html(url, cookie), "html"
        except Exception:
            return raw, "page_fetch"
    except Exception:
        return probe_html(url, cookie), "html"


def evidence_from_raw(raw: str) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    offer_signals: list[dict[str, Any]] = []
    evidence: dict[str, Any] | None = None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        parsed = None
    if isinstance(parsed, (dict, list)):
        evidence = find_evidence(parsed)
        offer_signals = [{**signal, "source": "api_json", "endpoint": PAGE_FETCH_URL} for signal in collect_offer_signals(parsed)]
    if not evidence and (match := COIN_PATTERN.search(raw)):
        evidence = {"path": None, "text": match.group(0), "coinAmount": int(match.group(1).replace(",", ""))}
    return evidence, offer_signals[:100]


def title_from_raw(raw: str) -> str | None:
    if match := TITLE_PATTERN.search(raw):
        return as_text(match.group(1))
    if match := TITLE_JSON_PATTERN.search(raw):
        try:
            return as_text(json.loads(f'"{match.group(1)}"'))
        except json.JSONDecodeError:
            return as_text(match.group(1))
    return None


def build_record_from_raw(
    raw: str,
    url: str,
    source: str,
    discovery_queries: list[str],
    variant_urls: set[str],
) -> dict[str, Any]:
    evidence, offer_signals = evidence_from_raw(raw)
    product_id = parse_qs(urlparse(url).query).get("pid", [None])[0] or url
    if not PRODUCT_ID_PATTERN.fullmatch(str(product_id)):
        # keep whatever Flipkart put in the pid query
        product_id = str(product_id)
    price = None
    if match := PRICE_PATTERN.search(raw):
        price = numeric_price(match.group(1))
    coin_amount = evidence.get("coinAmount") if evidence else None
    coin_percentage = round(coin_amount / price * 100, 2) if coin_amount and price else None
    title = title_from_raw(raw) or "Flipkart product"
    return {
        "id": product_id,
        "searchQuery": discovery_queries[0] if discovery_queries else QUERY,
        "title": title,
        "url": url,
        "brand": None,
        "category": discovery_queries[0] if discovery_queries else QUERY,
        "description": None,
        "imageUrls": [],
        "price": price,
        "mrp": None,
        "currency": "INR",
        "availability": None,
        "seller": None,
        "rating": None,
        "reviewCount": None,
        "coinAmount": coin_amount,
        "supercoinPercentage": coin_percentage,
        "supercoinApplicable": coin_amount is not None,
        "offerSignals": offer_signals,
        "attributes": {
            "discoveryQueries": discovery_queries,
            "variantUrls": sorted(variant_urls)[:50],
            "probeSource": source,
        },
        "evidence": {
            "type": source,
            "endpoint": PAGE_FETCH_URL if source == "page_fetch" else url,
            "jsonPath": evidence.get("path") if evidence else None,
            "bannerText": evidence.get("text") if evidence else None,
        },
        "observedAt": datetime.now(timezone.utc).isoformat(),
    }


def emit(event: str, **details: Any) -> None:
    print(json.dumps({"event": event, **details}, ensure_ascii=False), flush=True)


def build_search_url(
    search_query: str,
    page_number: int,
    *,
    sort: str | None = None,
    brand: str | None = None,
) -> str:
    params: list[tuple[str, str]] = [("q", search_query), ("page", str(page_number))]
    if sort:
        params.append(("sort", sort))
    if MIN_PRICE > 0:
        # Flipkart facet used by the site UI for "Rs. X - Rs. Above".
        params.append(("p[]", f"facets.price_range[]=Rs. {MIN_PRICE} - Rs. Above"))
    brand_value = brand if brand is not None else BRAND_FACET
    if brand_value:
        params.append(("p[]", f"facets.brand[]={brand_value}"))
    return f"https://www.flipkart.com/search?{urlencode(params)}"


def search_job_key(search_query: str, sort: str | None = None, brand: str | None = None) -> str:
    brand_value = brand if brand is not None else BRAND_FACET
    return f"{search_query}||{sort or ''}||{brand_value or ''}"


def search_job_label(search_query: str, sort: str | None = None, brand: str | None = None) -> str:
    brand_value = brand if brand is not None else BRAND_FACET
    parts = [search_query]
    if sort:
        parts.append(f"sort={sort}")
    if brand_value:
        parts.append(f"brand={brand_value}")
    return " | ".join(parts)


def build_search_jobs() -> list[tuple[str, str | None, str | None]]:
    """(query, sort, brand) matrix for deep discovery."""
    jobs: list[tuple[str, str | None, str | None]] = []
    seen: set[str] = set()
    for query in SEARCH_QUERIES:
        for sort in SEARCH_SORTS:
            key = search_job_key(query, sort, BRAND_FACET)
            if key in seen:
                continue
            seen.add(key)
            jobs.append((query, sort, BRAND_FACET))
    return jobs


def product_id_from_url(url: str) -> str | None:
    pid = parse_qs(urlparse(url).query).get("pid", [None])[0]
    return str(pid) if pid else None


def discovery_stub_record(url: str, discovery_queries: list[str]) -> dict[str, Any] | None:
    product_id = product_id_from_url(url)
    if not product_id:
        return None
    now = datetime.now(timezone.utc).isoformat()
    return {
        "id": product_id,
        "searchQuery": discovery_queries[0] if discovery_queries else QUERY,
        "title": f"Discovered {product_id}",
        "url": url,
        "brand": None,
        "category": discovery_queries[0] if discovery_queries else QUERY,
        "description": None,
        "imageUrls": [],
        "price": None,
        "mrp": None,
        "currency": "INR",
        "availability": None,
        "seller": None,
        "rating": None,
        "reviewCount": None,
        "coinAmount": None,
        "supercoinPercentage": None,
        "supercoinApplicable": False,
        "offerSignals": [],
        "attributes": {
            "discoveryQueries": discovery_queries,
            "discoveryOnly": True,
            "minPriceFacet": MIN_PRICE or None,
        },
        "evidence": {"type": "discovery", "endpoint": None, "jsonPath": None, "bannerText": None},
        "observedAt": now,
    }


def write_pids_file(
    candidates: list[str],
    candidate_queries: dict[str, set[str]],
) -> Path:
    PIDS_FILE.parent.mkdir(parents=True, exist_ok=True)
    with PIDS_FILE.open("w", encoding="utf-8") as handle:
        for url in candidates:
            product_id = product_id_from_url(url)
            if not product_id:
                continue
            handle.write(json.dumps({
                "productId": product_id,
                "url": url,
                "queries": sorted(candidate_queries.get(url, {QUERY})),
            }, ensure_ascii=False) + "\n")
    return PIDS_FILE


def normalize_product_url(value: str) -> str | None:
    parsed = urlparse(urljoin("https://www.flipkart.com", value))
    if parsed.hostname not in {"flipkart.com", "www.flipkart.com"} or "/p/" not in parsed.path:
        return None
    query = parse_qs(parsed.query)
    clean_query = urlencode({"pid": query["pid"][0]}) if query.get("pid") else ""
    return urlunparse(("https", "www.flipkart.com", parsed.path, "", clean_query, ""))


def advertised_pagination(page: Any) -> dict[str, int] | None:
    text = " ".join(str(value) for value in page.css("body ::text").getall())
    match = RESULT_RANGE_PATTERN.search(text)
    if not match:
        return None
    start, end, total = (int(value.replace(",", "")) for value in match.groups())
    page_size = max(1, end - start + 1)
    return {"start": start, "end": end, "total": total, "pageSize": page_size, "totalPages": ceil(total / page_size)}


def same_product_family(first_url: str, candidate_url: str) -> bool:
    first_path = urlparse(first_url).path
    candidate_path = urlparse(candidate_url).path
    return first_path.rsplit("/p/", 1)[0] == candidate_path.rsplit("/p/", 1)[0]


def collect_variant_urls(value: Any, current_url: str, limit: int = 100) -> set[str]:
    variants: set[str] = set()
    current = urlparse(current_url)

    def visit(child: Any, variant_context: bool = False) -> None:
        if len(variants) >= limit:
            return
        if isinstance(child, dict):
            for key, item in child.items():
                visit(item, variant_context or bool(VARIANT_KEY_PATTERN.search(str(key))))
        elif isinstance(child, list):
            for item in child:
                visit(item, variant_context)
        elif variant_context and isinstance(child, str):
            if "/p/" in child:
                normalized = normalize_product_url(child)
                if normalized:
                    variants.add(normalized)
            elif PRODUCT_ID_PATTERN.fullmatch(child):
                variants.add(urlunparse(("https", "www.flipkart.com", current.path, "", urlencode({"pid": child}), "")))

    visit(value)
    variants.discard(current_url)
    return variants


def find_evidence(value: Any, path: str = "$") -> dict[str, Any] | None:
    if isinstance(value, list):
        for index, child in enumerate(value):
            found = find_evidence(child, f"{path}[{index}]")
            if found:
                return found
    elif isinstance(value, dict):
        for key, child in value.items():
            if isinstance(child, str) and (match := COIN_PATTERN.search(child)):
                return {"path": f"{path}.{key}", "text": match.group(0), "coinAmount": int(match.group(1).replace(",", ""))}
            found = find_evidence(child, f"{path}.{key}")
            if found:
                return found
    return None


def collect_offer_signals(value: Any, path: str = "$", limit: int = 100) -> list[dict[str, str]]:
    signals: list[dict[str, str]] = []
    seen: set[str] = set()

    def visit(child: Any, child_path: str) -> None:
        if len(signals) >= limit:
            return
        if isinstance(child, dict):
            for key, item in child.items():
                visit(item, f"{child_path}.{key}")
        elif isinstance(child, list):
            for index, item in enumerate(child):
                visit(item, f"{child_path}[{index}]")
        elif isinstance(child, str):
            text = " ".join(child.split())
            if 3 <= len(text) <= 500 and OFFER_KEYWORDS.search(text) and text not in seen:
                seen.add(text)
                signals.append({"text": text, "jsonPath": child_path})

    visit(value, path)
    return signals


def json_ld_product(page: Any) -> dict[str, Any]:
    for raw in page.css('script[type="application/ld+json"]::text').getall():
        try:
            parsed = json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            continue
        candidates = parsed if isinstance(parsed, list) else [parsed]
        for candidate in candidates:
            if isinstance(candidate, dict) and candidate.get("@type") == "Product":
                return candidate
    return {}


def numeric_price(value: Any) -> float | None:
    if isinstance(value, (int, float)) and value > 0:
        return float(value)
    match = re.search(r"[\d,]+(?:\.\d+)?", str(value or ""))
    return float(match.group(0).replace(",", "")) if match else None


def as_text(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return " ".join(value.split())[:2000]
    return None


def build_product_record(page: Any, product: dict[str, Any], url: str, offer_signals: list[dict[str, Any]], evidence: dict[str, Any] | None, endpoint: str | None, discovery_queries: list[str]) -> dict[str, Any]:
    offers = product.get("offers") if isinstance(product.get("offers"), dict) else {}
    aggregate = product.get("aggregateRating") if isinstance(product.get("aggregateRating"), dict) else {}
    brand_value = product.get("brand")
    brand = as_text(brand_value.get("name")) if isinstance(brand_value, dict) else as_text(brand_value)
    seller_value = offers.get("seller")
    seller = as_text(seller_value.get("name")) if isinstance(seller_value, dict) else as_text(seller_value)
    image_value = product.get("image")
    image_urls = [item for item in (image_value if isinstance(image_value, list) else [image_value]) if isinstance(item, str) and item.startswith("http")]
    og_image = page.css('meta[property="og:image"]::attr(content)').get()
    if isinstance(og_image, str) and og_image.startswith("http") and og_image not in image_urls:
        image_urls.insert(0, og_image)
    price = numeric_price(offers.get("price") or offers.get("lowPrice"))
    mrp = numeric_price(offers.get("highPrice") or offers.get("listPrice"))
    coin_amount = evidence.get("coinAmount") if evidence else None
    coin_percentage = round(coin_amount / price * 100, 2) if coin_amount and price else None
    product_id = str(product.get("sku") or parse_qs(urlparse(url).query).get("pid", [url])[0])
    attributes = {
        key: product[key]
        for key in ("sku", "mpn", "gtin", "gtin8", "gtin12", "gtin13", "gtin14", "model", "color", "material", "size")
        if key in product and isinstance(product[key], (str, int, float, bool))
    }
    attributes["discoveryQueries"] = discovery_queries
    return {
        "id": product_id,
        "searchQuery": discovery_queries[0] if discovery_queries else QUERY,
        "title": as_text(page.css("h1::text").get()) or as_text(product.get("name")) or "Flipkart product",
        "url": url,
        "brand": brand,
        "category": as_text(product.get("category")) or (discovery_queries[0] if discovery_queries else QUERY),
        "description": as_text(product.get("description")),
        "imageUrls": image_urls[:10],
        "price": price,
        "mrp": mrp,
        "currency": as_text(offers.get("priceCurrency")),
        "availability": as_text(offers.get("availability")),
        "seller": seller,
        "rating": numeric_price(aggregate.get("ratingValue")),
        "reviewCount": int(numeric_price(aggregate.get("reviewCount") or aggregate.get("ratingCount")) or 0) or None,
        "coinAmount": coin_amount,
        "supercoinPercentage": coin_percentage,
        "supercoinApplicable": coin_amount is not None,
        "offerSignals": offer_signals[:100],
        "attributes": attributes,
        "evidence": {"type": "api_json" if endpoint else "rendered_dom" if evidence else None, "endpoint": endpoint, "jsonPath": evidence.get("path") if evidence else None, "bannerText": evidence.get("text") if evidence else None},
        "observedAt": datetime.now(timezone.utc).isoformat(),
    }


class CatalogStore:
    def __init__(self) -> None:
        self.connection = psycopg.connect(DATABASE_URL, autocommit=True) if DATABASE_URL else None
        self.scan_id: int | None = None
        if not self.connection:
            emit("catalog_database_disabled", reason="DATABASE_URL is not configured")

    def start_scan(self) -> None:
        if self.connection:
            self.scan_id = self.connection.execute(
                "INSERT INTO flipkart_catalog_scan_runs(query,status) VALUES (%s,'running') RETURNING id", (QUERY,)
            ).fetchone()[0]

    def save_product(self, record: dict[str, Any]) -> None:
        if not self.connection:
            return
        values = (
            record["id"], record["searchQuery"], record["url"], record["title"], record["brand"], record["category"], record["description"],
            Jsonb(record["imageUrls"]), record["price"], record["mrp"], record["currency"], record["availability"], record["seller"],
            record["rating"], record["reviewCount"], record["coinAmount"], record["supercoinPercentage"], record["supercoinApplicable"],
            Jsonb(record["offerSignals"]), Jsonb(record["attributes"]), Jsonb(record["evidence"]), record["observedAt"], record["observedAt"],
        )
        self.connection.execute("""
            INSERT INTO flipkart_catalog_products (
              product_id,search_query,canonical_url,title,brand,category,description,image_urls,price,mrp,currency,
              availability,seller,rating,review_count,supercoin_amount,supercoin_percentage,supercoin_applicable,
              offer_signals,attributes,evidence,last_seen_at,last_scanned_at
            ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            ON CONFLICT (product_id) DO UPDATE SET
              search_query=EXCLUDED.search_query,canonical_url=EXCLUDED.canonical_url,title=EXCLUDED.title,brand=EXCLUDED.brand,
              category=EXCLUDED.category,description=EXCLUDED.description,image_urls=EXCLUDED.image_urls,price=EXCLUDED.price,
              mrp=EXCLUDED.mrp,currency=EXCLUDED.currency,availability=EXCLUDED.availability,seller=EXCLUDED.seller,
              rating=EXCLUDED.rating,review_count=EXCLUDED.review_count,supercoin_amount=EXCLUDED.supercoin_amount,
              supercoin_percentage=EXCLUDED.supercoin_percentage,supercoin_applicable=EXCLUDED.supercoin_applicable,
              offer_signals=EXCLUDED.offer_signals,attributes=EXCLUDED.attributes,evidence=EXCLUDED.evidence,
              last_seen_at=EXCLUDED.last_seen_at,last_scanned_at=EXCLUDED.last_scanned_at
        """, values)
        self.connection.execute("""
            INSERT INTO flipkart_catalog_observations (
              product_id,observed_at,price,mrp,availability,seller,rating,review_count,supercoin_amount,
              supercoin_percentage,supercoin_applicable,offer_signals
            ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        """, (record["id"], record["observedAt"], record["price"], record["mrp"], record["availability"], record["seller"],
              record["rating"], record["reviewCount"], record["coinAmount"], record["supercoinPercentage"],
              record["supercoinApplicable"], Jsonb(record["offerSignals"])))

    def finish_scan(self, status: str, pages: int, discovered: int, checked: int, failed: int, eligible: int, error: str | None = None) -> None:
        if self.connection and self.scan_id:
            self.connection.execute("""
              UPDATE flipkart_catalog_scan_runs SET completed_at=now(),status=%s,pages_scanned=%s,
                products_discovered=%s,products_checked=%s,products_failed=%s,eligible_products=%s,error_message=%s
              WHERE id=%s
            """, (status, pages, discovered, checked, failed, eligible, error, self.scan_id))

    def close(self) -> None:
        if self.connection:
            self.connection.close()

    def __enter__(self) -> "CatalogStore":
        self.start_scan()
        return self

    def __exit__(self, error_type: Any, error: Any, traceback: Any) -> None:
        if error and self.connection and self.scan_id:
            self.finish_scan("failed", 0, 0, 0, 0, 0, str(error)[:2000])
        self.close()


def wait_for_login(browser_page: Any) -> None:
    deadline = time.time() + LOGIN_WAIT_SECONDS
    announced = False
    while time.time() < deadline:
        login_visible = browser_page.locator("a", has_text="Login").count() > 0
        if not login_visible:
            emit("flipkart_login_verified")
            return
        if HEADLESS:
            raise RuntimeError("Flipkart login is required. Run once with FLIPKART_SCRAPLING_HEADLESS=false and log in in the opened Chrome window.")
        if not announced:
            emit("flipkart_waiting_for_login", timeoutSeconds=LOGIN_WAIT_SECONDS)
            announced = True
        browser_page.wait_for_timeout(1000)
    raise RuntimeError("Flipkart login was not detected before the login timeout.")


def atomic_write(payload: dict[str, Any]) -> None:
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    temporary = OUTPUT.with_suffix(OUTPUT.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(OUTPUT)


def snapshot(status: str, pages_scanned: int, candidates: int, checked: int, failed: int, items: list[dict[str, Any]], exhaustive: bool, processed_urls: set[str]) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "status": status,
        "query": QUERY,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "thresholdPercentage": 50,
        "coverage": {"pagesScanned": pages_scanned, "candidatesDiscovered": candidates, "candidatesChecked": checked, "candidatesFailed": failed, "exhaustive": exhaustive},
        "items": sorted(items, key=lambda item: item["supercoinPercentage"], reverse=True),
        # Public canonical URLs only. This lets an interrupted catalogue-sized
        # scan resume without retaining cookies, headers, or raw responses.
        "processedUrls": sorted(processed_urls),
    }


def resumable_state() -> tuple[list[dict[str, Any]], set[str]]:
    try:
        existing = json.loads(OUTPUT.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return [], set()
    if existing.get("status") != "running" or existing.get("query") != QUERY:
        return [], set()
    items = existing.get("items") if isinstance(existing.get("items"), list) else []
    urls = existing.get("processedUrls") if isinstance(existing.get("processedUrls"), list) else []
    safe_urls = {url for url in urls if isinstance(url, str) and normalize_product_url(url) == url}
    emit("scan_checkpoint_resumed", processed=len(safe_urls), offersFound=len(items))
    return items, safe_urls


def discover_candidates_parallel_http(
    cookie: str,
) -> tuple[list[str], dict[str, set[str]], int, bool]:
    """Fetch search pages in parallel waves; return (candidates, query map, pages, exhaustive)."""
    candidates: list[str] = []
    seen: set[str] = set()
    candidate_queries: dict[str, set[str]] = {}
    pages_scanned = 0
    discovery_exhaustive = True
    lock = threading.Lock()
    product_limit_reached = False

    # Flipkart search HTML soft-caps around page 25–26; default ceiling 30.
    # PAGE_LIMIT>0 still wins for quick tests.
    max_pages = PAGE_LIMIT if PAGE_LIMIT > 0 else int(os.getenv("FLIPKART_SCRAPLING_MAX_PAGES", "30"))
    search_jobs = build_search_jobs()
    # active job keys still yielding new PIDs
    active_keys = [search_job_key(q, s, b) for q, s, b in search_jobs]
    job_by_key = {search_job_key(q, s, b): (q, s, b) for q, s, b in search_jobs}
    emit(
        "discovery_matrix_started",
        mode="parallel_http",
        queryLabel=QUERY,
        minPrice=MIN_PRICE or None,
        brandFacet=BRAND_FACET,
        sorts=[sort or "relevance" for sort in SEARCH_SORTS],
        baseQueries=len(SEARCH_QUERIES),
        jobs=len(search_jobs),
        discoveryWorkers=DISCOVERY_WORKERS,
        maxPages=max_pages,
        paginateFull=PAGINATE_FULL,
        sampleJobs=[search_job_label(q, s, b) for q, s, b in search_jobs[:8]],
    )

    for page_number in range(1, max_pages + 1):
        if not active_keys:
            break
        if PRODUCT_LIMIT and len(candidates) >= PRODUCT_LIMIT:
            product_limit_reached = True
            discovery_exhaustive = False
            break

        wave_jobs = [job_by_key[key] for key in active_keys if key in job_by_key]
        next_active: list[str] = []
        emit(
            "discovery_wave_started",
            page=page_number,
            jobs=len(wave_jobs),
            workers=DISCOVERY_WORKERS,
            candidates=len(candidates),
        )

        def run_job(job: tuple[str, str | None, str | None]) -> dict[str, Any]:
            query, sort, brand = job
            try:
                return fetch_search_page_http(query, page_number, cookie, sort=sort, brand=brand)
            except Exception as error:
                return {
                    "query": query,
                    "sort": sort,
                    "brand": brand,
                    "jobKey": search_job_key(query, sort, brand),
                    "jobLabel": search_job_label(query, sort, brand),
                    "page": page_number,
                    "productUrls": [],
                    "pagination": None,
                    "error": str(error)[:300],
                }

        with ThreadPoolExecutor(max_workers=min(DISCOVERY_WORKERS, max(len(wave_jobs), 1))) as pool:
            futures = [pool.submit(run_job, job) for job in wave_jobs]
            for future in as_completed(futures):
                result = future.result()
                query = str(result["query"])
                job_key = str(result.get("jobKey") or search_job_key(query, result.get("sort"), result.get("brand")))
                job_label = str(result.get("jobLabel") or query)
                urls = list(result.get("productUrls") or [])
                pagination = result.get("pagination")
                error = result.get("error")
                with lock:
                    pages_scanned += 1
                    before = len(candidates)
                    query_new = 0
                    for url in urls:
                        candidate_queries.setdefault(url, set()).add(job_label)
                        if url not in seen:
                            seen.add(url)
                            candidates.append(url)
                            query_new += 1
                        if PRODUCT_LIMIT and len(candidates) >= PRODUCT_LIMIT:
                            product_limit_reached = True
                            discovery_exhaustive = False
                            break
                    emit(
                        "discovery_page_checked",
                        query=job_label,
                        page=page_number,
                        candidates=len(candidates),
                        newQueryCandidates=query_new,
                        newGlobalCandidates=len(candidates) - before,
                        pageProducts=len(urls),
                        advertisedResults=(pagination or {}).get("total") if isinstance(pagination, dict) else None,
                        error=error,
                        mode="parallel_http",
                    )
                    # Deep/full: keep every job through max_pages.
                    # Default: keep while the page still returns product cards
                    # (duplicate-only pages used to drop early before ~page 25).
                    if not product_limit_reached and (
                        PAGINATE_FULL or len(urls) > 0
                    ):
                        next_active.append(job_key)
                if product_limit_reached:
                    break

        active_keys = list(dict.fromkeys(next_active))
        if product_limit_reached:
            break
        if PAGE_LIMIT == 0 and not active_keys:
            break

    emit(
        "discovery_matrix_complete",
        mode="parallel_http",
        pagesScanned=pages_scanned,
        uniqueCandidates=len(candidates),
        queriesCompleted=len(search_jobs),
        exhaustive=discovery_exhaustive and not product_limit_reached,
    )
    return candidates, candidate_queries, pages_scanned, discovery_exhaustive and not product_limit_reached


def discover_candidates_browser() -> tuple[list[str], dict[str, set[str]], int, bool]:
    """Legacy sequential StealthySession discovery (opt-in)."""
    candidates: list[str] = []
    seen: set[str] = set()
    candidate_queries: dict[str, set[str]] = {}
    pages_scanned = 0
    discovery_exhaustive = True
    product_limit_reached = False
    PROFILE.mkdir(parents=True, exist_ok=True)
    with StealthySession(
        headless=HEADLESS,
        real_chrome=True,
        user_data_dir=str(PROFILE),
        record_requests=False,
        max_pages=1,
        google_search=False,
        locale="en-IN",
        timezone_id="Asia/Kolkata",
    ) as session:
        session.fetch("https://www.flipkart.com/", timeout=60_000, wait=1000, page_action=wait_for_login)
        emit(
            "discovery_matrix_started",
            mode="browser",
            queryLabel=QUERY,
            minPrice=MIN_PRICE or None,
            queries=len(SEARCH_QUERIES),
            sampleQueries=list(SEARCH_QUERIES[:8]),
        )
        for search_query in SEARCH_QUERIES:
            query_seen: set[str] = set()
            page_number = 1
            while PAGE_LIMIT == 0 or page_number <= PAGE_LIMIT:
                page = session.fetch(build_search_url(search_query, page_number), timeout=60_000, wait=1800)
                pagination = advertised_pagination(page)
                before_query = len(query_seen)
                before_global = len(candidates)
                for href in page.css('a[href*="/p/"]::attr(href)').getall():
                    normalized = normalize_product_url(href)
                    if not normalized:
                        continue
                    query_seen.add(normalized)
                    candidate_queries.setdefault(normalized, set()).add(search_query)
                    if normalized not in seen:
                        seen.add(normalized)
                        candidates.append(normalized)
                    if PRODUCT_LIMIT and len(candidates) >= PRODUCT_LIMIT:
                        product_limit_reached = True
                        break
                pages_scanned += 1
                new_query_candidates = len(query_seen) - before_query
                emit(
                    "discovery_page_checked",
                    query=search_query,
                    page=page_number,
                    candidates=len(candidates),
                    queryCandidates=len(query_seen),
                    newQueryCandidates=new_query_candidates,
                    newGlobalCandidates=len(candidates) - before_global,
                    advertisedResults=pagination["total"] if pagination else None,
                    mode="browser",
                )
                if product_limit_reached:
                    break
                if new_query_candidates == 0:
                    break
                page_number += 1
                time.sleep(DELAY_SECONDS)
            if product_limit_reached:
                discovery_exhaustive = False
                break
    emit(
        "discovery_matrix_complete",
        mode="browser",
        pagesScanned=pages_scanned,
        uniqueCandidates=len(candidates),
        exhaustive=discovery_exhaustive and not product_limit_reached,
    )
    return candidates, candidate_queries, pages_scanned, discovery_exhaustive and not product_limit_reached


def run_scan(discovery_only: bool | None = None) -> None:
    discover_only = DISCOVERY_ONLY if discovery_only is None else discovery_only
    items, processed_urls = resumable_state()
    checked = len(processed_urls)
    failed = 0
    cookie = flipkart_cookie()

    with CatalogStore() as store:
        if BROWSER_DISCOVERY:
            candidates, candidate_queries, pages_scanned, discovery_exhaustive = discover_candidates_browser()
        else:
            candidates, candidate_queries, pages_scanned, discovery_exhaustive = discover_candidates_parallel_http(cookie)

        seen = set(candidates)
        atomic_write(snapshot("running", pages_scanned, len(candidates), checked, failed, items, discovery_exhaustive, processed_urls))

        # Persist discovered PIDs for the separate parallel probe step.
        for url in candidates:
            stub = discovery_stub_record(url, sorted(candidate_queries.get(url, {QUERY})))
            if stub:
                store.save_product(stub)
        pids_path = write_pids_file(candidates, candidate_queries)
        emit("discovery_pids_written", path=str(pids_path), count=len(candidates), discoveryOnly=discover_only)

        if discover_only:
            atomic_write(snapshot("complete", pages_scanned, len(candidates), 0, 0, [], discovery_exhaustive, set()))
            store.finish_scan("success", pages_scanned, len(candidates), 0, 0, 0)
            store.scan_id = None
            emit(
                "flipkart_discovery_complete",
                candidates=len(candidates),
                pagesScanned=pages_scanned,
                pidsFile=str(pids_path),
                minPrice=MIN_PRICE or None,
                discoveryWorkers=DISCOVERY_WORKERS,
                next="npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --pids-file " + str(pids_path),
            )
            return

        # Parallel PDP checks — same page/fetch + HTML path as catalog probe.
        pending = [url for url in candidates if url not in processed_urls]
        emit("parallel_product_checks_started", pending=len(pending), workers=CHECK_WORKERS, alreadyChecked=len(processed_urls))
        lock = threading.Lock()
        progress = {"done": 0}
        pending_extra: list[str] = []

        def check_one(url: str) -> None:
            nonlocal checked, failed
            try:
                raw, source = probe_one_http(url, cookie)
                variant_urls: set[str] = set()
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, (dict, list)):
                        variant_urls = collect_variant_urls(parsed, url)
                except json.JSONDecodeError:
                    pass
                record = build_record_from_raw(
                    raw,
                    url,
                    source,
                    sorted(candidate_queries.get(url, {QUERY})),
                    variant_urls,
                )
                matched = bool(record["supercoinPercentage"] and record["supercoinPercentage"] > 50)
                with lock:
                    for variant_url in variant_urls:
                        candidate_queries.setdefault(variant_url, set()).update(candidate_queries.get(url, {QUERY}))
                        if variant_url not in seen and (not PRODUCT_LIMIT or len(candidates) < PRODUCT_LIMIT):
                            seen.add(variant_url)
                            candidates.append(variant_url)
                            if variant_url not in processed_urls:
                                pending_extra.append(variant_url)
                    store.save_product(record)
                    if matched:
                        items.append({
                            "id": record["id"],
                            "title": record["title"],
                            "url": record["url"],
                            "imageUrl": record["imageUrls"][0] if record["imageUrls"] else None,
                            "price": record["price"],
                            "coinAmount": record["coinAmount"],
                            "supercoinPercentage": record["supercoinPercentage"],
                            "bannerText": (record["evidence"] or {}).get("bannerText"),
                            "source": record["evidence"],
                            "observedAt": record["observedAt"],
                        })
                    checked += 1
                    processed_urls.add(url)
                    progress["done"] += 1
                    done_now = progress["done"]
                    if done_now % 25 == 0 or done_now == len(pending) or matched:
                        emit(
                            "product_checked",
                            current=done_now,
                            total=len(pending),
                            matched=matched,
                            offersFound=len(items),
                            productId=record["id"],
                            source=source,
                        )
                    if done_now % 50 == 0:
                        atomic_write(snapshot("running", pages_scanned, len(candidates), checked, failed, items, discovery_exhaustive, processed_urls))
            except Exception as error:
                with lock:
                    failed += 1
                    progress["done"] += 1
                    processed_urls.add(url)
                    emit("product_check_failed", current=progress["done"], total=len(pending), url=url, error=str(error)[:300])

        with ThreadPoolExecutor(max_workers=min(CHECK_WORKERS, max(len(pending), 1))) as pool:
            futures = [pool.submit(check_one, url) for url in pending]
            for future in as_completed(futures):
                future.result()

        extra = [url for url in pending_extra if url not in processed_urls]
        if extra:
            emit("parallel_variant_checks_started", pending=len(extra), workers=CHECK_WORKERS)
            pending = extra
            progress["done"] = 0
            with ThreadPoolExecutor(max_workers=min(CHECK_WORKERS, max(len(extra), 1))) as pool:
                futures = [pool.submit(check_one, url) for url in extra]
                for future in as_completed(futures):
                    future.result()

        atomic_write(snapshot("complete", pages_scanned, len(candidates), checked, failed, items, discovery_exhaustive, processed_urls))
        store.finish_scan("success", pages_scanned, len(candidates), checked, failed, len(items))
        store.scan_id = None
        emit(
            "flipkart_supercoin_watch_scan_complete",
            checked=checked,
            failed=failed,
            offersFound=len(items),
            workers=CHECK_WORKERS,
            output=str(OUTPUT),
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--watch", action="store_true", help="repeat the scan at FLIPKART_SCRAPLING_INTERVAL_SECONDS")
    parser.add_argument("--discover-only", action="store_true", help="only collect PIDs from search; skip PDP SuperCoin checks")
    args = parser.parse_args()
    while True:
        try:
            run_scan(discovery_only=True if args.discover_only else None)
        except Exception as error:
            emit("flipkart_supercoin_watch_scan_failed", error=str(error))
            if not args.watch:
                raise
        if not args.watch:
            return
        time.sleep(INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
