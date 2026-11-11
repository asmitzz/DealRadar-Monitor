#!/usr/bin/env python3
"""Scan data/gold-catalogue.json for live price, stock, and ₹/g deal alerts.

Independent auto-loops (none blocks another):
  - Blinkit / Zepto / Instamart: shared QC group, every 1 minute
  - Myntra: own Start/Stop, every 1 minute
  - Flipkart: own Start/Stop, every 5 minutes
  - Amazon: own Start/Stop, every 5 minutes

Hard stop: STOP_FILE / SIGTERM ends the process.
Soft stop: .dealradar/gold-catalogue-watch.lanes.json disables a lane while
others keep running (UI per-lane Stop for Myntra / Flipkart / Amazon).
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scrapling.fetchers import StealthySession  # noqa: E402

SNAPSHOT = ROOT / ".dealradar" / "gold-catalogue-watch.json"
STOP_FILE = ROOT / ".dealradar" / "gold-catalogue-watch.stop"
LANE_CONTROL_FILE = ROOT / ".dealradar" / "gold-catalogue-watch.lanes.json"
CATALOGUE = ROOT / "data" / "gold-catalogue.json"
QC_LANES = ("blinkit", "zepto", "instamart")
INDEPENDENT_LANES = ("myntra", "flipkart", "amazon")
PROFILE = ROOT / ".scrapling" / "gold-catalogue-watch-profile"
DEFAULT_PINCODE = os.getenv("GOLD_CATALOGUE_PINCODE") or os.getenv("MULTISTORE_GOLD_PINCODE") or "412207"
DEFAULT_LOCATION = os.getenv("GOLD_CATALOGUE_LOCATION") or os.getenv("MULTISTORE_GOLD_LOCATION") or "Kharadi, Pune"
DEFAULT_MAX_RATE = float(os.getenv("GOLD_CATALOGUE_MAX_RATE") or "12000")
DEFAULT_REFERENCE_RATE = float(os.getenv("GOLD_CATALOGUE_REFERENCE_RATE") or "11000")
OTHER_WAIT_SECONDS = int(os.getenv("GOLD_CATALOGUE_OTHER_WAIT_SECONDS") or "60")
FLIPKART_WAIT_SECONDS = int(os.getenv("GOLD_CATALOGUE_FLIPKART_WAIT_SECONDS") or "300")
AMAZON_WAIT_SECONDS = int(os.getenv("GOLD_CATALOGUE_AMAZON_WAIT_SECONDS") or "300")
AMAZON_SITES = {"amazon", "amazon_in"}
FLIPKART_SITES = {"flipkart"}
QUICK_SITES = ("myntra", "blinkit", "zepto", "instamart")
LANE_NAMES = (*QUICK_SITES, "flipkart", "amazon")
SITE_KEY_MAP = {
    "flipkart": "flipkart",
    "amazon": "amazon_in",
    "amazon_in": "amazon_in",
    "myntra": "myntra",
    "blinkit": "blinkit",
    "zepto": "zepto",
    "instamart": "instamart",
}
SITE_LABELS = {
    "flipkart": "Flipkart",
    "amazon": "Amazon",
    "amazon_in": "Amazon",
    "myntra": "Myntra",
    "blinkit": "Blinkit",
    "zepto": "Zepto",
    "instamart": "Instamart",
}

stop_signal = False
state_lock = threading.Lock()
# Cap concurrent Chrome profiles — launching every site at once was killing the process.
BROWSER_SLOTS = threading.BoundedSemaphore(int(os.getenv("GOLD_CATALOGUE_BROWSER_SLOTS") or "3"))
# Release the browser after this many products so short lanes are not stuck at 0% behind Flipkart/Myntra.
BROWSER_BATCH = max(1, int(os.getenv("GOLD_CATALOGUE_BROWSER_BATCH") or "6"))
START_ORDER = ("blinkit", "zepto", "instamart", "myntra", "flipkart", "amazon")
# Published catalogue rows keyed by item id.
published_by_id: dict[str, dict[str, Any]] = {}
# In-progress rows for the current pass of each lane.
lane_live: dict[str, list[dict[str, Any]]] = {name: [] for name in LANE_NAMES}
lane_state: dict[str, dict[str, Any]] = {
    name: {
        "status": "idle",
        "message": None,
        "nextRunAt": None,
        "coverage": {"total": 0, "checked": 0, "failed": 0, "deals": 0, "inStock": 0},
        "waitSeconds": FLIPKART_WAIT_SECONDS if name == "flipkart" else AMAZON_WAIT_SECONDS if name == "amazon" else OTHER_WAIT_SECONDS,
    }
    for name in LANE_NAMES
}


def load_multistore():
    import importlib.util

    path = ROOT / "scripts" / "multistore-24k-gold.py"
    spec = importlib.util.spec_from_file_location("multistore_24k_gold", path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    sys.modules["multistore_24k_gold"] = module
    spec.loader.exec_module(module)
    return module


multi = load_multistore()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def emit(event: str, **payload: Any) -> None:
    print(json.dumps({"event": event, **payload}, ensure_ascii=False), flush=True)


def default_lane_controls() -> dict[str, bool]:
    return {name: False for name in LANE_NAMES}


def read_lane_controls() -> dict[str, bool]:
    controls = default_lane_controls()
    if not LANE_CONTROL_FILE.exists():
        return controls
    try:
        payload = json.loads(LANE_CONTROL_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return controls
    enabled = payload.get("enabled") if isinstance(payload, dict) else None
    if not isinstance(enabled, dict):
        enabled = payload if isinstance(payload, dict) else {}
    for name in LANE_NAMES:
        if name in enabled:
            controls[name] = bool(enabled[name])
    return controls


def write_lane_controls(controls: dict[str, bool]) -> None:
    normalized = {name: bool(controls.get(name, False)) for name in LANE_NAMES}
    atomic_write(LANE_CONTROL_FILE, {"enabled": normalized, "updatedAt": now_iso()})


def lane_enabled(lane: str) -> bool:
    return bool(read_lane_controls().get(lane, False))


def global_stop() -> bool:
    return stop_signal or STOP_FILE.exists()


def should_stop(lane: str | None = None) -> bool:
    if global_stop():
        return True
    if lane is not None and not lane_enabled(lane):
        return True
    return False


def atomic_write(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    temporary.replace(path)


def is_amazon_site(site: str) -> bool:
    return site in AMAZON_SITES


def is_flipkart_site(site: str) -> bool:
    return site in FLIPKART_SITES


def lane_for_site(site: str) -> str:
    if is_amazon_site(site):
        return "amazon"
    if is_flipkart_site(site):
        return "flipkart"
    if site in QUICK_SITES:
        return site
    return site


def coverage_from_items(items: list[dict[str, Any]], total: int) -> dict[str, int]:
    return {
        "total": total,
        "checked": len(items),
        "failed": sum(1 for item in items if item.get("failed")),
        "deals": sum(1 for item in items if item.get("isDeal")),
        "inStock": sum(1 for item in items if item.get("stockStatus") == "in_stock"),
    }


def default_settings() -> dict[str, float]:
    existing = read_snapshot_file()
    settings = existing.get("settings") if isinstance(existing.get("settings"), dict) else {}
    max_rate = settings.get("maxRatePerGram")
    reference = settings.get("referenceRatePerGram")
    return {
        "maxRatePerGram": float(max_rate) if isinstance(max_rate, (int, float)) else DEFAULT_MAX_RATE,
        "referenceRatePerGram": float(reference) if isinstance(reference, (int, float)) else DEFAULT_REFERENCE_RATE,
    }


def read_snapshot_file() -> dict[str, Any]:
    try:
        return json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    except Exception:
        return {}


def seed_published_from_disk() -> None:
    global published_by_id
    existing = read_snapshot_file()
    items = existing.get("publishedItems") or existing.get("items") or []
    if isinstance(items, list):
        published_by_id = {str(item.get("id")): item for item in items if isinstance(item, dict) and item.get("id")}


def overall_status() -> str:
    statuses = {meta.get("status") for meta in lane_state.values()}
    if "running" in statuses:
        return "running"
    if "waiting" in statuses:
        return "waiting"
    if statuses and statuses <= {"failed"}:
        return "failed"
    if statuses and statuses <= {"complete", "idle"}:
        return "complete" if "complete" in statuses or published_by_id else "not_started"
    return "complete"


def persist(settings: dict[str, float], message: str | None = None) -> None:
    published = list(published_by_id.values())
    published_coverage = coverage_from_items(published, len(published))
    live_items = [item for name in LANE_NAMES for item in lane_live[name]]
    status = overall_status()
    active = status in {"running", "waiting"}
    lanes_payload = {
        name: {
            "status": meta["status"],
            "message": meta.get("message"),
            "nextRunAt": meta.get("nextRunAt"),
            "coverage": meta.get("coverage"),
            "waitSeconds": meta.get("waitSeconds"),
            "items": lane_live[name] if meta["status"] == "running" else [],
        }
        for name, meta in lane_state.items()
    }
    next_runs = [meta.get("nextRunAt") for meta in lane_state.values() if meta.get("status") == "waiting" and meta.get("nextRunAt")]
    controls = read_lane_controls()
    payload = {
        "status": status if status != "not_started" else ("complete" if published else "not_started"),
        "checkedAt": now_iso(),
        "sourceFile": "data/gold-catalogue.json",
        "pincode": DEFAULT_PINCODE,
        "location": DEFAULT_LOCATION,
        "settings": settings,
        "message": message,
        "coverage": published_coverage,
        "items": published,
        "publishedItems": published,
        "publishedCoverage": published_coverage,
        "lanes": lanes_payload,
        "controls": {"enabled": controls},
        "live": None
        if not active
        else {
            "status": status,
            "checkedAt": now_iso(),
            "message": message,
            "nextRunAt": min(next_runs) if next_runs else None,
            "coverage": coverage_from_items(live_items, sum(int((meta.get("coverage") or {}).get("total") or 0) for meta in lane_state.values())),
            "items": live_items,
            "lanes": lanes_payload,
        },
    }
    atomic_write(SNAPSHOT, payload)


def set_lane(
    lane: str,
    settings: dict[str, float],
    *,
    status: str,
    live_items: list[dict[str, Any]] | None = None,
    total: int | None = None,
    message: str | None = None,
    next_run_at: str | None = None,
    publish: bool = False,
) -> None:
    with state_lock:
        if live_items is not None:
            lane_live[lane] = list(live_items)
        items = lane_live[lane]
        coverage_total = total if total is not None else int((lane_state[lane].get("coverage") or {}).get("total") or len(items))
        lane_state[lane] = {
            **lane_state[lane],
            "status": status,
            "message": message,
            "nextRunAt": next_run_at,
            "coverage": coverage_from_items(items, coverage_total),
        }
        if publish:
            for item in items:
                published_by_id[str(item["id"])] = item
            lane_state[lane]["coverage"] = coverage_from_items(items, coverage_total)
            lane_live[lane] = []
        persist(settings, message=message)


def catalogue_products(brand: str | None, limit: int | None) -> list[dict[str, Any]]:
    payload = json.loads(CATALOGUE.read_text(encoding="utf-8"))
    products = payload.get("products") or []
    rows: list[dict[str, Any]] = []
    for product in products:
        if not isinstance(product, dict):
            continue
        if brand and str(product.get("brand") or "").casefold() != brand.casefold():
            continue
        site = str(product.get("site") or "")
        if site not in SITE_KEY_MAP:
            continue
        url = product.get("url")
        if not isinstance(url, str) or not url.startswith("http"):
            continue
        rows.append(product)
    if limit is not None and limit > 0:
        rows = rows[:limit]
    return rows


def normalize_stock(value: Any) -> str:
    text = str(value or "")
    try:
        normalized = multi.normalize_stock_status(text, text or "unknown")
        if normalized:
            text = str(normalized)
    except Exception:
        pass
    lowered = text.casefold().replace("schema.org/", "")
    if "outofstock" in lowered or "out_of_stock" in lowered or "sold out" in lowered:
        return "out_of_stock"
    if "instock" in lowered or "in_stock" in lowered:
        return "in_stock"
    if text in {"listed", "unknown"}:
        return text
    return text or "unknown"


def build_item(
    product: dict[str, Any],
    enriched: dict[str, Any] | None,
    settings: dict[str, float],
    failed: bool,
    error: str | None = None,
    coupon_offers: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    title = str((enriched or product).get("title") or product.get("title") or "")
    price = (enriched or {}).get("price")
    if not isinstance(price, (int, float)) or price <= 0:
        price = product.get("price") if isinstance(product.get("price"), (int, float)) else None
    weight = product.get("weightGrams")
    if not isinstance(weight, (int, float)) or weight <= 0:
        weight = multi.gold_weight(title, title)
    mrp = (enriched or {}).get("mrp")
    if not isinstance(mrp, (int, float)):
        mrp = None
    coupon = None
    if isinstance(enriched, dict) and isinstance(enriched.get("bestCoupon"), dict):
        coupon = enriched.get("bestCoupon")
    elif isinstance(price, (int, float)) and coupon_offers:
        coupon = multi.best_instamart_coupon(coupon_offers, float(price))
    elif isinstance(enriched, dict) and isinstance(price, (int, float)):
        coupon = multi.best_instamart_coupon(list(enriched.get("offers") or []), float(price))
    payable = coupon.get("price") if isinstance(coupon, dict) and isinstance(coupon.get("price"), (int, float)) else price
    weight = multi.sanitize_gold_weight(
        weight if isinstance(weight, (int, float)) else None,
        payable if isinstance(payable, (int, float)) else price if isinstance(price, (int, float)) else None,
    )
    rate = round(payable / weight, 2) if isinstance(payable, (int, float)) and isinstance(weight, (int, float)) and weight > 0 else None
    stock = normalize_stock((enriched or {}).get("stockStatus") or "unknown")
    if stock not in {"in_stock", "out_of_stock", "listed", "unknown"}:
        stock = "in_stock" if "in" in stock.casefold() and "out" not in stock.casefold() else stock
    site = str(product.get("site"))
    image = None
    if enriched:
        image = enriched.get("imageUrl") or (enriched.get("imageUrls") or [None])[0]
    if not image:
        image = product.get("imageUrl") or product.get("image")
    if not image:
        prior = published_by_id.get(f"{site}:{product.get('id')}")
        if isinstance(prior, dict):
            image = prior.get("image")
    image = multi.normalize_image_url(image)
    discount_pct = None
    if isinstance(price, (int, float)) and isinstance(mrp, (int, float)) and mrp > price:
        discount_pct = round((mrp - price) / mrp * 100, 1)
    return {
        "id": f"{site}:{product.get('id')}",
        "productId": str(product.get("id")),
        "site": site,
        "siteLabel": SITE_LABELS.get(site, site),
        "title": title,
        "brand": product.get("brand"),
        "url": product.get("url"),
        "image": image,
        "price": price,
        "mrp": mrp,
        "discountPct": discount_pct,
        "weightGrams": weight,
        "ratePerGram": rate,
        "purity": product.get("purity") or "24K",
        "stockStatus": stock,
        "deliveryStatus": ((enriched or {}).get("delivery") or {}).get("status") if enriched else None,
        "coupon": coupon,
        "payablePrice": payable,
        "isDeal": bool(rate is not None and rate <= settings["maxRatePerGram"]),
        "failed": failed,
        "error": error,
        "observedAt": now_iso(),
        "detailChecked": bool(enriched and enriched.get("detailCheckedAt")),
    }


def scan_site_products(
    lane: str,
    catalogue_site: str,
    site_products: list[dict[str, Any]],
    settings: dict[str, float],
    headless: bool,
    delay: float,
    total: int,
    live_items: list[dict[str, Any]],
    lock: threading.Lock,
) -> None:
    site_key = SITE_KEY_MAP[catalogue_site]
    site = multi.SITES[site_key]
    site_profile = PROFILE / ("instamart-v2" if site_key == "instamart" else site_key)
    site_profile.mkdir(parents=True, exist_ok=True)
    emit("gold_catalogue_watch_site_start", lane=lane, site=catalogue_site, total=len(site_products))
    pending = list(site_products)
    while pending and not should_stop(lane):
        batch = pending[:BROWSER_BATCH]
        pending = pending[BROWSER_BATCH:]
        with lock:
            set_lane(
                lane,
                settings,
                status="running",
                live_items=live_items,
                total=total,
                message=f"{lane}: waiting for a browser ({len(live_items)} of {total})",
            )
        BROWSER_SLOTS.acquire()
        try:
            try:
                with StealthySession(
                    headless=headless,
                    real_chrome=True,
                    user_data_dir=str(site_profile),
                    record_requests=True,
                    max_recorded_requests=200,
                    max_pages=1,
                    google_search=False,
                    locale="en-IN",
                    timezone_id="Asia/Kolkata",
                ) as session:
                    if site_key == "instamart":
                        session.fetch(
                            f"{site.origin}/instamart",
                            timeout=60_000,
                            wait=4_000,
                            page_action=multi.authenticated_location_action(site, DEFAULT_PINCODE, DEFAULT_LOCATION, headless),
                        )
                    # Instamart gold coupons are usually store-wide; reuse the first
                    # cart-validated coupon set across the rest of this browser batch.
                    instamart_coupon_offers: list[dict[str, Any]] = []
                    for product in batch:
                        if should_stop(lane):
                            break
                        prior = published_by_id.get(f"{catalogue_site}:{product.get('id')}")
                        prior_image = multi.normalize_image_url((prior or {}).get("image") if isinstance(prior, dict) else None)
                        item = {
                            "id": product.get("id"),
                            "site": site_key,
                            "siteLabel": site.label,
                            "title": product.get("title"),
                            "url": product.get("url"),
                            "price": product.get("price"),
                            "brand": product.get("brand"),
                            "purity": product.get("purity"),
                            "stockStatus": "listed",
                            "imageUrl": prior_image or multi.normalize_image_url(product.get("imageUrl") or product.get("image")),
                        }
                        try:
                            enriched = multi.enrich_product(session, site, item, DEFAULT_PINCODE, DEFAULT_LOCATION, headless)
                            if site_key == "instamart":
                                fresh = [
                                    offer for offer in (enriched.get("offers") or [])
                                    if isinstance(offer, dict) and offer.get("type") == "cart_coupon" and offer.get("code")
                                ]
                                if fresh:
                                    instamart_coupon_offers = fresh
                            row = build_item(
                                product,
                                enriched,
                                settings,
                                failed=False,
                                coupon_offers=instamart_coupon_offers if site_key == "instamart" else None,
                            )
                            emit(
                                "gold_catalogue_watch_checked",
                                lane=lane,
                                site=catalogue_site,
                                id=product.get("id"),
                                price=row.get("price"),
                                ratePerGram=row.get("ratePerGram"),
                                stock=row.get("stockStatus"),
                                isDeal=row.get("isDeal"),
                                coupon=((row.get("coupon") or {}).get("code") if isinstance(row.get("coupon"), dict) else None),
                            )
                        except Exception as error:
                            row = build_item(product, None, settings, failed=True, error=str(error)[:500])
                            emit("gold_catalogue_watch_failed", lane=lane, site=catalogue_site, id=product.get("id"), error=str(error))
                        with lock:
                            live_items.append(row)
                            published_by_id[str(row["id"])] = row
                            set_lane(lane, settings, status="running", live_items=live_items, total=total, message=f"{lane}: checked {len(live_items)} of {total}")
                        time.sleep(delay)
            except Exception as error:
                emit("gold_catalogue_watch_site_failed", lane=lane, site=catalogue_site, error=str(error))
                with lock:
                    seen = {(item.get("site"), item.get("productId")) for item in live_items}
                    for product in batch:
                        key = (catalogue_site, str(product.get("id")))
                        if key in seen:
                            continue
                        row = build_item(product, None, settings, failed=True, error=str(error)[:500])
                        live_items.append(row)
                        published_by_id[str(row["id"])] = row
                    set_lane(lane, settings, status="running", live_items=live_items, total=total, message=f"{lane}: checked {len(live_items)} of {total}")
        finally:
            BROWSER_SLOTS.release()
    emit("gold_catalogue_watch_site_done", lane=lane, site=catalogue_site, checked=len(site_products))


def scan_parallel_lane(lane: str, products: list[dict[str, Any]], settings: dict[str, float], headless: bool, delay: float, message: str) -> None:
    by_site: dict[str, list[dict[str, Any]]] = {}
    for product in products:
        by_site.setdefault(str(product["site"]), []).append(product)
    total = len(products)
    live_items: list[dict[str, Any]] = []
    lock = threading.Lock()
    set_lane(lane, settings, status="running", live_items=live_items, total=total, message=message, next_run_at=None)
    if not by_site:
        set_lane(lane, settings, status="complete", live_items=[], total=0, message=None, publish=True)
        return
    # Keep headroom for Flipkart/Amazon browser slots (global cap is 3).
    workers = max(1, min(2, len(by_site)))
    emit("gold_catalogue_watch_parallel", lane=lane, sites=sorted(by_site), workers=workers)
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix=f"gold-{lane}") as pool:
        futures = [
            pool.submit(scan_site_products, lane, site, rows, settings, headless, delay, total, live_items, lock)
            for site, rows in by_site.items()
        ]
        for future in as_completed(futures):
            try:
                future.result()
            except Exception as error:
                emit("gold_catalogue_watch_worker_failed", lane=lane, error=str(error))
    if should_stop(lane):
        set_lane(lane, settings, status="failed", live_items=live_items, total=total, message=f"{lane} scan stopped.", publish=True)
        return
    set_lane(lane, settings, status="complete", live_items=live_items, total=total, message=None, publish=True)


def scan_sync_lane(lane: str, products: list[dict[str, Any]], settings: dict[str, float], headless: bool, delay: float, message: str) -> None:
    by_site: dict[str, list[dict[str, Any]]] = {}
    for product in products:
        by_site.setdefault(str(product["site"]), []).append(product)
    total = len(products)
    live_items: list[dict[str, Any]] = []
    lock = threading.Lock()
    set_lane(lane, settings, status="running", live_items=live_items, total=total, message=message, next_run_at=None)
    if not by_site:
        set_lane(lane, settings, status="complete", live_items=[], total=0, message=None, publish=True)
        return
    for site, rows in by_site.items():
        if should_stop(lane):
            break
        scan_site_products(lane, site, rows, settings, headless, delay, total, live_items, lock)
    if should_stop(lane):
        set_lane(lane, settings, status="failed", live_items=live_items, total=total, message=f"{lane} scan stopped.", publish=True)
        return
    set_lane(lane, settings, status="complete", live_items=live_items, total=total, message=None, publish=True)


def wait_lane(lane: str, settings: dict[str, float], seconds: int) -> bool:
    label = SITE_LABELS.get(lane, lane.title())
    minutes = max(1, seconds // 60)
    next_run_at = datetime.fromtimestamp(time.time() + seconds, timezone.utc).isoformat()
    set_lane(
        lane,
        settings,
        status="waiting",
        live_items=[],
        message=f"{label}: next scan in {minutes} min.",
        next_run_at=next_run_at,
    )
    deadline = time.time() + seconds
    while time.time() < deadline:
        if should_stop(lane):
            return True
        time.sleep(min(1.0, deadline - time.time()))
    return should_stop(lane)


def park_lane(lane: str, settings: dict[str, float], label: str) -> bool:
    """Idle until this lane is re-enabled. True = process should exit."""
    set_lane(
        lane,
        settings,
        status="idle",
        live_items=[],
        message=f"{label} stopped. Press Scan to start again.",
        next_run_at=None,
    )
    while not lane_enabled(lane):
        if global_stop():
            return True
        time.sleep(1.0)
    return global_stop()


def lane_loop(
    lane: str,
    products: list[dict[str, Any]],
    settings: dict[str, float],
    headless: bool,
    delay: float,
    wait_seconds: int,
    once: bool,
) -> None:
    label = SITE_LABELS.get(lane, lane.title())

    def scanner() -> None:
        scan_sync_lane(lane, products, settings, headless, delay, f"Scanning {label}…")

    while True:
        if global_stop():
            return
        if not lane_enabled(lane):
            if park_lane(lane, settings, label):
                return
            continue
        emit("gold_catalogue_watch_lane_pass_start", lane=lane, total=len(products), waitSeconds=wait_seconds)
        scanner()
        if once:
            return
        if global_stop():
            return
        if not lane_enabled(lane):
            if park_lane(lane, settings, label):
                return
            continue
        if wait_lane(lane, settings, wait_seconds):
            if global_stop():
                return
            if park_lane(lane, settings, label):
                return
            continue


def mark_stopped(settings: dict[str, float], lanes: list[str] | None = None) -> None:
    targets = set(lanes or LANE_NAMES)
    with state_lock:
        for lane in lane_state:
            if lane not in targets:
                continue
            if lane_state[lane]["status"] in {"running", "waiting"}:
                lane_state[lane]["status"] = "idle"
                lane_state[lane]["message"] = "Stopped."
                lane_state[lane]["nextRunAt"] = None
                lane_live[lane] = []
        persist(settings, message="Lane stop applied." if lanes else "Scan stopped. Automatic scanning is off.")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Watch gold catalogue prices and stock")
    parser.add_argument("--limit", type=int, default=0, help="Max products per lane (0 = all)")
    parser.add_argument("--brand", type=str, default="", help="Only scan this brand")
    parser.add_argument(
        "--lanes",
        type=str,
        default="",
        help="Comma-separated lanes to enable (default: keep/control-file or all)",
    )
    parser.add_argument("--once", action="store_true", help="Run one pass per lane without auto-repeat")
    parser.add_argument("--delay", type=float, default=float(os.getenv("GOLD_CATALOGUE_DELAY_SECONDS") or "0.8"))
    parser.add_argument("--headed", action="store_true")
    return parser.parse_args()


def main() -> int:
    global stop_signal

    def handle_signal(*_args: Any) -> None:
        global stop_signal
        stop_signal = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    args = parse_args()
    if STOP_FILE.exists():
        STOP_FILE.unlink()
    requested = [part.strip().lower() for part in str(args.lanes or "").split(",") if part.strip()]
    requested = [name for name in requested if name in LANE_NAMES]
    if requested:
        controls = default_lane_controls()
        for name in requested:
            controls[name] = True
        write_lane_controls(controls)
    elif not LANE_CONTROL_FILE.exists() or not any(read_lane_controls().values()):
        # CLI / empty control file: enable every lane that has products.
        write_lane_controls({name: True for name in LANE_NAMES})

    settings = default_settings()
    seed_published_from_disk()
    products = catalogue_products(args.brand or None, None)
    by_lane: dict[str, list[dict[str, Any]]] = {name: [] for name in LANE_NAMES}
    for product in products:
        lane = lane_for_site(str(product.get("site")))
        if lane in by_lane:
            by_lane[lane].append(product)
    if args.limit and args.limit > 0:
        by_lane = {name: rows[: args.limit] for name, rows in by_lane.items()}
    if not any(by_lane.values()):
        set_lane("myntra", settings, status="failed", live_items=[], total=0, message="No catalogue products matched.")
        emit("gold_catalogue_watch_empty")
        return 1

    emit(
        "gold_catalogue_watch_start",
        lanes={name: len(rows) for name, rows in by_lane.items()},
        enabled=read_lane_controls(),
        quickWaitSeconds=OTHER_WAIT_SECONDS,
        flipkartWaitSeconds=FLIPKART_WAIT_SECONDS,
        amazonWaitSeconds=AMAZON_WAIT_SECONDS,
        once=args.once,
        settings=settings,
    )
    threads: list[threading.Thread] = []
    ordered = [name for name in START_ORDER if by_lane.get(name)]
    ordered.extend(name for name in by_lane if name not in ordered and by_lane[name])
    for lane in ordered:
        rows = by_lane[lane]
        wait_seconds = int(lane_state[lane]["waitSeconds"])
        threads.append(
            threading.Thread(
                target=lane_loop,
                name=f"gold-{lane}-loop",
                args=(lane, rows, settings, not args.headed, max(0.2, args.delay), wait_seconds, args.once),
                daemon=True,
            )
        )
    for index, thread in enumerate(threads):
        thread.start()
        if index + 1 < len(threads):
            time.sleep(0.4)
    for thread in threads:
        thread.join()
    if global_stop():
        mark_stopped(settings)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
