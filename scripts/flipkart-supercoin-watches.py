#!/usr/bin/env python3
"""Scrapling-powered, watches-only Flipkart SuperCoins collector.

Only exact "<amount> SuperCoins cashback on this product" evidence is accepted.
Cookies, headers and raw upstream bodies are never written to disk.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from math import ceil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlencode, urljoin, urlparse, urlunparse

import psycopg
from dotenv import load_dotenv
from psycopg.types.json import Jsonb
from scrapling.fetchers import StealthySession

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")

QUERY = "watches"
DEFAULT_BRANDS = (
    "Titan", "Fastrack", "Casio", "Timex", "Sonata", "Fossil", "Citizen", "Seiko",
    "Tommy Hilfiger", "Daniel Klein", "Maxima", "Giordano", "Guess", "Police", "Skagen",
    "Michael Kors", "Armani Exchange", "Emporio Armani", "Diesel", "Calvin Klein", "Roadster",
    "French Connection", "Noise", "boAt", "Fire-Boltt",
)
BRANDS = tuple(
    brand.strip() for brand in os.getenv("FLIPKART_SCRAPLING_BRANDS", ",".join(DEFAULT_BRANDS)).split(",") if brand.strip()
)
AUDIENCES = tuple(
    audience.strip().lower() for audience in os.getenv("FLIPKART_SCRAPLING_AUDIENCES", "men,women").split(",") if audience.strip()
)
SEARCH_QUERIES = tuple(f"{brand} watch for {audience}" for brand in BRANDS for audience in AUDIENCES)
COIN_PATTERN = re.compile(r"(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product", re.I)
PRICE_PATTERN = re.compile(r"₹\s*([\d,]+(?:\.\d+)?)")
OUTPUT = Path(os.getenv("FLIPKART_SCRAPLING_OUTPUT", ".dealradar/flipkart-supercoin-watches.json")).resolve()
PROFILE = Path(os.getenv("FLIPKART_SCRAPLING_PROFILE_DIR", ".scrapling/flipkart-profile")).resolve()
# Zero means no artificial limit: discovery continues until Flipkart returns a
# page with no new product URLs. Positive values remain useful for quick tests.
PAGE_LIMIT = max(0, int(os.getenv("FLIPKART_SCRAPLING_PAGES", "0")))
PRODUCT_LIMIT = max(0, int(os.getenv("FLIPKART_SCRAPLING_MAX_PRODUCTS", "0")))
DELAY_SECONDS = max(0.5, float(os.getenv("FLIPKART_SCRAPLING_DELAY_SECONDS", "1.2")))
LOGIN_WAIT_SECONDS = max(30, int(os.getenv("FLIPKART_SCRAPLING_LOGIN_WAIT_SECONDS", "300")))
INTERVAL_SECONDS = max(300, int(os.getenv("FLIPKART_SCRAPLING_INTERVAL_SECONDS", "1800")))
HEADLESS = os.getenv("FLIPKART_SCRAPLING_HEADLESS", "false").lower() == "true"
DATABASE_URL = os.getenv("DATABASE_URL")
OFFER_KEYWORDS = re.compile(r"supercoins?|cashback|coupon|discount|bank offer|additional benefits?|special price|exchange offer", re.I)
RESULT_RANGE_PATTERN = re.compile(r"Showing\s+([\d,]+)\s*[–—-]\s*([\d,]+)\s+of\s+([\d,]+)\s+results", re.I)
VARIANT_KEY_PATTERN = re.compile(r"variant|swatch|color|size", re.I)
PRODUCT_ID_PATTERN = re.compile(r"WAT[A-Z0-9]{13}")


def emit(event: str, **details: Any) -> None:
    print(json.dumps({"event": event, **details}, ensure_ascii=False), flush=True)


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
        "title": as_text(page.css("h1::text").get()) or as_text(product.get("name")) or "Flipkart watch",
        "url": url,
        "brand": brand,
        "category": as_text(product.get("category")) or QUERY,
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


def run_scan() -> None:
    PROFILE.mkdir(parents=True, exist_ok=True)
    items, processed_urls = resumable_state()
    checked = len(processed_urls)
    failed = 0
    with CatalogStore() as store, StealthySession(
        headless=HEADLESS,
        real_chrome=True,
        user_data_dir=str(PROFILE),
        record_requests=True,
        max_recorded_requests=1000,
        max_pages=1,
        google_search=False,
        locale="en-IN",
        timezone_id="Asia/Kolkata",
    ) as session:
        session.fetch("https://www.flipkart.com/", timeout=60_000, wait=1000, page_action=wait_for_login)
        candidates: list[str] = []
        seen: set[str] = set()
        candidate_queries: dict[str, set[str]] = {}
        pages_scanned = 0
        discovery_exhaustive = True
        emit("discovery_matrix_started", brands=list(BRANDS), audiences=list(AUDIENCES), queries=len(SEARCH_QUERIES))
        product_limit_reached = False
        for search_query in SEARCH_QUERIES:
            query_seen: set[str] = set()
            page_number = 1
            while PAGE_LIMIT == 0 or page_number <= PAGE_LIMIT:
                encoded_query = urlencode({"q": search_query, "page": page_number})
                page = session.fetch(f"https://www.flipkart.com/search?{encoded_query}", timeout=60_000, wait=1800)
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
                    "discovery_page_checked", query=search_query, page=page_number, candidates=len(candidates),
                    queryCandidates=len(query_seen), newQueryCandidates=new_query_candidates,
                    newGlobalCandidates=len(candidates) - before_global,
                    advertisedResults=pagination["total"] if pagination else None,
                    advertisedTotalPages=pagination["totalPages"] if pagination else None,
                    pageRange=f'{pagination["start"]}-{pagination["end"]}' if pagination else None,
                )
                if product_limit_reached:
                    break
                # Flipkart returns an empty/repeated document beyond its usable
                # window. Stop this query only; the next brand/gender query may
                # still expose thousands of additional unique PIDs.
                if new_query_candidates == 0:
                    emit("discovery_query_complete", query=search_query, pagesScanned=page_number, candidates=len(query_seen), reason="blank_or_repeated_page")
                    break
                page_number += 1
                time.sleep(DELAY_SECONDS)
            if product_limit_reached:
                discovery_exhaustive = False
                break
        emit("discovery_matrix_complete", pagesScanned=pages_scanned, uniqueCandidates=len(candidates), queriesCompleted=len(SEARCH_QUERIES) if not product_limit_reached else None)

        atomic_write(snapshot("running", pages_scanned, len(candidates), checked, failed, items, discovery_exhaustive, processed_urls))
        for index, url in enumerate(candidates, start=1):
            if url in processed_urls:
                continue
            try:
                session.network.clear()
                page = session.fetch(url, timeout=60_000, wait=2500)
                evidence = None
                endpoint = None
                variant_urls: set[str] = set()
                offer_signals: list[dict[str, Any]] = []
                seen_signals: set[tuple[str, str | None]] = set()
                for response in session.network.search(include_static=False, limit=None):
                    if "flipkart.com" not in response.url or "json" not in str(response.headers.get("content-type", "")).lower():
                        continue
                    try:
                        response_data = response.json()
                    except Exception:
                        continue
                    response_endpoint = urlunparse((*urlparse(response.url)[:3], "", "", ""))
                    variant_urls.update(collect_variant_urls(response_data, url))
                    for signal in collect_offer_signals(response_data):
                        key = (signal["text"], signal.get("jsonPath"))
                        if key not in seen_signals and len(offer_signals) < 100:
                            seen_signals.add(key)
                            offer_signals.append({**signal, "source": "api_json", "endpoint": response_endpoint})
                    if not evidence and (found := find_evidence(response_data)):
                        evidence = found
                        endpoint = response_endpoint
                body_nodes = [" ".join(str(value).split()) for value in page.css("body ::text").getall()]
                for href in page.css('a[href*="/p/"][href*="pid="]::attr(href)').getall():
                    normalized_variant = normalize_product_url(href)
                    if normalized_variant and same_product_family(url, normalized_variant):
                        variant_urls.add(normalized_variant)
                variants_added = 0
                for variant_url in variant_urls:
                    candidate_queries.setdefault(variant_url, set()).update(candidate_queries.get(url, {QUERY}))
                    if variant_url not in seen and (not PRODUCT_LIMIT or len(candidates) < PRODUCT_LIMIT):
                        seen.add(variant_url)
                        candidates.append(variant_url)
                        variants_added += 1
                if variants_added:
                    emit("product_variants_discovered", productUrl=url, variantsAdded=variants_added, queueSize=len(candidates))
                body_text = " ".join(body_nodes)
                dom_match = COIN_PATTERN.search(body_text)
                if not evidence and dom_match:
                    evidence = {"path": None, "text": dom_match.group(0), "coinAmount": int(dom_match.group(1).replace(",", ""))}
                for text in body_nodes:
                    key = (text, None)
                    if 3 <= len(text) <= 500 and OFFER_KEYWORDS.search(text) and key not in seen_signals and len(offer_signals) < 100:
                        seen_signals.add(key)
                        offer_signals.append({"text": text, "jsonPath": None, "source": "rendered_dom", "endpoint": None})
                product = json_ld_product(page)
                record = build_product_record(page, product, url, offer_signals, evidence, endpoint, sorted(candidate_queries.get(url, {QUERY})))
                store.save_product(record)
                matched = bool(record["supercoinPercentage"] and record["supercoinPercentage"] > 50)
                if matched:
                    items.append({
                        "id": record["id"], "title": record["title"], "url": record["url"],
                        "imageUrl": record["imageUrls"][0] if record["imageUrls"] else None,
                        "price": record["price"], "coinAmount": record["coinAmount"],
                        "supercoinPercentage": record["supercoinPercentage"], "bannerText": evidence["text"],
                        "source": record["evidence"], "observedAt": record["observedAt"],
                    })
                checked += 1
                processed_urls.add(url)
                emit("product_checked", current=index, total=len(candidates), matched=matched, offersFound=len(items), productId=record["id"])
            except Exception as error:
                failed += 1
                emit("product_check_failed", current=index, total=len(candidates), url=url, error=str(error))
            atomic_write(snapshot("running", pages_scanned, len(candidates), checked, failed, items, discovery_exhaustive, processed_urls))
            time.sleep(DELAY_SECONDS)
        atomic_write(snapshot("complete", pages_scanned, len(candidates), checked, failed, items, discovery_exhaustive, processed_urls))
        store.finish_scan("success", pages_scanned, len(candidates), checked, failed, len(items))
        store.scan_id = None
        emit("flipkart_supercoin_watch_scan_complete", checked=checked, failed=failed, offersFound=len(items), output=str(OUTPUT))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--watch", action="store_true", help="repeat the scan at FLIPKART_SCRAPLING_INTERVAL_SECONDS")
    args = parser.parse_args()
    while True:
        try:
            run_scan()
        except Exception as error:
            emit("flipkart_supercoin_watch_scan_failed", error=str(error))
            if not args.watch:
                raise
        if not args.watch:
            return
        time.sleep(INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
