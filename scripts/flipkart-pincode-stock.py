#!/usr/bin/env python3
"""List pincodes where a Flipkart product can actually be delivered.

Two separate channels — do not mix their signals:

1. Flipkart (sellers API)
   - product-sellers for the pin (optional lat/long)
   - deliverable only when sellers returns a serviceable listing
   - sellers empty / NO_SERVICEABLE → Flipkart miss (may still be Minutes)

2. Flipkart Minutes (QuickCommerceMap store pin + area)
   - places file: data/flipkart-minutes-qcm-places.json
   - Flipkart public address-suggestion APIs are gone (HTTP 410), so accuracy
     comes from:
       a) seeded Google/ArcGIS coords + Google Maps URL on each area
       b) Flipkart-verified coords written after a real Minutes hit
          (data/flipkart-minutes-flipkart-verified.json) — preferred next run
   - for each area: location/update(pin + address + lat/lng) → page/fetch
   - soft-miss pins get one quiet accuracy retry (SELECT_LOCATION flake)
   - Minutes when Buy now / Buy at is present AND delivery is same-day
     within 2 hours (e.g. "Delivery in 45 mins", "Faster delivery by … Today")
   - every hit includes mapsUrl so the user can open the exact pin in Google Maps

Transport: httpx.AsyncClient with connection pooling, bounded asyncio
concurrency, and one persistent cookie session per concurrent worker
(Flipkart sellers + Minutes warm → location/update → page/fetch). On HTTP 429
the scanner pauses every worker using Retry-After (no IP rotation to bypass
rate limits); resume adds per-worker jitter so they don't all restart together.

Optional static egress proxy (not rotated on 429):

  FLIPKART_HTTP_PROXIES=http://user:pass@host:port
  FLIPKART_HTTP_PROXIES_FILE=.dealradar/flipkart-proxies.txt

No result caching — every pin check is fresh against Flipkart.
Verified coords are durable location truth (not scan-result cache).
Cookies / raw bodies are never written to disk.

Seed precise coords (optional Google key):

  GOOGLE_MAPS_API_KEY=… python3 scripts/seed-qcm-google-coords.py
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

try:
    import fcntl
except ImportError:  # pragma: no cover — non-POSIX
    fcntl = None  # type: ignore[assignment]

import httpx

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PLACES = ROOT / "data" / "india-city-pincodes.json"
DEFAULT_CENTROIDS = ROOT / "data" / "india-city-centroids.json"
DEFAULT_ALL_INDIA_PINS = ROOT / "data" / "india-all-pincodes.csv"
# Metro + Tier C allowlist (scan cities) expanded to all matching pins from all-India CSV.
DEFAULT_BANNER_PROBE_PINS = ROOT / "data" / "banner-probe-pincodes.csv"
DEFAULT_BANNER_PROBE_CITIES = ROOT / "data" / "manual-supercoin-scan-city-pincodes.json"
DEFAULT_OUTPUT = ROOT / ".dealradar" / "flipkart-pincode-stock.json"
DEFAULT_PROXIES_FILE = ROOT / ".dealradar" / "flipkart-proxies.txt"
# Per-pin hit stats for adaptive scan order (FLIPKART_PIN_STATS=0 disables).
DEFAULT_PIN_STATS = ROOT / ".dealradar" / "flipkart-pin-hits.json"
PIN_STATS_HALF_LIFE_DAYS = 7.0
VERIFIED_COORDS_PATH = ROOT / "data" / "flipkart-minutes-flipkart-verified.json"
# Pins that get a free accuracy re-check after SELECT_LOCATION / bind flake.
PRIORITY_RETRY_PINS = {"560076", "560078", "560068", "560029", "560095", "560113"}
SELLERS_URL = "https://www.flipkart.com/api/3/page/dynamic/product-sellers"
SERVICEABILITY_URL = "https://www.flipkart.com/api/3/product/serviceability"
# 1.rome returns 406 for location/update; www keeps the session pin sticky.
LOCATION_UPDATE_URL = "https://www.flipkart.com/api/4/location/update"
PAGE_FETCH_URL = "https://www.flipkart.com/api/4/page/fetch"
ARCGIS_GEOCODE_URL = (
    "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/"
    "findAddressCandidates"
)
OPEN_METEO_URL = "https://geocoding-api.open-meteo.com/v1/search"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
_NOMINATIM_LOCK = threading.Lock()
_NOMINATIM_NEXT = 0.0
NOMINATIM_MIN_INTERVAL = 1.05
# Reject geocode hits farther than this from the city bias (degrees ≈ km/111).
_GEOCODE_MAX_BIAS_KM = 45.0
_PROXY_LOCK = threading.Lock()
_PROXY_POOL: "ProxyPool | None" = None
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MARKET_FLIPKART = "FLIPKART"
MARKET_MINUTES = "HYPERLOCAL"


class ProxyPool:
    """Optional static proxy list (first URL used as shared egress — never rotated on 429)."""

    def __init__(self, proxies: list[str]):
        seen: set[str] = set()
        unique: list[str] = []
        for proxy in proxies:
            value = proxy.strip()
            if not value or value in seen:
                continue
            seen.add(value)
            unique.append(value)
        self._proxies = unique
        self._index = 0
        self._lock = threading.Lock()

    def __bool__(self) -> bool:
        return bool(self._proxies)

    def __len__(self) -> int:
        return len(self._proxies)

    def next(self) -> str | None:
        if not self._proxies:
            return None
        with self._lock:
            proxy = self._proxies[self._index % len(self._proxies)]
            self._index += 1
            return proxy


def _normalize_proxy_url(value: str) -> str | None:
    raw = value.strip()
    if not raw or raw.startswith("#"):
        return None
    if "://" not in raw:
        raw = "http://" + raw
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https", "socks4", "socks5"} or not parsed.hostname:
        return None
    return raw


def load_proxy_list(
    env_value: str | None = None,
    file_path: str | Path | None = None,
) -> list[str]:
    """Load proxy URLs from env (comma/newline separated) and/or a file."""
    found: list[str] = []
    seen: set[str] = set()

    def add(raw: str) -> None:
        proxy = _normalize_proxy_url(raw)
        if not proxy or proxy in seen:
            return
        seen.add(proxy)
        found.append(proxy)

    text = env_value if env_value is not None else os.environ.get("FLIPKART_HTTP_PROXIES", "")
    for part in re.split(r"[\s,;]+", text):
        add(part)

    path_value = file_path if file_path is not None else os.environ.get("FLIPKART_HTTP_PROXIES_FILE", "")
    path = Path(path_value) if path_value else DEFAULT_PROXIES_FILE
    if path_value or path.exists():
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                add(line)
        except OSError:
            pass
    return found


def get_proxy_pool(force_reload: bool = False) -> ProxyPool:
    global _PROXY_POOL
    with _PROXY_LOCK:
        if _PROXY_POOL is None or force_reload:
            _PROXY_POOL = ProxyPool(load_proxy_list())
        return _PROXY_POOL


def optional_proxy_url() -> str | None:
    """Single static proxy for all clients. Never rotated to dodge 429s."""
    pool = get_proxy_pool()
    return pool.next() if pool else None


def parse_retry_after(value: str | None) -> float | None:
    """Seconds to wait from a Retry-After header (delay-seconds or HTTP-date)."""
    if not value:
        return None
    text = value.strip()
    if not text:
        return None
    if text.isdigit():
        return float(text)
    try:
        when = parsedate_to_datetime(text)
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        return max(0.0, (when - datetime.now(timezone.utc)).total_seconds())
    except (TypeError, ValueError, IndexError, OverflowError):
        return None


def rate_jitter_max() -> float:
    """Max extra seconds of random jitter on 429 resume (FLIPKART_429_JITTER_MAX, default 2.0)."""
    raw = (os.environ.get("FLIPKART_429_JITTER_MAX") or "").strip()
    try:
        return max(0.0, float(raw)) if raw else 2.0
    except ValueError:
        return 2.0


def jittered_delay(base: float, jitter_max: float, rng: random.Random | None = None) -> float:
    """base + uniform(0, jitter_max) — never shorter than the server-asked delay."""
    if jitter_max <= 0:
        return base
    return base + (rng or random).uniform(0.0, jitter_max)


class RateGate:
    """Global pause shared by all async workers when Flipkart returns 429."""

    def __init__(self, jitter_max: float | None = None) -> None:
        self._lock = asyncio.Lock()
        self._pause_until = 0.0
        self.trips = 0
        self.jitter_max = rate_jitter_max() if jitter_max is None else max(0.0, jitter_max)

    async def wait(self) -> None:
        paused = False
        while True:
            async with self._lock:
                delay = self._pause_until - time.monotonic()
            if delay <= 0:
                break
            paused = True
            print(f"rate-limited — pausing {delay:.1f}s (Retry-After)", file=sys.stderr, flush=True)
            await asyncio.sleep(delay)
        if paused and self.jitter_max > 0:
            # Per-worker stagger only (trip() keeps the shared pause exact so
            # tail latency stays Retry-After + jitter_max, not 2×).
            await asyncio.sleep(random.uniform(0.0, self.jitter_max))

    async def trip(self, retry_after: float | None, attempt: int = 0) -> None:
        # Missing Retry-After → short backoff; never rotate egress to bypass.
        # Shared pause uses the exact delay; resume jitter lives in wait().
        fallback = min(12.0, 2.0 * (2 ** max(0, attempt)))
        delay = fallback if retry_after is None else max(0.5, min(float(retry_after), 30.0))
        async with self._lock:
            self._pause_until = max(self._pause_until, time.monotonic() + delay)
            self.trips += 1


def _valid_pid(value: str | None) -> str | None:
    if not value:
        return None
    pid = value.strip().upper()
    if len(pid) == 16 and pid.isalnum():
        return pid
    raise ValueError(f"pid {value!r} is not a 16-character Flipkart product id")


def _product_page_url(parsed) -> str | None:
    """Canonical PDP URL. Keep pid/lid — Flipkart’s thin path-only HTML has no buy-box seller."""
    host = (parsed.hostname or "").lower().removeprefix("www.")
    if host != "flipkart.com" or not re.search(r"/p/itm[a-z0-9]+", parsed.path or "", re.I):
        return None
    query = parse_qs(parsed.query)
    pid = _valid_pid((query.get("pid") or [None])[0])
    lid = (query.get("lid") or [None])[0]
    if lid:
        lid = lid.strip() or None
    params: list[str] = []
    if pid:
        params.append(f"pid={pid}")
    if lid:
        params.append(f"lid={lid}")
    base = f"https://www.flipkart.com{parsed.path}"
    return f"{base}?{'&'.join(params)}" if params else base


def product_page_url_for_seller_lock(target: dict[str, str | None]) -> str | None:
    """Buy-box PDP for SuperCoins banner + Fulfilled-by.

    Pid only — drop sticky affiliate lids. ExtraPe lids often point at an OOS
    listing while the live buy-box has the yellow banner + stock under another seller.
    """
    pid = target.get("pid")
    raw = target.get("url")
    use_pid = _valid_pid(pid)
    if raw:
        parsed = urlparse(str(raw))
        query = parse_qs(parsed.query)
        use_pid = use_pid or _valid_pid((query.get("pid") or [None])[0])
        path = parsed.path or ""
        if use_pid and re.search(r"/p/itm[a-z0-9]+", path, re.I):
            return f"https://www.flipkart.com{path}?pid={use_pid}"
        if use_pid:
            return f"https://www.flipkart.com/a/p/itm{str(use_pid).lower()}?pid={use_pid}"
        return str(raw)
    if use_pid:
        return f"https://www.flipkart.com/a/p/itm{str(use_pid).lower()}?pid={use_pid}"
    return None


def parse_flipkart_target(value: str) -> dict[str, str | None]:
    text = value.strip()
    if len(text) == 16 and text.isalnum() and text.upper() == text:
        return {"pid": text, "lid": None, "url": None}
    parsed = urlparse(text)
    query = parse_qs(parsed.query)
    lid = (query.get("lid") or [None])[0]
    if lid:
        lid = lid.strip()
    pid = _valid_pid((query.get("pid") or [None])[0])
    page = _product_page_url(parsed)
    if not pid and not page:
        raise ValueError("Flipkart URL is missing a pid query parameter")
    return {"pid": pid, "lid": lid, "url": page or text}


def pid_from_product_html(html: str) -> str | None:
    sellers = re.findall(r"/sellers\?pid=([A-Z0-9]{16})", html)
    if sellers:
        return sellers[0]
    paired = re.findall(r"LST([A-Z0-9]{16})[A-Z0-9]{0,12}&(?:amp;)?pid=\1", html)
    if paired:
        return paired[0]
    explicit = list(dict.fromkeys(re.findall(r'"pid"\s*:\s*"([A-Z0-9]{16})"', html)))
    if len(explicit) == 1:
        return explicit[0]
    return None


def normalize_seller_name(value: str | None) -> str:
    return re.sub(r"\s+", "", (value or "")).casefold()


def clean_product_page_seller(raw: str | None) -> str | None:
    if not raw:
        return None
    name = (
        raw.replace("&amp;", "&")
        .replace("\u00a0", " ")
        .strip()
    )
    name = re.sub(r"\s+", " ", name)
    # page/fetch often glues "Fulfilled by SELLER by Today, …" into one capture.
    name = re.split(r"\s+by\s+(?:\d|Today|Tomorrow|Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b", name, maxsplit=1, flags=re.I)[0].strip()
    if len(name) < 2 or len(name) > 80:
        return None
    if re.fullmatch(r"(see other sellers|about seller|seller|flipkart|supercoins?)", name, re.I):
        return None
    return name


def read_product_page_seller(html: str) -> str | None:
    """Buy-box / Fulfilled-by seller on the PDP — used to lock Flipkart pin hits."""
    patterns = (
        r"Fulfilled by\s+([^<\"\\]{2,80}?)"
        r"(?=\s+by\s+(?:\d|Today|Tomorrow)|[<\"]|\\n|$)",
        r'"sellerName"\s*:\s*"([^"]+)"',
        r'"sellerDisplayName"\s*:\s*"([^"]+)"',
        r"Sold by\s+([^<\"\\]{2,80})",
    )
    for pattern in patterns:
        match = re.search(pattern, html, re.I)
        seller = clean_product_page_seller(match.group(1) if match else None)
        if seller:
            return seller
    return None


SUPERCOIN_BANNER_RE = re.compile(
    r"\d[\d,]*\s*SuperCoins?\s+cashback\s+(?:on\s+this\s+product|with(?:\s+Plus)?)",
    re.I,
)


def has_supercoin_banner(html: str) -> bool:
    """True when loot/Plus SuperCoins cashback is present AND cashback > 50% of price.

    Presence alone is not enough — a 10 SuperCoins line on a ₹14k watch must not
    lock the seller or mark stock.hasBanner for View locations.
    """
    text = html or ""
    match = SUPERCOIN_BANNER_RE.search(text)
    if not match:
        return False
    digits = re.search(r"(\d[\d,]*)", match.group(0))
    if not digits:
        return False
    try:
        coin_amount = int(digits.group(1).replace(",", ""))
    except ValueError:
        return False
    price = None
    price_m = re.search(r'"finalPrice"\s*:\s*\{[^{}]*"value"\s*:\s*(\d+)', text)
    if price_m:
        try:
            price = int(price_m.group(1))
        except ValueError:
            price = None
    if price is None:
        price_m = re.search(r'"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)', text)
        if price_m:
            try:
                price = int(price_m.group(1))
            except ValueError:
                price = None
    if price is None:
        price_m = re.search(r'"@type"\s*:\s*"Product"[\s\S]{0,8000}?"price"\s*:\s*"?(\d+(?:\.\d+)?)"?', text, re.I)
        if price_m:
            try:
                price = int(float(price_m.group(1)))
            except ValueError:
                price = None
    if not price or price <= 0:
        return False
    return (coin_amount / price) * 100 > 50


def flipkart_cookie_header() -> str | None:
    cookie = (os.environ.get("FLIPKART_COOKIE") or os.environ.get("FLIPKART_COOKIE_HEADER") or "").strip()
    return cookie or None


def fetch_product_page_html(page_url: str, cookie: str | None = None, timeout: float = 25) -> str:
    headers = {"Accept": "text/html", "User-Agent": USER_AGENT}
    if cookie:
        headers["Cookie"] = cookie
    request = urllib.request.Request(page_url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read().decode("utf-8", "replace")
    except (urllib.error.URLError, TimeoutError) as error:
        raise ValueError("Flipkart did not open this product link") from error


def resolve_product_pid(page_url: str, timeout: float = 25) -> str:
    html = fetch_product_page_html(page_url, cookie=flipkart_cookie_header(), timeout=timeout)
    pid = pid_from_product_html(html)
    if not pid:
        raise ValueError("This product link has no pid, and Flipkart did not show one on the page")
    return pid


def apply_page_seller_to_row(
    row: dict[str, Any],
    page_seller: str | None,
    *,
    channel: str,
) -> dict[str, Any]:
    """Demote a deliverable pin when its seller ≠ SuperCoins buy-box seller."""
    if not page_seller or channel not in {"flipkart", "banner"}:
        return row
    if row.get("status") != "deliverable":
        return row
    wanted = normalize_seller_name(page_seller)
    if not wanted:
        return row
    got = normalize_seller_name(row.get("seller") if isinstance(row.get("seller"), str) else None)
    if got == wanted:
        return row
    miss = dict(row)
    miss["status"] = "not_deliverable"
    miss["serviceable"] = False
    miss["sellerMismatch"] = True
    miss["pageSeller"] = page_seller
    return miss


def filter_results_by_page_seller(
    results: list[dict[str, Any]],
    page_seller: str | None,
    *,
    channel: str,
) -> list[dict[str, Any]]:
    """Keep Flipkart/banner deliverable rows only when pin seller matches the lock."""
    if not page_seller or channel not in {"flipkart", "banner"}:
        return results
    return [apply_page_seller_to_row(row, page_seller, channel=channel) for row in results]


def interpret_banner_page(
    payload: dict[str, Any],
    pincode: str,
    place: str = "",
) -> dict[str, Any]:
    """All-India banner probe: SuperCoins cashback text present in page/fetch JSON."""
    raw = json.dumps(payload) if isinstance(payload, dict) else ""
    match = SUPERCOIN_BANNER_RE.search(raw)
    has_banner = bool(match)
    banner_text = match.group(0) if match else None
    seller_m = re.search(r'"sellerName"\s*:\s*"([^"\\]+)"', raw)
    seller = clean_product_page_seller(seller_m.group(1) if seller_m else None)
    price = None
    price_m = re.search(r'"finalPrice"\s*:\s*\{[^{}]*"value"\s*:\s*(\d+)', raw)
    if price_m:
        try:
            price = int(price_m.group(1))
        except ValueError:
            price = None
    title_m = re.search(r'"title"\s*:\s*"([^"\\]{8,180})"', raw)
    title = title_m.group(1) if title_m else None
    coin_amount = None
    if banner_text:
        digits = re.search(r"(\d[\d,]*)", banner_text)
        if digits:
            try:
                coin_amount = int(digits.group(1).replace(",", ""))
            except ValueError:
                coin_amount = None
    # Same bar as availability probe: cashback must be strictly more than half the price.
    percentage = None
    if coin_amount is not None and price and price > 0:
        percentage = (coin_amount / price) * 100
    over_half = percentage is not None and percentage > 50
    types = buybox_action_types(raw)
    blocked = "CHANGE_ADDRESS" in types or any(str(t).startswith("NOTIFY_ME") for t in types)
    eligible = bool(has_banner and over_half and not blocked)
    reasons: list[str] = []
    if not has_banner:
        reasons.append("NO_SUPERCOIN_BANNER")
    elif not over_half:
        reasons.append("BANNER_UNDER_50")
    elif blocked:
        reasons.append("CHANGE_ADDRESS" if "CHANGE_ADDRESS" in types else "NOTIFY_ME")
    return {
        "pincode": pincode,
        "place": place,
        "status": "deliverable" if eligible else "not_deliverable",
        "serviceable": eligible,
        "channel": "banner",
        "hasBanner": eligible,
        "bannerText": banner_text if eligible else None,
        "coinAmount": coin_amount,
        "delivery": banner_text if eligible else None,
        "seller": seller,
        "title": title,
        "price": price,
        "mrp": None,
        "availability": "AVAILABLE" if eligible else None,
        "shipment": None,
        "reasons": reasons,
        "mapsUrl": maps_url_for_pincode(pincode, place) if len(pincode) == 6 else None,
        "coordSource": "pincode" if len(pincode) == 6 else None,
    }


async def fetch_banner_channel(
    session: FlipkartSession,
    pid: str,
    lid: str | None,
    place: dict[str, Any],
    page_url: str | None = None,
    bind_gate: asyncio.Semaphore | None = None,
) -> dict[str, Any]:
    """page/fetch for one PIN — detect yellow SuperCoins banner (not sellers stock)."""
    pincode = str(place.get("pincode") or "")
    label = str(place.get("place") or "")
    location_context: dict[str, Any] = {"pincode": pincode}
    if place.get("latitude") is not None and place.get("longitude") is not None:
        try:
            location_context["geoLocation"] = {
                "latitude": float(place["latitude"]),
                "longitude": float(place["longitude"]),
            }
        except (TypeError, ValueError):
            pass

    async def run() -> dict[str, Any]:
        # Bind pin on www so page/fetch buy-box matches that locality.
        await session.ensure_warm(pid, lid)
        await session.set_location(place)
        payload = await session.call(
            "POST",
            PAGE_FETCH_URL,
            {
                "pageUri": product_page_uri(pid, lid, MARKET_FLIPKART, page_url),
                "locationContext": location_context,
                "pageContext": {"trackingContext": {"context": {}}, "networkSpeed": 10000},
            },
        )
        return interpret_banner_page(payload, pincode, label)

    try:
        if bind_gate is not None:
            async with bind_gate:
                return await run()
        return await run()
    except RuntimeError as error:
        return {
            "pincode": pincode,
            "place": label,
            "status": "error",
            "serviceable": False,
            "channel": "banner",
            "hasBanner": False,
            "error": str(error),
            "mapsUrl": maps_url_for_pincode(pincode, label) if len(pincode) == 6 else None,
            "coordSource": "pincode" if len(pincode) == 6 else None,
        }


# QuickCommerceMap / common spellings → keys in india-city-centroids.json
PLACE_CENTROID_ALIASES = {
    "Gurgaon": "Gurugram",
    "Bangalore": "Bengaluru",
    "Bengaluru": "Bengaluru",
    "Bombay": "Mumbai",
    "Calcutta": "Kolkata",
    "Madras": "Chennai",
    "Trivandrum": "Thiruvananthapuram",
    "Thiruvananthapuram": "Thiruvananthapuram",
    "Pondicherry": "Puducherry",
    "Vasai-Virar": "Mumbai",
    "Navi Mumbai": "Navi Mumbai",
    "Chhatrapati Sambhajinagar": "Aurangabad",
}


def load_centroids(path: Path = DEFAULT_CENTROIDS) -> dict[str, tuple[float, float]]:
    if not path.exists():
        return {}
    payload = json.loads(path.read_text(encoding="utf-8"))
    out: dict[str, tuple[float, float]] = {}
    for place, pair in payload.items():
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            try:
                out[str(place)] = (float(pair[0]), float(pair[1]))
            except (TypeError, ValueError):
                continue
    return out


def centroid_for_place(place: str, centroids: dict[str, tuple[float, float]]) -> tuple[float, float] | None:
    if not place:
        return None
    if place in centroids:
        return centroids[place]
    alias = PLACE_CENTROID_ALIASES.get(place)
    if alias and alias in centroids:
        return centroids[alias]
    # case-insensitive fallback
    lowered = {key.casefold(): value for key, value in centroids.items()}
    hit = lowered.get(place.casefold())
    if hit:
        return hit
    if alias:
        return lowered.get(alias.casefold())
    return None


def maps_url_for_pincode(pincode: str, place: str = "") -> str:
    """Google Maps search centered on the 6-digit PIN (Flipkart deep scan).

    Flipkart sellers has no store lat/lng. City centroids mislead (wrong locality /
    other sellers). PIN search is honest and works for every India pin.
    """
    pin = str(pincode or "").strip()
    label = str(place or "").strip()
    query = f"{pin} {label} India".strip() if label else f"{pin} India"
    return "https://www.google.com/maps/search/?api=1&query=" + urllib.parse.quote(query)


def attach_city_centroids(places: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Fill missing lat/lng from city centroids for sellers geoLocation bias only.

    Does not set mapsUrl — Flipkart Maps links use maps_url_for_pincode instead.
    """
    centroids = load_centroids()
    out: list[dict[str, Any]] = []
    for place in places:
        row = dict(place)
        if row.get("latitude") is None or row.get("longitude") is None:
            pair = centroid_for_place(str(row.get("place") or ""), centroids)
            if pair:
                row["latitude"], row["longitude"] = pair
                row.setdefault("coordSource", "city-centroid")
        if row.get("latitude") is not None and row.get("longitude") is not None:
            try:
                row["latitude"] = float(row["latitude"])
                row["longitude"] = float(row["longitude"])
                if not str(row.get("addressLine") or "").strip():
                    label = str(row.get("place") or "").strip()
                    if label:
                        row["addressLine"] = label
            except (TypeError, ValueError):
                pass
        out.append(row)
    return out


def enrich_row_from_place(row: dict[str, Any], place: dict[str, Any]) -> dict[str, Any]:
    """Attach a PIN-based Maps link to a Flipkart sellers row.

    City-centroid lat/lng stay on ``place`` for the sellers API geo bias only —
    they are NOT copied onto the deliverable row (would open the wrong Maps pin).
    """
    out = dict(row)
    pin = str(out.get("pincode") or place.get("pincode") or "").strip()
    label = str(out.get("place") or place.get("place") or "").strip()
    if len(pin) == 6 and pin.isdigit():
        out["mapsUrl"] = maps_url_for_pincode(pin, label)
        out["coordSource"] = "pincode"
    # Drop any lat/lng that might have leaked onto the sellers row.
    out.pop("latitude", None)
    out.pop("longitude", None)
    if not str(out.get("address") or "").strip():
        address = str(place.get("addressLine") or place.get("place") or "").strip()
        if address:
            out["address"] = address
    return out


def load_places(path: Path) -> list[dict[str, Any]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    centroids = load_centroids()
    places: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in payload:
        pincode = str(item["pincode"]).strip()
        if len(pincode) != 6 or not pincode.isdigit() or pincode in seen:
            continue
        seen.add(pincode)
        place = str(item.get("place") or "").strip()
        row: dict[str, Any] = {"pincode": pincode, "place": place}
        lat = item.get("latitude")
        lng = item.get("longitude")
        if lat is None or lng is None:
            pair = centroid_for_place(place, centroids)
            if pair:
                lat, lng = pair
        if lat is not None and lng is not None:
            try:
                row["latitude"] = float(lat)
                row["longitude"] = float(lng)
            except (TypeError, ValueError):
                pass
        address = str(item.get("addressLine") or "").strip()
        if address:
            row["addressLine"] = address
        elif place:
            row["addressLine"] = place
        state = str(item.get("state") or "").strip()
        if state:
            row["state"] = state
        source = str(item.get("source") or "").strip()
        if source:
            row["source"] = source
        raw_areas = item.get("areas")
        if isinstance(raw_areas, list):
            areas: list[Any] = []
            for area in raw_areas:
                if isinstance(area, str) and area.strip():
                    areas.append(area.strip())
                elif isinstance(area, dict):
                    name = str(area.get("name") or "").strip()
                    if not name:
                        continue
                    entry: dict[str, Any] = {"name": name}
                    try:
                        if area.get("latitude") is not None and area.get("longitude") is not None:
                            entry["latitude"] = float(area["latitude"])
                            entry["longitude"] = float(area["longitude"])
                    except (TypeError, ValueError):
                        pass
                    formatted = str(area.get("formattedAddress") or "").strip()
                    if formatted:
                        entry["formattedAddress"] = formatted
                    maps = str(area.get("mapsUrl") or "").strip()
                    if maps:
                        entry["mapsUrl"] = maps
                    elif entry.get("latitude") is not None and entry.get("longitude") is not None:
                        entry["mapsUrl"] = maps_url(
                            float(entry["latitude"]),
                            float(entry["longitude"]),
                            formatted or name,
                        )
                    source = str(area.get("coordSource") or "").strip()
                    if source:
                        entry["coordSource"] = source
                    areas.append(entry)
            if areas:
                row["areas"] = areas
        places.append(row)
    return places


def area_names(place: dict[str, Any]) -> list[str]:
    names: list[str] = []
    seen: set[str] = set()
    for area in place.get("areas") or []:
        name = area if isinstance(area, str) else str((area or {}).get("name") or "")
        name = name.strip()
        if name and name not in seen:
            seen.add(name)
            names.append(name)
    city = str(place.get("place") or "").strip()
    if city and city not in seen:
        names.append(city)
    return names


def _geocode_queries(area: str, pincode: str, city: str) -> list[str]:
    """Build a short list of locality queries (most specific first)."""
    area = area.strip()
    city_alias = {
        "bangalore": "Bengaluru",
        "bengaluru": "Bengaluru",
        "bombay": "Mumbai",
        "madras": "Chennai",
        "calcutta": "Kolkata",
        "gurgaon": "Gurugram",
    }.get(city.strip().casefold(), city.strip())
    short = re.sub(r"\b(BDA Layout|Layout|Stage|Phase|Sector)\b", " ", area, flags=re.I)
    short = re.sub(r"\s+", " ", short).strip(" ,")
    queries: list[str] = []
    for candidate in (
        f"{area}, {city_alias}, {pincode}, India",
        f"{short}, {city_alias}, India" if short and short.casefold() != area.casefold() else "",
        f"{area}, {city_alias}, India",
        f"{short}, {pincode}, India" if short else "",
        area,
    ):
        cleaned = re.sub(r"\s+", " ", candidate).strip(" ,")
        if len(cleaned) < 3:
            continue
        if cleaned.casefold() in {q.casefold() for q in queries}:
            continue
        queries.append(cleaned)
    return queries[:3]


def _km_between(a_lat: float, a_lng: float, b_lat: float, b_lng: float) -> float:
    return ((a_lat - b_lat) ** 2 + (a_lng - b_lng) ** 2) ** 0.5 * 111.0


def _pick_near_bias(
    candidates: list[tuple[float, float]],
    bias: tuple[float, float] | None,
) -> tuple[float, float] | None:
    if not candidates:
        return None
    if bias is None:
        return candidates[0]
    ranked = sorted(
        candidates,
        key=lambda pair: _km_between(pair[0], pair[1], bias[0], bias[1]),
    )
    best = ranked[0]
    if _km_between(best[0], best[1], bias[0], bias[1]) > _GEOCODE_MAX_BIAS_KM:
        return None
    return best


def _http_json(url: str, timeout: float) -> Any | None:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8", "replace"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def _geocode_arcgis(query: str, timeout: float) -> list[tuple[float, float]]:
    url = (
        ARCGIS_GEOCODE_URL
        + "?"
        + urllib.parse.urlencode(
            {
                "SingleLine": query,
                "f": "json",
                "maxLocations": 3,
                "countryCode": "IND",
                "outFields": "none",
            }
        )
    )
    payload = _http_json(url, timeout)
    if not isinstance(payload, dict):
        return []
    out: list[tuple[float, float]] = []
    for row in payload.get("candidates") or []:
        if not isinstance(row, dict):
            continue
        loc = row.get("location")
        if not isinstance(loc, dict):
            continue
        try:
            lat = float(loc["y"])
            lng = float(loc["x"])
        except (KeyError, TypeError, ValueError):
            continue
        out.append((lat, lng))
    return out


def _geocode_open_meteo(query: str, timeout: float) -> list[tuple[float, float]]:
    # Open-Meteo indexes short place names better than full "area, city, pin" strings.
    name = query.split(",")[0].strip() or query
    url = (
        OPEN_METEO_URL
        + "?"
        + urllib.parse.urlencode({"name": name, "count": 5, "language": "en"})
    )
    payload = _http_json(url, timeout)
    if not isinstance(payload, dict):
        return []
    out: list[tuple[float, float]] = []
    for row in payload.get("results") or []:
        if not isinstance(row, dict) or str(row.get("country_code") or "").upper() != "IN":
            continue
        try:
            out.append((float(row["latitude"]), float(row["longitude"])))
        except (KeyError, TypeError, ValueError):
            continue
    return out


def _geocode_nominatim(query: str, timeout: float) -> list[tuple[float, float]]:
    global _NOMINATIM_NEXT
    with _NOMINATIM_LOCK:
        wait = _NOMINATIM_NEXT - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        _NOMINATIM_NEXT = time.monotonic() + NOMINATIM_MIN_INTERVAL
    url = (
        NOMINATIM_URL
        + "?"
        + urllib.parse.urlencode(
            {"q": query, "format": "json", "limit": 3, "countrycodes": "in"}
        )
    )
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as error:
        if error.code == 429:
            with _NOMINATIM_LOCK:
                _NOMINATIM_NEXT = max(_NOMINATIM_NEXT, time.monotonic() + 2.0)
            _trace("    geocode nominatim 429 — backing off")
        return []
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        return []
    if not isinstance(payload, list):
        return []
    out: list[tuple[float, float]] = []
    for row in payload:
        if not isinstance(row, dict):
            continue
        try:
            out.append((float(row["lat"]), float(row["lon"])))
        except (KeyError, TypeError, ValueError):
            continue
    return out


def geocode_area(
    area: str,
    pincode: str,
    city: str = "",
    state: str = "",
    timeout: float = 6,
    bias_lat: float | None = None,
    bias_lng: float | None = None,
) -> tuple[float, float] | None:
    """Resolve an area to lat/long. ArcGIS first (fast), then Open-Meteo, Nominatim last.

    No memo / disk cache — callers should prefer seeded coords in the places file.
    """
    del state  # reserved for future admin filtering
    bias: tuple[float, float] | None = None
    if bias_lat is not None and bias_lng is not None:
        try:
            bias = (float(bias_lat), float(bias_lng))
        except (TypeError, ValueError):
            bias = None

    providers = (
        ("arcgis", _geocode_arcgis),
        ("open-meteo", _geocode_open_meteo),
        ("nominatim", _geocode_nominatim),
    )
    for query in _geocode_queries(area, pincode, city):
        _trace(f"    geocode ? {query}")
        for provider, fetch in providers:
            try:
                candidates = fetch(query, timeout)
            except Exception as error:  # noqa: BLE001 — keep scan moving
                _trace(f"    geocode {provider} miss ({type(error).__name__}): {query}")
                continue
            if not candidates:
                continue
            picked = _pick_near_bias(candidates, bias)
            if picked is None:
                _trace(f"    geocode {provider} too far from city bias: {query}")
                continue
            lat, lng = picked
            _trace(f"    geocode ok ({provider}) {area} → {lat:.4f},{lng:.4f}")
            return lat, lng
    return None


MAX_AREAS_PER_PIN = 3


def maps_url(lat: float, lng: float, address: str = "") -> str:
    """Google Maps pin for the exact lat/lng (not an area-name search).

    address is ignored for the URL — area queries like "Balewadi, Pune" zoom to
    a locality, not the store coordinate Flipkart was bound to.
    """
    del address  # kept for call-site compatibility
    return f"https://www.google.com/maps?q={lat:.6f},{lng:.6f}"


def verified_coord_key(pincode: str, area_name: str) -> str:
    return f"{pincode.strip()}|{area_name.strip().casefold()}"


def load_verified_coords(path: Path = VERIFIED_COORDS_PATH) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def save_verified_coords(data: dict[str, Any], path: Path = VERIFIED_COORDS_PATH) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def is_minutes_hit(row: dict[str, Any]) -> bool:
    if row.get("status") != "deliverable":
        return False
    channel = str(row.get("channel") or "").casefold()
    if channel == "flipkart":
        return False
    if row.get("shipment") == "minutes":
        return True
    return "minutes" in channel


def remember_flipkart_verified_hit(row: dict[str, Any], path: Path = VERIFIED_COORDS_PATH) -> None:
    """Persist lat/lng that Flipkart actually accepted for a Minutes hit."""
    if not is_minutes_hit(row):
        return
    area = str(row.get("area") or "").strip()
    pincode = str(row.get("pincode") or "").strip()
    lat, lng = row.get("latitude"), row.get("longitude")
    if not area or len(pincode) != 6 or lat is None or lng is None:
        return
    try:
        lat_f = float(lat)
        lng_f = float(lng)
    except (TypeError, ValueError):
        return
    address = str(row.get("address") or area)
    data = load_verified_coords(path)
    data[verified_coord_key(pincode, area)] = {
        "pincode": pincode,
        "name": area,
        "address": address,
        "latitude": lat_f,
        "longitude": lng_f,
        "mapsUrl": maps_url(lat_f, lng_f, address),
        "coordSource": "flipkart-verified",
        "verifiedAt": datetime.now(timezone.utc).isoformat(),
        "delivery": row.get("delivery"),
    }
    save_verified_coords(data, path)


def apply_verified_coords_to_places(
    places: list[dict[str, Any]],
    path: Path = VERIFIED_COORDS_PATH,
) -> list[dict[str, Any]]:
    """Overlay Flipkart-verified lat/lng onto QCM areas (preferred next scan)."""
    verified = load_verified_coords(path)
    if not verified:
        return places
    out: list[dict[str, Any]] = []
    for place in places:
        row = dict(place)
        pin = str(row.get("pincode") or "")
        areas_out: list[Any] = []
        for area in row.get("areas") or []:
            if isinstance(area, dict):
                item = dict(area)
                name = str(item.get("name") or "").strip()
            else:
                name = str(area or "").strip()
                item = {"name": name}
            hit = verified.get(verified_coord_key(pin, name)) if name else None
            if isinstance(hit, dict) and hit.get("latitude") is not None and hit.get("longitude") is not None:
                try:
                    item["latitude"] = float(hit["latitude"])
                    item["longitude"] = float(hit["longitude"])
                    item["coordSource"] = "flipkart-verified"
                    if hit.get("address"):
                        item["formattedAddress"] = str(hit["address"])
                    item["mapsUrl"] = str(
                        hit.get("mapsUrl")
                        or maps_url(item["latitude"], item["longitude"], str(hit.get("address") or name))
                    )
                except (TypeError, ValueError):
                    pass
            areas_out.append(item)
        row["areas"] = areas_out
        out.append(row)
    return out

# QCM / postal junk that is not a real locality — Flipkart's picker maps these
# elsewhere (e.g. "Bengaluru Central City Corporation" → Jayanagar).
_AREA_NAME_SKIP = re.compile(
    r"city\s*corporation|municipal\s*corporation|\bcmc\b|\bmc\b|nagar\s*nigam|"
    r"^\s*india\s*$|^\s*unknown\s*$",
    re.I,
)


def usable_area_name(name: str) -> bool:
    cleaned = name.strip()
    if len(cleaned) < 3:
        return False
    return not _AREA_NAME_SKIP.search(cleaned)


def _area_sort_key(area: Any) -> tuple[int, int, str]:
    """Prefer Flipkart-verified, then Google/ArcGIS-seeded areas."""
    if not isinstance(area, dict):
        return (2, 1, str(area or "").casefold())
    source = str(area.get("coordSource") or "").casefold()
    if source == "flipkart-verified":
        rank = 0
    elif source in {"google", "arcgis"} or (
        area.get("latitude") is not None and area.get("longitude") is not None
    ):
        rank = 1
    else:
        rank = 2
    has_maps = 0 if area.get("mapsUrl") else 1
    return (rank, has_maps, str(area.get("name") or "").casefold())


def area_points(place: dict[str, Any]) -> list[dict[str, Any]]:
    """Build concrete lat/long points to try for Minutes under one pin.

    Prefer Flipkart-verified coords, then Google/ArcGIS seeds. Never fall back to
    the city centroid — Minutes is hyperlocal, and a downtown centroid produces
    false BUY_NOW hits that do not match Flipkart's address-picker result.
    """
    pincode = str(place.get("pincode") or "")
    city = str(place.get("place") or "")
    state = str(place.get("state") or "")
    points: list[dict[str, Any]] = []
    seen: set[str] = set()
    areas = sorted(list(place.get("areas") or []), key=_area_sort_key)

    for area in areas:
        if isinstance(area, dict):
            name = str(area.get("name") or "").strip()
            lat, lng = area.get("latitude"), area.get("longitude")
            formatted = str(area.get("formattedAddress") or "").strip()
            existing_maps = str(area.get("mapsUrl") or "").strip()
            coord_source = str(area.get("coordSource") or "").strip()
        else:
            name = str(area).strip()
            lat = lng = None
            formatted = ""
            existing_maps = ""
            coord_source = ""
        if not name or name.lower() in seen or not usable_area_name(name):
            continue
        seen.add(name.lower())
        address = formatted or f"{name}, {city}, {state}".replace(" ,", ",").strip(", ") or name
        try:
            if lat is not None and lng is not None:
                lat_f = float(lat)
                lng_f = float(lng)
                points.append(
                    {
                        "name": name,
                        "addressLine": address,
                        "latitude": lat_f,
                        "longitude": lng_f,
                        "mapsUrl": existing_maps or maps_url(lat_f, lng_f, address),
                        "coordSource": coord_source or "seeded",
                    }
                )
                if len(points) >= MAX_AREAS_PER_PIN:
                    break
                continue
        except (TypeError, ValueError):
            pass
        bias_lat = place.get("latitude")
        bias_lng = place.get("longitude")
        try:
            bias_lat_f = float(bias_lat) if bias_lat is not None else None
            bias_lng_f = float(bias_lng) if bias_lng is not None else None
        except (TypeError, ValueError):
            bias_lat_f = bias_lng_f = None
        geo = geocode_area(
            name,
            pincode,
            city,
            state,
            bias_lat=bias_lat_f,
            bias_lng=bias_lng_f,
        )
        if geo:
            points.append(
                {
                    "name": name,
                    "addressLine": address,
                    "latitude": geo[0],
                    "longitude": geo[1],
                    "mapsUrl": maps_url(geo[0], geo[1], address),
                    "coordSource": "runtime-geocode",
                }
            )
        if len(points) >= MAX_AREAS_PER_PIN:
            break

    return points


def location_body_for_place(place: dict[str, Any]) -> dict[str, Any] | None:
    lat = place.get("latitude")
    lng = place.get("longitude")
    pincode = str(place.get("pincode") or "").strip()
    if lat is None or lng is None or len(pincode) != 6:
        return None
    city = str(place.get("place") or "India").strip() or "India"
    return {
        "geoLocation": {"latitude": float(lat), "longitude": float(lng)},
        "addressInfo": {
            "addressLine1": str(place.get("addressLine") or city),
            "city": city,
            "state": str(place.get("state") or ""),
            "pincode": pincode,
        },
        "redirectionUrl": "",
        "marketplace": MARKET_FLIPKART,
    }


def pins_for_prefix(prefix: str) -> list[dict[str, str]]:
    prefix = prefix.strip()
    if len(prefix) != 3 or not prefix.isdigit():
        raise ValueError(f"pincode prefix {prefix!r} must be the first 3 digits")
    return [{"pincode": f"{prefix}{suffix:03d}", "place": f"prefix {prefix}"} for suffix in range(1000)]


def _texts(value: dict[str, Any]) -> list[str]:
    texts: list[str] = []
    for message in value.get("deliveryMessages") or []:
        if isinstance(message, dict) and isinstance(message.get("text"), str) and message["text"].strip():
            texts.append(message["text"].strip())
    return texts


def _seller_rows(response: dict[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    data = response.get("data")
    if not isinstance(data, dict):
        return rows
    for widget in data.values():
        if not isinstance(widget, dict):
            continue
        entries = widget.get("data")
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            value = entry.get("value")
            if isinstance(value, dict) and isinstance(value.get("npsListing"), dict):
                rows.append(value)
    return rows


def _pincode_widget(response: dict[str, Any]) -> dict[str, Any] | None:
    data = response.get("data")
    if not isinstance(data, dict):
        return None
    widget = data.get("product_pincode_1")
    entries = widget.get("data") if isinstance(widget, dict) else None
    if not isinstance(entries, list) or not entries or not isinstance(entries[0], dict):
        return None
    value = entries[0].get("value")
    return value if isinstance(value, dict) else None


def interpret_sellers_payload(payload: dict[str, Any], pincode: str, place: str = "") -> dict[str, Any]:
    response = payload.get("RESPONSE") if isinstance(payload, dict) else None
    if not isinstance(response, dict):
        return {
            "pincode": pincode,
            "place": place,
            "status": "error",
            "serviceable": False,
            "error": "sellers response had no RESPONSE object",
        }
    page = response.get("pageContext") if isinstance(response.get("pageContext"), dict) else {}
    tracking = page.get("trackingDataV2") if isinstance(page.get("trackingDataV2"), dict) else {}
    pricing = page.get("pricing") if isinstance(page.get("pricing"), dict) else {}
    titles = page.get("titles") if isinstance(page.get("titles"), dict) else {}
    final_price = pricing.get("finalPrice") if isinstance(pricing.get("finalPrice"), dict) else {}

    serviceable = bool(tracking.get("serviceable"))
    availability = None
    max_quantity = None
    reasons: list[str] = []
    delivery: list[str] = []
    movements: list[str] = []
    for value in _seller_rows(response):
        delivery.extend(_texts(value))
        listing = value["npsListing"]
        promise = listing.get("promise") if isinstance(listing.get("promise"), dict) else {}
        available = promise.get("availability") if isinstance(promise.get("availability"), dict) else {}
        if isinstance(available.get("state"), str):
            availability = available["state"]
        if isinstance(available.get("maxQuantity"), int):
            max_quantity = available["maxQuantity"]
        if listing.get("serviceable") is True:
            serviceable = True
        for option in promise.get("serviceabilityOptions") or []:
            if not isinstance(option, dict):
                continue
            flag = option.get("isServiceable") if isinstance(option.get("isServiceable"), dict) else {}
            if flag.get("value") is True:
                serviceable = True
                movement = option.get("shipmentMovementType")
                if isinstance(movement, str) and movement not in movements:
                    movements.append(movement)
            cause = flag.get("cause") if isinstance(flag.get("cause"), dict) else {}
            reason = cause.get("type") or cause.get("code")
            if isinstance(reason, str) and reason not in reasons:
                reasons.append(reason)

    pincode_status = _pincode_widget(response)
    if pincode_status:
        if not place and isinstance(pincode_status.get("city"), str):
            place = pincode_status["city"]
        error_code = pincode_status.get("errorCode")
        error_message = pincode_status.get("errorMessage")
        if isinstance(error_code, str) and error_code and error_code not in reasons:
            reasons.append(error_code)
        if isinstance(error_message, str) and error_message.strip() and not delivery:
            delivery.append(error_message.strip())
        # An accepted pincode widget has no error. Empty serviceability
        # options must not hide that, and an explicit seller error must not
        # be overridden by a generic tracking flag.
        if not error_code:
            serviceable = True
        elif not any(
            isinstance(option, dict)
            and isinstance(option.get("isServiceable"), dict)
            and option["isServiceable"].get("value") is True
            for value in _seller_rows(response)
            for option in ((value.get("npsListing") or {}).get("promise") or {}).get("serviceabilityOptions") or []
        ):
            serviceable = False

    price = final_price.get("value")
    if not isinstance(price, int):
        price = pricing.get("fsp") if isinstance(pricing.get("fsp"), int) else None
    mrp = pricing.get("mrp") if isinstance(pricing.get("mrp"), int) else None
    return {
        "pincode": pincode,
        "place": place,
        "status": "deliverable" if serviceable else "not_deliverable",
        "serviceable": serviceable,
        "channel": "flipkart",
        "availability": availability,
        "maxQuantity": max_quantity,
        "delivery": delivery[0] if delivery else None,
        "shipment": movements[0] if movements else None,
        "reasons": reasons,
        "seller": tracking.get("sellerName") if isinstance(tracking.get("sellerName"), str) else None,
        "listingId": tracking.get("listingId") if isinstance(tracking.get("listingId"), str) else None,
        "title": titles.get("title") if isinstance(titles.get("title"), str) else None,
        "price": price,
        "mrp": mrp,
    }


def interpret_product_serviceability(
    payload: dict[str, Any],
    pid: str,
    pincode: str,
    place: str = "",
    channel: str = "flipkart",
) -> dict[str, Any]:
    response = payload.get("RESPONSE") if isinstance(payload, dict) else None
    if not isinstance(response, dict):
        return {
            "pincode": pincode,
            "place": place,
            "status": "error",
            "serviceable": False,
            "channel": channel,
            "error": "serviceability response had no RESPONSE object",
        }
    product = response.get(pid)
    if not isinstance(product, dict):
        return {
            "pincode": pincode,
            "place": place,
            "status": "not_deliverable",
            "serviceable": False,
            "channel": channel,
            "availability": None,
            "delivery": None,
            "seller": None,
            "listingId": None,
            "title": None,
            "price": None,
            "mrp": None,
            "reasons": ["NO_LISTING"],
        }
    summary = product.get("listingSummary") if isinstance(product.get("listingSummary"), dict) else {}
    titles = product.get("titles") if isinstance(product.get("titles"), dict) else {}
    pricing = summary.get("pricing") if isinstance(summary.get("pricing"), dict) else {}
    final_price = pricing.get("finalPrice") if isinstance(pricing.get("finalPrice"), dict) else {}
    seller_info = summary.get("sellerInfo") if isinstance(summary.get("sellerInfo"), dict) else {}
    available = summary.get("available") is True or summary.get("isAvailable") is True
    serviceable = summary.get("serviceable") is True or summary.get("isServiceable") is True
    # A buyable listing for this pin needs both: in stock and serviceable to the pin.
    # Available alone matches the always-on Add to cart payload and must not win.
    can_buy = bool(summary) and available and serviceable
    price = final_price.get("value") if isinstance(final_price.get("value"), int) else None
    reasons: list[str] = []
    if summary and not available:
        reasons.append("UNAVAILABLE")
    if summary and available and not serviceable:
        reasons.append("NOT_SERVICEABLE")
    if not summary:
        reasons.append("NO_LISTING")
    delivery = None
    if can_buy:
        delivery = "Flipkart Minutes" if channel == "minutes" else "Available for delivery"
    return {
        "pincode": pincode,
        "place": place,
        "status": "deliverable" if can_buy else "not_deliverable",
        "serviceable": can_buy,
        "channel": channel,
        "availability": "AVAILABLE" if available else ("UNAVAILABLE" if summary else None),
        "delivery": delivery,
        "shipment": "minutes" if channel == "minutes" and can_buy else None,
        "reasons": reasons,
        "seller": seller_info.get("name") if isinstance(seller_info.get("name"), str) else None,
        "listingId": summary.get("listingId") if isinstance(summary.get("listingId"), str) else None,
        "title": titles.get("title") if isinstance(titles.get("title"), str) else None,
        "price": price,
        "mrp": None,
    }


def merge_pincode_results(rows: list[dict[str, Any]], pincode: str, place: str = "") -> dict[str, Any]:
    usable = [row for row in rows if isinstance(row, dict)]
    if not usable:
        return {
            "pincode": pincode,
            "place": place,
            "status": "error",
            "serviceable": False,
            "channel": None,
            "error": "no channel responses",
        }

    # Sticky CTA decides deliverability for every pin. Other rows only enrich metadata.
    cta_rows = [row for row in usable if isinstance(row.get("actionTypes"), list)]
    decision_rows = cta_rows or usable
    errors = [row for row in decision_rows if row.get("status") == "error"]
    hits = [row for row in decision_rows if row.get("status") == "deliverable"]
    rich_pool = usable

    if not hits:
        sample = next((row for row in decision_rows if row.get("status") != "error"), None)
        if sample is None:
            sample = errors[0] if errors else usable[0]
        rich = next(
            (row for row in rich_pool if row.get("title") or row.get("seller") or row.get("price") is not None),
            sample,
        )
        out = dict(sample)
        out["pincode"] = pincode
        out["place"] = place or sample.get("place") or ""
        out["channelsChecked"] = sorted({str(row.get("channel") or "") for row in usable if row.get("channel")})
        out["seller"] = rich.get("seller") or out.get("seller")
        out["listingId"] = rich.get("listingId") or out.get("listingId")
        out["title"] = rich.get("title") or out.get("title")
        out["price"] = rich.get("price") if rich.get("price") is not None else out.get("price")
        out["mrp"] = rich.get("mrp") if rich.get("mrp") is not None else out.get("mrp")
        if errors and sample.get("status") == "error":
            out["error"] = sample.get("error") or "request failed"
        return out

    channels: list[str] = []
    for row in hits:
        channel = row.get("channel")
        if isinstance(channel, str) and channel and channel not in channels:
            channels.append(channel)
    preferred = next((row for row in hits if row.get("channel") == "minutes"), hits[0])
    rich = next(
        (row for row in rich_pool if row.get("title") or row.get("seller") or row.get("price") is not None),
        preferred,
    )
    delivery_bits = []
    for row in hits:
        text = row.get("delivery")
        if isinstance(text, str) and text.strip() and text not in delivery_bits:
            delivery_bits.append(text.strip())
        elif row.get("channel") == "minutes" and "Flipkart Minutes" not in delivery_bits:
            delivery_bits.append("Flipkart Minutes")
    channel_label = "+".join(channels) if len(channels) > 1 else (channels[0] if channels else preferred.get("channel"))
    maps = preferred.get("mapsUrl")
    if not maps and preferred.get("latitude") is not None and preferred.get("longitude") is not None:
        try:
            maps = maps_url(
                float(preferred["latitude"]),
                float(preferred["longitude"]),
                str(preferred.get("address") or preferred.get("area") or ""),
            )
        except (TypeError, ValueError):
            maps = None
    return {
        "pincode": pincode,
        "place": place or preferred.get("place") or "",
        "area": preferred.get("area"),
        "address": preferred.get("address"),
        "latitude": preferred.get("latitude"),
        "longitude": preferred.get("longitude"),
        "mapsUrl": maps,
        "coordSource": preferred.get("coordSource"),
        "areasChecked": preferred.get("areasChecked"),
        "status": "deliverable",
        "serviceable": True,
        "channel": channel_label,
        "channelsChecked": sorted({str(row.get("channel") or "") for row in usable if row.get("channel")}),
        "availability": preferred.get("availability") or rich.get("availability"),
        "maxQuantity": preferred.get("maxQuantity") if preferred.get("maxQuantity") is not None else rich.get("maxQuantity"),
        "delivery": " · ".join(delivery_bits) if delivery_bits else preferred.get("delivery"),
        "shipment": preferred.get("shipment") or rich.get("shipment"),
        "reasons": preferred.get("reasons") or [],
        "seller": rich.get("seller") or preferred.get("seller"),
        "listingId": rich.get("listingId") or preferred.get("listingId"),
        "title": rich.get("title") or preferred.get("title"),
        "price": rich.get("price") if rich.get("price") is not None else preferred.get("price"),
        "mrp": rich.get("mrp") if rich.get("mrp") is not None else preferred.get("mrp"),
        "actionTypes": preferred.get("actionTypes"),
    }


def sellers_row_is_empty_stub(row: dict[str, Any]) -> bool:
    """True when product-sellers returned no usable listing (known Flipkart blind spot).

    Real OOS usually includes reasons like NO_SERVICEABLE_*; empty stubs have no
    seller, no availability, and no reasons — page/fetch is the source of truth.
    API/timeout errors are NOT stubs (do not trigger page/fetch fallback).
    """
    if row.get("serviceable") is True or row.get("status") == "deliverable":
        return False
    # Transient sellers failures must stay "error" — not optimistic page/fetch.
    if row.get("status") == "error":
        return False
    if row.get("seller"):
        return False
    if row.get("availability"):
        return False
    reasons = row.get("reasons") or []
    if any(isinstance(r, str) and r.strip() for r in reasons):
        return False
    return True


# page/fetch fallback is expensive — only for metro / NCR pins (not all 144 cities).
PAGE_FETCH_FALLBACK_METRO_KEYS = (
    "delhi",
    "new delhi",
    "mumbai",
    "navi mumbai",
    "thane",
    "bengaluru",
    "bangalore",
    "hyderabad",
    "chennai",
    "kolkata",
    "calcutta",
    "pune",
    "gurugram",
    "gurgaon",
    "noida",
    "greater noida",
    "ghaziabad",
    "faridabad",
    "ahmedabad",
    "jaipur",
    "chandigarh",
    # Tier-2 metros still worth a buy-box probe within the UI budget.
    "lucknow",
    "kanpur",
    "indore",
    "bhopal",
    "nagpur",
    "surat",
    "coimbatore",
    "kochi",
    "bhubaneswar",
    "visakhapatnam",
    "patna",
)


def place_allows_sellers_page_fallback(place: dict[str, Any] | str | None) -> bool:
    """True for metro/NCR city labels where empty sellers → page/fetch is worth it."""
    if isinstance(place, dict):
        city = str(place.get("place") or "").strip().casefold()
    else:
        city = str(place or "").strip().casefold()
    if not city:
        return False
    return any(key == city or key in city for key in PAGE_FETCH_FALLBACK_METRO_KEYS)


# Prefer buy-box widget CTAs — whole-JSON BUY_NOW matches recommendation slots.
_PRODUCT_ACTION_BUTTON_TYPE_RE = re.compile(
    r'"productActionButtonData_\d+"\s*:\s*\{.{0,500}?"productActionButtonType"\s*:\s*"([^"]+)"',
    re.DOTALL,
)


def buybox_action_types(raw: str) -> set[str]:
    """CTA types from productActionButtonData_* widgets (not unrelated page slots)."""
    types = {match.group(1) for match in _PRODUCT_ACTION_BUTTON_TYPE_RE.finditer(raw or "")}
    if types:
        return types
    # Sparse payloads / tests sometimes omit the Data_N wrapper.
    return set(re.findall(r'"productActionButtonType"\s*:\s*"([^"]+)"', raw or ""))


def interpret_flipkart_page_stock(
    payload: dict[str, Any],
    pincode: str,
    place: str = "",
) -> dict[str, Any]:
    """Buy-box stock from page/fetch when product-sellers returns an empty stub."""
    raw = json.dumps(payload)
    types = buybox_action_types(raw)
    has_change = "CHANGE_ADDRESS" in types
    has_notify = any(str(t).startswith("NOTIFY_ME") for t in types)
    has_buy_now = "BUY_NOW" in types
    select_location = bool(re.search(r'"text"\s*:\s*"Select delivery location"', raw, re.I))
    seller = read_product_page_seller(raw)
    title_match = re.search(r'"title"\s*:\s*"([^"]{3,160})"', raw)
    price = None
    price_match = re.search(r'"finalPrice"\s*:\s*\{[^}]{0,120}?"value"\s*:\s*(\d+)', raw)
    if price_match:
        price = int(price_match.group(1))
    elif re.search(r'"fsp"\s*:\s*(\d+)', raw):
        price = int(re.search(r'"fsp"\s*:\s*(\d+)', raw).group(1))  # type: ignore[union-attr]
    empty = {
        "pincode": pincode,
        "place": place,
        "channel": "flipkart",
        "actionTypes": sorted(types),
        "seller": seller,
        "listingId": None,
        "title": title_match.group(1) if title_match else None,
        "price": price,
        "mrp": None,
        "source": "page_fetch",
        "mapsUrl": maps_url_for_pincode(pincode, place) if len(pincode) == 6 else None,
        "coordSource": "pincode" if len(pincode) == 6 else None,
    }
    if has_change:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": "AVAILABLE" if "CART_ADD" in types else None,
            "delivery": None,
            "shipment": None,
            "reasons": ["CHANGE_ADDRESS"],
        }
    if select_location:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": None,
            "delivery": None,
            "shipment": None,
            "reasons": ["SELECT_LOCATION"],
        }
    if has_notify or not has_buy_now:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": None,
            "delivery": None,
            "shipment": None,
            "reasons": ["NOTIFY_ME"] if has_notify else ["NO_BUY_CTA"],
        }
    delivery = "Delivery by Today" if ("by Today" in raw or "Today," in raw) else "Available for delivery"
    return {
        **empty,
        "status": "deliverable",
        "serviceable": True,
        "availability": "AVAILABLE",
        "delivery": delivery,
        "shipment": None,
        "reasons": [],
    }


def interpret_action_buttons(
    payload: dict[str, Any],
    pincode: str,
    place: str = "",
    channel: str = "flipkart",
) -> dict[str, Any]:
    """Legacy CTA reader kept for tests; Flipkart channel uses sellers, Minutes uses interpret_minutes_page."""
    raw = json.dumps(payload)
    types = set(re.findall(r'"productActionButtonType"\s*:\s*"([^"]+)"', raw))
    has_change = "CHANGE_ADDRESS" in types
    has_buy_now = "BUY_NOW" in types
    empty = {
        "pincode": pincode,
        "place": place,
        "channel": channel,
        "actionTypes": sorted(types),
        "seller": None,
        "listingId": None,
        "title": None,
        "price": None,
        "mrp": None,
    }
    if has_change:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": "AVAILABLE" if "CART_ADD" in types else None,
            "delivery": None,
            "reasons": ["CHANGE_ADDRESS"],
        }
    if channel == "minutes":
        return interpret_minutes_page(payload, pincode, place)
    if channel == "flipkart":
        return interpret_flipkart_page_stock(payload, pincode, place)
    if has_buy_now:
        delivery = "Delivery by Today" if ("by Today" in raw or "Today," in raw) else "Available for delivery"
        return {
            **empty,
            "status": "deliverable",
            "serviceable": True,
            "availability": "AVAILABLE",
            "delivery": delivery,
            "shipment": None,
            "reasons": [],
            "seller": read_product_page_seller(raw) or ("XONIGHT E-Commerce" if "XONIGHT" in raw else None),
        }
    return {
        **empty,
        "status": "not_deliverable",
        "serviceable": False,
        "availability": None,
        "delivery": None,
        "reasons": ["NO_BUY_CTA"],
    }


def _parse_clock_token(token: str) -> tuple[int, int] | None:
    match = re.match(r"^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$", token.strip(), re.I)
    if not match:
        return None
    hour = int(match.group(1))
    minute = int(match.group(2) or 0)
    ampm = match.group(3).upper()
    if hour == 12:
        hour = 0
    if ampm == "PM":
        hour += 12
    if hour > 23 or minute > 59:
        return None
    return hour, minute


def _india_now() -> datetime:
    try:
        from zoneinfo import ZoneInfo

        return datetime.now(ZoneInfo("Asia/Kolkata"))
    except Exception:
        return datetime.now().astimezone()


def minutes_promise_from_text(text: str, now: datetime | None = None) -> str | None:
    """Return a Minutes delivery label when the promise is same-day and within 2 hours."""
    if not text:
        return None
    cleaned = re.sub(r"\\n", " ", text)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    now = now or _india_now()

    relative = re.search(
        r"(?:delivery\s+in|in)\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)",
        cleaned,
        re.I,
    )
    if relative:
        amount = int(relative.group(1))
        unit = relative.group(2).lower()
        minutes = amount if unit.startswith("m") else amount * 60
        if 0 < minutes <= 120:
            return f"Delivery in {amount} {relative.group(2)}"

    def within_two_hours(clock: tuple[int, int]) -> bool:
        target = now.replace(hour=clock[0], minute=clock[1], second=0, microsecond=0)
        delta_min = (target - now).total_seconds() / 60
        # Allow a little past-due slack around midnight cutovers.
        return -45 <= delta_min <= 120

    faster = re.search(
        r"faster delivery by\s+(\d{1,2}(?::\d{2})?\s*(?:AM|PM))\s*today",
        cleaned,
        re.I,
    )
    if faster:
        clock = _parse_clock_token(faster.group(1))
        if clock and within_two_hours(clock):
            return f"Faster delivery by {faster.group(1).upper()} Today"

    today = re.search(
        r"by\s+today,?\s*(\d{1,2}(?::\d{2})?\s*(?:AM|PM))",
        cleaned,
        re.I,
    )
    if today:
        clock = _parse_clock_token(today.group(1))
        if clock and within_two_hours(clock):
            return f"by Today, {today.group(1).upper()}"

    # "Delivery by 2 AM" / "by 2 AM" on the same calendar day (Flipkart Minutes copy varies).
    by_clock = re.search(
        r"(?:delivery\s+)?by\s+(\d{1,2}(?::\d{2})?\s*(?:AM|PM))\b(?!\s*\d)",
        cleaned,
        re.I,
    )
    if by_clock and re.search(r"\btoday\b|\bminutes?\b|faster delivery", cleaned, re.I):
        clock = _parse_clock_token(by_clock.group(1))
        if clock and within_two_hours(clock):
            return f"by {by_clock.group(1).upper()}"

    if re.search(r"\b(?:flipkart\s+)?minutes\b", cleaned, re.I) and re.search(r"\btoday\b", cleaned, re.I):
        if re.search(r"\b(?:minutes?|mins?|hour|hr|\d+\s*AM|\d+\s*PM)\b", cleaned, re.I):
            return cleaned[:80]
    return None


def minutes_delivery_widget_present(raw: str) -> bool:
    """True when page/fetch includes the Minutes SLA widget stubs."""
    if "minutes_delivery_sla" in raw:
        return True
    if "default_fk_pp_delivery_widget_minutes_delivery" in raw:
        return True
    if "TruckIconMoped" in raw and '"text": "Delivery in"' in raw:
        return True
    return bool(re.search(r'"theme"\s*:\s*"Minutes"', raw))


def minutes_express_signal(raw: str) -> bool:
    """True when Flipkart marks the listing as express/Minutes-capable for this pin.

    Informational only — ExpressIconBold + Minutes widget stubs appear even when
    the UI shows Not deliverable / Select delivery location, so they must NOT be
    enough on their own to count as a hit.
    """
    return "ExpressIconBold" in raw and minutes_delivery_widget_present(raw)


def interpret_minutes_page(
    payload: dict[str, Any],
    pincode: str,
    place: str = "",
    now: datetime | None = None,
) -> dict[str, Any]:
    """Minutes = Buy now/Buy at AND a same-day ≤2h delivery promise in page text."""
    raw = json.dumps(payload)
    types = set(re.findall(r'"productActionButtonType"\s*:\s*"([^"]+)"', raw))
    has_buy = "BUY_NOW" in types or bool(re.search(r'"text"\s*:\s*"Buy at', raw))
    empty = {
        "pincode": pincode,
        "place": place,
        "channel": "minutes",
        "actionTypes": sorted(types),
        "seller": "XONIGHT E-Commerce" if "XONIGHT" in raw else None,
        "listingId": None,
        "title": None,
        "price": None,
        "mrp": None,
    }
    if "CHANGE_ADDRESS" in types:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": None,
            "delivery": None,
            "shipment": None,
            "reasons": ["CHANGE_ADDRESS"],
        }
    # Location/update often sticks the pin but not the hyperlocal address — page
    # then shows this picker CTA with no Minutes SLA. Caller should re-set location.
    # Only treat the visible text node as the soft-miss signal (not random HTML).
    select_location = bool(re.search(r'"text"\s*:\s*"Select delivery location"', raw, re.I))
    if not has_buy:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": None,
            "delivery": None,
            "shipment": None,
            "reasons": ["NO_BUY_CTA"],
        }

    texts = re.findall(r'"text"\s*:\s*"([^"]{1,120})"', raw)
    promise = None
    for text in texts:
        # Epoch / placeholder dates are never a Minutes promise.
        if "1970" in text:
            continue
        promise = minutes_promise_from_text(text, now=now)
        if promise:
            break
    if not promise:
        # Sellers-style copy sometimes lands outside plain text nodes.
        for match in re.finditer(r"Faster delivery by [^\"\\]{0,40}Today", raw, re.I):
            promise = minutes_promise_from_text(match.group(0), now=now)
            if promise:
                break
    if not promise:
        return {
            **empty,
            "status": "not_deliverable",
            "serviceable": False,
            "availability": "AVAILABLE" if has_buy else None,
            "delivery": None,
            "shipment": None,
            "reasons": ["SELECT_LOCATION"] if select_location else ["NO_MINUTES_PROMISE"],
        }
    return {
        **empty,
        "status": "deliverable",
        "serviceable": True,
        "availability": "AVAILABLE",
        "delivery": (
            promise
            if "minute" in promise.lower() or "faster" in promise.lower() or promise == "Flipkart Minutes"
            else f"Flipkart Minutes · {promise}"
        ),
        "shipment": "minutes",
        "reasons": [],
    }


def _request_headers(*, json_body: bool = True) -> dict[str, str]:
    headers = {
        "Accept": "*/*",
        "Accept-Encoding": "identity",
        "User-Agent": USER_AGENT,
        "X-User-Agent": USER_AGENT + " FKUA/website/42/website/Desktop",
        "Origin": "https://www.flipkart.com",
        "Referer": "https://www.flipkart.com/",
    }
    if json_body:
        headers["Content-Type"] = "application/json"
    return headers


def product_page_uri(pid: str, lid: str | None, marketplace: str, page_url: str | None = None) -> str:
    path = "/a/p/itm"
    if page_url:
        parsed = urlparse(page_url)
        if parsed.path:
            path = parsed.path
    query = f"pid={pid}&marketplace={marketplace}"
    if lid:
        query = f"pid={pid}&lid={lid}&marketplace={marketplace}"
    return f"{path}?{query}"


def _client_kwargs(proxy: str | None, timeout: float, max_connections: int) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "headers": _request_headers(),
        "timeout": httpx.Timeout(timeout),
        "follow_redirects": True,
        "limits": httpx.Limits(
            max_connections=max(4, max_connections),
            max_keepalive_connections=max(2, min(max_connections, 20)),
            keepalive_expiry=30.0,
        ),
    }
    if proxy:
        kwargs["proxy"] = proxy
    return kwargs


# Flipkart serves each pin from a data centre; host prefix "<dc>.rome.api" is the
# DC id. A wrong DC answers HTTP 406 / ERROR_CODE 2000 "DC Change" with the right
# id in RESPONSE.id (or META_INFO.dcInfo.id) — see PinScout lib/stores/flipkart.js.
_DC_BY_PIN: dict[str, str] = {}
NO_RETRY_4XX = {400, 401, 403, 404}
# Cap chained 406 "DC Change" hops per request (PinScout follows until settled).
MAX_DC_HOPS = 3


def parse_dc_change(status: int, text: str) -> str | None:
    """Return the new DC id from a 406 "DC Change" body, else None."""
    if status != 406 or not text:
        return None
    try:
        payload = json.loads(text)
    except (json.JSONDecodeError, TypeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get("ERROR_CODE") not in (2000, "2000") and not re.search(
        r"DC Change", str(payload.get("ERROR_MESSAGE") or ""), re.I
    ):
        return None
    response = payload.get("RESPONSE")
    dc_id = response.get("id") if isinstance(response, dict) else None
    if dc_id in (None, ""):
        meta = payload.get("META_INFO")
        dc_info = meta.get("dcInfo") if isinstance(meta, dict) else None
        dc_id = dc_info.get("id") if isinstance(dc_info, dict) else None
    value = str(dc_id).strip() if dc_id not in (None, "") else ""
    return value if re.fullmatch(r"[A-Za-z0-9-]{1,16}", value) else None


def rome_url_for_dc(url: str, dc_id: str) -> str:
    """Same path/query on https://<dc_id>.rome.api.flipkart.com."""
    parsed = urlparse(url)
    return parsed._replace(scheme="https", netloc=f"{dc_id}.rome.api.flipkart.com").geturl()


def _dc_routable(url: str) -> bool:
    # location/update must stay on www (session pin stickiness, see LOCATION_UPDATE_URL).
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if url.startswith(LOCATION_UPDATE_URL) or not parsed.path.startswith("/api/"):
        return False
    return host == "www.flipkart.com" or host.endswith(".rome.api.flipkart.com")


def _body_pincode(body: dict[str, Any] | None) -> str | None:
    context = (body or {}).get("locationContext")
    pin = context.get("pincode") if isinstance(context, dict) else None
    return str(pin) if pin else None


class FlipkartSession:
    """One httpx client + cookie jar for the warm → location → page/fetch chain."""

    def __init__(self, client: httpx.AsyncClient, gate: RateGate) -> None:
        self.client = client
        self.gate = gate
        self.warmed_pid: str | None = None
        self.bound_pincode: str | None = None

    def reset_location(self) -> None:
        """Drop cookies so a prior Minutes pin cannot bleed into the next pin.

        Reusing a session after a real Minutes hit (e.g. BTM 560076) makes the
        next pin (e.g. Balewadi 411045) falsely return BUY_NOW + Minutes SLA
        until location cookies are cleared.
        """
        self.client.cookies.clear()
        self.warmed_pid = None
        self.bound_pincode = None

    async def call(
        self,
        method: str,
        url: str,
        body: dict[str, Any] | None = None,
        *,
        expect_json: bool = True,
        attempts: int = 3,
    ) -> Any:
        last_error = "request failed"
        pin = _body_pincode(body)
        routable = _dc_routable(url)
        if routable and pin and pin in _DC_BY_PIN:
            url = rome_url_for_dc(url, _DC_BY_PIN[pin])
        for attempt in range(attempts):
            await self.gate.wait()
            headers = _request_headers(json_body=body is not None)
            try:
                response = await self.client.request(method, url, json=body, headers=headers)
                # Follow chained 406 DC Change hops (wrong cache / multi-hop).
                hops = 0
                while (
                    routable
                    and hops < MAX_DC_HOPS
                    and response.status_code == 406
                ):
                    dc_id = parse_dc_change(response.status_code, response.text)
                    if not dc_id:
                        break
                    hops += 1
                    url = rome_url_for_dc(url, dc_id)
                    if pin:
                        _DC_BY_PIN[pin] = dc_id
                    _trace(f"  → {pin or '?'}: 406 DC Change — retry on {dc_id}.rome (hop {hops})")
                    await self.gate.wait()
                    response = await self.client.request(method, url, json=body, headers=headers)
            except httpx.HTTPError as error:
                last_error = str(error)
                if attempt + 1 < attempts:
                    await asyncio.sleep(0.4 * (attempt + 1))
                continue
            if response.status_code == 429:
                await self.gate.trip(parse_retry_after(response.headers.get("Retry-After")), attempt)
                last_error = "HTTP Error 429: Too Many Requests"
                continue
            if response.status_code >= 400:
                last_error = f"HTTP Error {response.status_code}: {response.reason_phrase}"
                if response.status_code in NO_RETRY_4XX and attempt >= 1:
                    break
                if attempt + 1 < attempts:
                    await asyncio.sleep(0.4 * (attempt + 1))
                continue
            if not expect_json:
                return response.text
            try:
                parsed = response.json()
            except json.JSONDecodeError as error:
                last_error = str(error)
                if attempt + 1 < attempts:
                    await asyncio.sleep(0.4 * (attempt + 1))
                continue
            if not isinstance(parsed, dict):
                last_error = "payload was not an object"
                if attempt + 1 < attempts:
                    await asyncio.sleep(0.4 * (attempt + 1))
                continue
            return parsed
        raise RuntimeError(last_error)

    async def warm(self, pid: str, lid: str | None = None) -> None:
        # Location cookies only stick after a product-page hit.
        query = f"pid={pid}&marketplace=FLIPKART"
        if lid:
            query = f"pid={pid}&lid={lid}&marketplace=FLIPKART"
        try:
            await self.call(
                "GET",
                f"https://www.flipkart.com/a/p/itmf4zggnqfxythw?{query}",
                expect_json=False,
            )
            self.warmed_pid = pid
        except RuntimeError:
            pass

    async def ensure_warm(self, pid: str, lid: str | None = None) -> None:
        if self.warmed_pid != pid:
            await self.warm(pid, lid)

    async def set_location(self, place: dict[str, Any]) -> bool:
        body = location_body_for_place(place)
        if not body:
            return False
        try:
            await self.call("POST", LOCATION_UPDATE_URL, body)
            return True
        except RuntimeError:
            return False

    async def bind_location(self, place: dict[str, Any], pid: str, lid: str | None = None) -> bool:
        """Stick hyperlocal pin+area: one location/update, then product GET to seal cookies."""
        pin = str(place.get("pincode") or "").strip()
        # Switching pins on a hot jar keeps the previous Minutes SLA — always reset.
        if self.bound_pincode and pin and pin != self.bound_pincode:
            self.reset_location()
        ok = await self.set_location(place)
        if not ok:
            return False
        await self.warm(pid, lid)
        self.bound_pincode = pin or self.bound_pincode
        return True


class SessionPool:
    """Bounded pool of persistent Flipkart sessions (one cookie jar each)."""

    def __init__(self, size: int, gate: RateGate, proxy: str | None, timeout: float) -> None:
        self.gate = gate
        self._queue: asyncio.Queue[FlipkartSession] = asyncio.Queue()
        self._clients: list[httpx.AsyncClient] = []
        for _ in range(max(1, size)):
            client = httpx.AsyncClient(**_client_kwargs(proxy, timeout, max_connections=size * 2))
            self._clients.append(client)
            self._queue.put_nowait(FlipkartSession(client, gate))

    async def checkout(self) -> FlipkartSession:
        return await self._queue.get()

    def checkin(self, session: FlipkartSession) -> None:
        self._queue.put_nowait(session)

    async def aclose(self) -> None:
        for client in self._clients:
            await client.aclose()


async def fetch_sellers_channel(
    session: FlipkartSession,
    pid: str,
    lid: str | None,
    pincode: str,
    place: str = "",
    latitude: float | None = None,
    longitude: float | None = None,
) -> dict[str, Any]:
    context: dict[str, str] = {"productId": pid}
    if lid:
        context["listingId"] = lid
    location_context: dict[str, Any] = {"pincode": pincode}
    if latitude is not None and longitude is not None:
        location_context["geoLocation"] = {"latitude": float(latitude), "longitude": float(longitude)}
    try:
        payload = await session.call(
            "POST",
            SELLERS_URL,
            {"requestContext": context, "locationContext": location_context},
        )
        row = interpret_sellers_payload(payload, pincode, place)
        row["channel"] = "flipkart"
        return row
    except RuntimeError as error:
        return {
            "pincode": pincode,
            "place": place,
            "status": "error",
            "serviceable": False,
            "channel": "flipkart",
            "error": str(error),
        }


async def fetch_flipkart_page_stock_channel(
    session: FlipkartSession,
    pid: str,
    lid: str | None,
    place: dict[str, Any],
    page_url: str | None = None,
    bind_gate: asyncio.Semaphore | None = None,
) -> dict[str, Any]:
    """page/fetch buy-box for one PIN — fallback when product-sellers is an empty stub."""
    pincode = str(place.get("pincode") or "")
    label = str(place.get("place") or "")
    location_context: dict[str, Any] = {"pincode": pincode}
    if place.get("latitude") is not None and place.get("longitude") is not None:
        try:
            location_context["geoLocation"] = {
                "latitude": float(place["latitude"]),
                "longitude": float(place["longitude"]),
            }
        except (TypeError, ValueError):
            pass

    async def run() -> dict[str, Any]:
        # Same pin bind as banner channel — reset_location() cleared the jar above.
        await session.ensure_warm(pid, lid)
        await session.set_location(place)
        payload = await session.call(
            "POST",
            PAGE_FETCH_URL,
            {
                "pageUri": product_page_uri(pid, lid, MARKET_FLIPKART, page_url),
                "locationContext": location_context,
                "pageContext": {"trackingContext": {"context": {}}, "networkSpeed": 10000},
            },
        )
        return interpret_flipkart_page_stock(payload, pincode, label)

    try:
        if bind_gate is not None:
            async with bind_gate:
                return await run()
        return await run()
    except RuntimeError as error:
        return {
            "pincode": pincode,
            "place": label,
            "status": "error",
            "serviceable": False,
            "channel": "flipkart",
            "source": "page_fetch",
            "error": str(error),
            "mapsUrl": maps_url_for_pincode(pincode, label) if len(pincode) == 6 else None,
            "coordSource": "pincode" if len(pincode) == 6 else None,
        }


async def fetch_minutes_channel(
    session: FlipkartSession,
    pid: str,
    lid: str | None,
    place: dict[str, Any],
    page_url: str | None = None,
) -> dict[str, Any]:
    pincode = str(place.get("pincode") or "")
    label = str(place.get("place") or "")
    area = str(place.get("areaName") or label)
    address = str(place.get("addressLine") or area or label)
    location_context: dict[str, Any] = {"pincode": pincode}
    if place.get("latitude") is not None and place.get("longitude") is not None:
        location_context["geoLocation"] = {
            "latitude": float(place["latitude"]),
            "longitude": float(place["longitude"]),
        }
    try:
        payload = await session.call(
            "POST",
            PAGE_FETCH_URL,
            {
                "pageUri": product_page_uri(pid, lid, MARKET_FLIPKART, page_url),
                "locationContext": location_context,
                "pageContext": {"trackingContext": {"context": {}}, "networkSpeed": 10000},
            },
        )
        row = interpret_minutes_page(payload, pincode, label)
        row["area"] = area
        row["address"] = address
        if place.get("latitude") is not None and place.get("longitude") is not None:
            lat_f = float(place["latitude"])
            lng_f = float(place["longitude"])
            row["latitude"] = lat_f
            row["longitude"] = lng_f
            row["mapsUrl"] = str(place.get("mapsUrl") or maps_url(lat_f, lng_f, address))
            if place.get("coordSource"):
                row["coordSource"] = place.get("coordSource")
        return row
    except RuntimeError as error:
        out: dict[str, Any] = {
            "pincode": pincode,
            "place": label,
            "area": area,
            "address": address,
            "status": "error",
            "serviceable": False,
            "channel": "minutes",
            "actionTypes": [],
            "error": str(error),
        }
        if place.get("latitude") is not None and place.get("longitude") is not None:
            try:
                lat_f = float(place["latitude"])
                lng_f = float(place["longitude"])
                out["latitude"] = lat_f
                out["longitude"] = lng_f
                out["mapsUrl"] = str(place.get("mapsUrl") or maps_url(lat_f, lng_f, address))
            except (TypeError, ValueError):
                pass
        return out


def _trace(message: str) -> None:
    """Always-on stderr progress (flush so pipes/tee show live)."""
    print(message, file=sys.stderr, flush=True)


async def fetch_minutes_for_pincode(
    session: FlipkartSession,
    pid: str,
    lid: str | None,
    place: dict[str, Any],
    page_url: str | None = None,
    bind_gate: asyncio.Semaphore | None = None,
) -> dict[str, Any]:
    """Try QCM-seeded areas under the pin; first Minutes hit wins.

    Uses only places-file areas (no invented localities). One bind+fetch per area,
    with a single short-address rebind when Flipkart returns Select delivery location.
    Cookie jar is cleared before each pin so a prior Minutes hit cannot bleed.
    """
    pincode = str(place.get("pincode") or "")
    label = str(place.get("place") or "")
    state = str(place.get("state") or "")
    # Critical: pooled workers reuse clients across pins. Without a reset,
    # Bangalore Minutes cookies make Pune/Balewadi look deliverable.
    session.reset_location()
    _trace(f"  → {pincode} {label}: resolving areas…")
    points = await asyncio.to_thread(area_points, place)
    last: dict[str, Any] = {
        "pincode": pincode,
        "place": label,
        "status": "not_deliverable",
        "serviceable": False,
        "channel": "minutes",
        "area": None,
        "address": None,
        "areasChecked": 0,
        "reasons": ["NO_AREA_POINTS"] if not points else ["NO_MINUTES_AREA"],
    }
    if not points:
        _trace(f"  → {pincode} {label}: no area points")
        return last
    _trace(f"  → {pincode} {label}: {len(points)} QCM areas")
    gate = bind_gate or asyncio.Semaphore(4)
    soft_rebind = {"CHANGE_ADDRESS", "SELECT_LOCATION"}

    def short_address(name: str) -> str | None:
        short = re.sub(r"\b(BDA Layout|Layout|Stage|Phase|Sector)\b", " ", name, flags=re.I)
        short = re.sub(r"\s+", " ", short).strip(" ,")
        if not short or short.casefold() == name.casefold():
            return None
        return f"{short}, {label}, {state}".replace(" ,", ",").strip(", ")

    soft_candidates: list[dict[str, Any]] = []

    async def try_area(point: dict[str, Any], index: int, total: int) -> dict[str, Any]:
        name = str(point["name"])
        address = str(point.get("addressLine") or name)
        candidate = dict(place)
        candidate["areaName"] = name
        candidate["addressLine"] = address
        candidate["latitude"] = point["latitude"]
        candidate["longitude"] = point["longitude"]
        if point.get("mapsUrl"):
            candidate["mapsUrl"] = point["mapsUrl"]
        if point.get("coordSource"):
            candidate["coordSource"] = point["coordSource"]
        _trace(
            f"  → {pincode} {label}: area {index}/{total} "
            f"{address} ({point['latitude']:.4f},{point['longitude']:.4f})"
        )
        async with gate:
            ok = await session.bind_location(candidate, pid, lid)
        if not ok:
            _trace(f"  → {pincode}: location/update failed for {name}")
        row = await fetch_minutes_channel(session, pid, lid, candidate, page_url)
        reasons = set(row.get("reasons") or [])
        # One recovery only: short QCM token + rebind when location did not stick.
        if row.get("status") != "deliverable" and reasons & soft_rebind:
            alt = short_address(name)
            if alt and alt.casefold() != address.casefold():
                _trace(f"  → {pincode}: re-bind short address {alt}")
                candidate["addressLine"] = alt
                async with gate:
                    await session.bind_location(candidate, pid, lid)
                row = await fetch_minutes_channel(session, pid, lid, candidate, page_url)
                reasons = set(row.get("reasons") or [])
        if row.get("status") == "error" and "429" in str(row.get("error") or ""):
            _trace(f"  → {pincode}: 429 on area {name} — retry once")
            async with gate:
                await session.bind_location(candidate, pid, lid)
            row = await fetch_minutes_channel(session, pid, lid, candidate, page_url)
            reasons = set(row.get("reasons") or [])
        if row.get("status") != "deliverable" and reasons & soft_rebind:
            soft_candidates.append(dict(candidate))
        detail = (
            row.get("delivery")
            or row.get("error")
            or ",".join(row.get("reasons") or [])
            or row.get("status")
        )
        _trace(f"  ← {pincode} area={name}  {row.get('status')}  {detail}")
        return row

    for index, point in enumerate(points, start=1):
        row = await try_area(point, index, len(points))
        row["areasChecked"] = (last.get("areasChecked") or 0) + 1
        last = row
        if row.get("status") == "deliverable":
            remember_flipkart_verified_hit(row)
            return row

    # Priority pins: one quiet accuracy retry after SELECT_LOCATION / bind flake.
    # Fresh warm+bind on the soft-miss candidates (Flipkart sometimes drops geo).
    if (
        last.get("status") != "deliverable"
        and pincode in PRIORITY_RETRY_PINS
        and soft_candidates
        and set(last.get("reasons") or []) & soft_rebind
    ):
        _trace(f"  → {pincode}: soft-miss accuracy retry ({len(soft_candidates)} candidates)")
        await session.warm(pid, lid)
        for candidate in soft_candidates[:MAX_AREAS_PER_PIN]:
            async with gate:
                await session.bind_location(candidate, pid, lid)
            row = await fetch_minutes_channel(session, pid, lid, candidate, page_url)
            row["areasChecked"] = (last.get("areasChecked") or 0) + 1
            last = row
            detail = (
                row.get("delivery")
                or row.get("error")
                or ",".join(row.get("reasons") or [])
                or row.get("status")
            )
            _trace(
                f"  ← {pincode} retry area={candidate.get('areaName')}  "
                f"{row.get('status')}  {detail}"
            )
            if row.get("status") == "deliverable":
                remember_flipkart_verified_hit(row)
                return row
    return last


async def fetch_product_metadata(
    session: FlipkartSession,
    pid: str,
    lid: str | None,
) -> dict[str, Any]:
    try:
        return await fetch_sellers_channel(session, pid, lid, "110001", "Delhi")
    except Exception:
        return {}


async def fetch_pincode(
    *,
    sessions: SessionPool,
    pid: str,
    lid: str | None,
    place: dict[str, Any],
    page_url: str | None,
    channels: tuple[str, ...],
    bind_gate: asyncio.Semaphore | None = None,
    sellers_page_fallback: bool = True,
) -> dict[str, Any]:
    pincode = str(place.get("pincode") or "")
    label = str(place.get("place") or "")
    rows: list[dict[str, Any]] = []
    # One cookie jar per in-flight pin — Flipkart sellers and Minutes share it.
    session = await sessions.checkout()
    try:
        # Drop prior Minutes location cookies so the next sellers call is clean.
        session.reset_location()
        if "banner" in channels:
            rows.append(
                await fetch_banner_channel(
                    session, pid, lid, place, page_url, bind_gate=bind_gate
                )
            )
        if "flipkart" in channels:
            lat = place.get("latitude")
            lng = place.get("longitude")
            sellers_row = await fetch_sellers_channel(
                session,
                pid,
                lid,
                pincode,
                label,
                latitude=float(lat) if lat is not None else None,
                longitude=float(lng) if lng is not None else None,
            )
            # product-sellers sometimes returns an empty stub while the live PDP
            # buy box is still Buy Now (e.g. BUZZINDIA nationwide listings).
            # Limit page/fetch to metro/NCR pins — full 144 was timing out the UI.
            if (
                sellers_page_fallback
                and sellers_row_is_empty_stub(sellers_row)
                and place_allows_sellers_page_fallback(place)
            ):
                sellers_row = await fetch_flipkart_page_stock_channel(
                    session, pid, lid, place, page_url, bind_gate=bind_gate
                )
            rows.append(enrich_row_from_place(sellers_row, place))

        if "minutes" in channels:
            _trace(f"▶ start {pincode} {label} (minutes)")
            rows.append(
                await fetch_minutes_for_pincode(
                    session, pid, lid, place, page_url, bind_gate=bind_gate
                )
            )
    finally:
        sessions.checkin(session)

    return merge_pincode_results(rows, pincode, label)


def _emit_progress(event: dict[str, Any]) -> None:
    """Machine-readable progress for the DealRadar UI (NDJSON over stderr)."""
    payload = {"type": "progress", **event}
    print("PROGRESS\t" + json.dumps(payload, separators=(",", ":")), file=sys.stderr, flush=True)


def _log_progress(
    done: int,
    total: int,
    hits: int,
    errors: int,
    started: float,
    row: dict[str, Any],
) -> None:
    elapsed = time.monotonic() - started
    area = row.get("area")
    area_bit = f"  area={area}" if area else ""
    checked = row.get("areasChecked")
    areas_bit = f"  areas={checked}" if checked is not None else ""
    delivery = row.get("delivery") or row.get("error") or row.get("status")
    print(
        f"[{done}/{total}  hits={hits}  err={errors}  {elapsed:5.1f}s]  "
        f"{row.get('pincode')}  {row.get('place') or '-'}{area_bit}{areas_bit}  "
        f"{row.get('status')}  {delivery}",
        file=sys.stderr,
        flush=True,
    )
    event: dict[str, Any] = {
        "done": done,
        "total": total,
        "hits": hits,
        "errors": errors,
        "elapsedSec": round(elapsed, 1),
        "pincode": row.get("pincode"),
        "place": row.get("place") or "",
        "area": area,
        "status": row.get("status"),
        "delivery": row.get("delivery"),
    }
    if row.get("status") == "deliverable":
        event["hit"] = {
            "pincode": row.get("pincode"),
            "place": row.get("place") or "",
            "area": row.get("area"),
            "address": row.get("address"),
            "latitude": row.get("latitude"),
            "longitude": row.get("longitude"),
            "mapsUrl": row.get("mapsUrl"),
            "coordSource": row.get("coordSource"),
            "delivery": row.get("delivery"),
            "channel": row.get("channel") or "minutes",
            "availability": row.get("availability"),
            "shipment": row.get("shipment"),
            "seller": row.get("seller"),
            "price": row.get("price"),
        }
    _emit_progress(event)


def _area_coord_count(place: dict[str, Any]) -> int:
    count = 0
    for area in place.get("areas") or []:
        if not isinstance(area, dict):
            continue
        if area.get("latitude") is None or area.get("longitude") is None:
            continue
        count += 1
    return count


def prioritize_minutes_places(places: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Check dense metro store pins first so the UI can surface hits before deadline."""
    boost = {
        "bangalore": 120,
        "bengaluru": 120,
        "delhi": 110,
        "mumbai": 110,
        "hyderabad": 100,
        "chennai": 100,
        "kolkata": 95,
        "pune": 95,
        "gurgaon": 90,
        "gurugram": 90,
        "noida": 90,
        "ghaziabad": 85,
        "faridabad": 85,
        "thane": 80,
        "ahmedabad": 80,
        "jaipur": 75,
        "lucknow": 70,
        "chandigarh": 70,
    }
    # Known Minutes-live pins for the Titan listing — surface early in the UI.
    pin_boost = {
        "560076": 50,
        "560078": 45,
        "560068": 20,
        "560029": 10,
        "560095": 10,
    }

    def score(place: dict[str, Any]) -> tuple[int, int, int, str]:
        city = str(place.get("place") or "").strip().casefold()
        metro = next((value for key, value in boost.items() if key in city), 0)
        pin = str(place.get("pincode") or "")
        metro += pin_boost.get(pin, 0)
        seeded = _area_coord_count(place)
        areas = len(place.get("areas") or [])
        return (-metro, -seeded, -areas, pin)

    return sorted(places, key=score)


def prioritize_ncr_places(places: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Put Delhi / NCR pins first so early-exit can confirm stock quickly."""
    ncr_places = {
        "delhi",
        "new delhi",
        "gurugram",
        "gurgaon",
        "noida",
        "greater noida",
        "ghaziabad",
        "faridabad",
    }

    def score(place: dict[str, Any]) -> tuple[int, str]:
        pin = str(place.get("pincode") or "")
        name = str(place.get("place") or "").strip().lower()
        state = str(place.get("state") or "").strip().lower()
        if pin.startswith("110") or state == "delhi" or name in ncr_places:
            return (0, pin)
        if pin.startswith(("121", "122", "201")) or name in ncr_places:
            return (1, pin)
        return (2, pin)

    return sorted(places, key=score)


def pin_stats_path() -> Path | None:
    """Pin-hit stats file; FLIPKART_PIN_STATS=0/off disables, any other value is a path."""
    raw = (os.environ.get("FLIPKART_PIN_STATS") or "").strip()
    if raw.lower() in {"0", "off", "false", "no"}:
        return None
    return Path(raw) if raw else DEFAULT_PIN_STATS


def _read_pin_stats_unlocked(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        _trace(f"pin stats load failed ({path}): {error} — starting empty")
        return {}
    if not isinstance(data, dict):
        _trace(f"pin stats load failed ({path}): not an object — starting empty")
        return {}
    return data


def load_pin_stats(path: Path | None) -> dict[str, Any]:
    if path is None:
        return {}
    return _read_pin_stats_unlocked(path)


def _write_pin_stats_unlocked(data: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def save_pin_stats(data: dict[str, Any], path: Path | None) -> None:
    """Overwrite stats file (tests / single-writer). Prefer append_pin_hit_events for scans."""
    if path is None:
        return
    try:
        _write_pin_stats_unlocked(data, path)
    except OSError as error:
        _trace(f"pin stats not saved: {error}")


def append_pin_hit_events(
    events: list[tuple[str, str | None]],
    path: Path | None,
) -> None:
    """Lock, reload disk, replay this run's hits, write — safe under parallel scans."""
    if path is None or not events:
        return
    lock_path = path.with_suffix(path.suffix + ".lock")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(lock_path, "a+", encoding="utf-8") as lockf:
            if fcntl is not None:
                fcntl.flock(lockf.fileno(), fcntl.LOCK_EX)
            try:
                data = _read_pin_stats_unlocked(path)
                for pin, pid in events:
                    record_pin_hit(data, pin, pid)
                _write_pin_stats_unlocked(data, path)
            finally:
                if fcntl is not None:
                    fcntl.flock(lockf.fileno(), fcntl.LOCK_UN)
    except OSError as error:
        _trace(f"pin stats not saved: {error}")


def should_record_pin_hit(
    *,
    stats_enabled: bool,
    page_seller: str | None,
    channel: str,
    status: str,
    pincode: Any,
) -> bool:
    """Only Flipkart seller-matched deliverable pins feed adaptive order."""
    return (
        stats_enabled
        and bool(page_seller)
        and channel == "flipkart"
        and status == "deliverable"
        and pincode not in (None, "", "?")
    )


def _decay(age_seconds: float) -> float:
    half_life = PIN_STATS_HALF_LIFE_DAYS * 86400.0
    return 0.5 ** (max(0.0, age_seconds) / half_life)


def record_pin_hit(stats: dict[str, Any], pincode: str, pid: str | None = None, now: float | None = None) -> None:
    """Bump a pin's decayed hit score (deliverable + seller-matched rows only)."""
    when = time.time() if now is None else now
    entry = stats.setdefault(str(pincode), {})
    last = float(entry.get("lastHitTs") or when)
    entry["score"] = float(entry.get("score") or 0.0) * _decay(when - last) + 1.0
    entry["hits"] = int(entry.get("hits") or 0) + 1
    entry["lastHitTs"] = when
    entry["last_hit"] = datetime.fromtimestamp(when, timezone.utc).isoformat()
    if pid:
        pids = entry.setdefault("pids", {})
        pids[pid] = int(pids.get(pid) or 0) + 1


def pin_hit_score(stats: dict[str, Any], pincode: str, now: float | None = None) -> float:
    entry = stats.get(str(pincode))
    if not isinstance(entry, dict):
        return 0.0
    when = time.time() if now is None else now
    try:
        return float(entry.get("score") or 0.0) * _decay(when - float(entry.get("lastHitTs") or when))
    except (TypeError, ValueError):
        return 0.0


def prioritize_by_pin_stats(
    places: list[dict[str, Any]],
    stats: dict[str, Any],
    now: float | None = None,
) -> list[dict[str, Any]]:
    """Recent-hit pins first; stable sort keeps the existing (NCR-first) order for ties/unknown."""
    if not stats:
        return places
    return sorted(places, key=lambda place: -pin_hit_score(stats, str(place.get("pincode") or ""), now))


async def check_places_async(
    pid: str,
    lid: str | None,
    places: list[dict[str, Any]],
    workers: int,
    page_url: str | None = None,
    channels: tuple[str, ...] = ("flipkart", "minutes"),
    max_seconds: float | None = None,
    page_seller: str | None = None,
    stop_after_matched: int | None = None,
    adaptive_order: bool = True,
    gate: RateGate | None = None,
) -> tuple[list[dict[str, Any]], bool, bool]:
    """Return (rows, complete, early_exit).

    complete=False when stopped by max_seconds or stop_after_matched.
    early_exit=True only for stop_after_matched (seller-matched hits).

    When page_seller is set (SuperCoins-eligible Flipkart), demote mismatched
    sellers before progress hits so notifies match the yellow-banner buy-box.

    stop_after_matched only applies when page_seller is set — otherwise Node may
    filter sellers and falsely see OOS after a short any-seller sample.

    Pass a shared ``gate`` so metadata probe + pin scan share one 429 pause.
    """
    if "minutes" in channels:
        places = apply_verified_coords_to_places(places)
        places = prioritize_minutes_places(places)
        verified_n = sum(
            1
            for place in places
            for area in place.get("areas") or []
            if isinstance(area, dict) and area.get("coordSource") == "flipkart-verified"
        )
        if verified_n:
            _trace(f"Flipkart-verified area overlays: {verified_n}")
    elif channels in {("flipkart",), ("banner",)}:
        places = prioritize_ncr_places(places)
    stats_path = pin_stats_path() if adaptive_order else None
    pin_stats = load_pin_stats(stats_path)
    if channels == ("flipkart",) and pin_stats:
        places = prioritize_by_pin_stats(places, pin_stats)

    hit_events: list[tuple[str, str | None]] = []
    total = len(places)
    concurrency = max(1, workers)
    channel_label = "+".join(channels)
    proxy = optional_proxy_url()
    gate = gate or RateGate()
    deadline = (time.monotonic() + max_seconds) if max_seconds and max_seconds > 0 else None
    # Seller-matched early exit only — see docstring.
    effective_stop_after = (
        stop_after_matched
        if stop_after_matched and stop_after_matched > 0 and page_seller
        else None
    )
    print(
        f"Scanning {total} pincodes  channel={channel_label}  concurrency={concurrency}"
        + (f"  proxy={proxy}" if proxy else "  proxy=off")
        + "  cache=off"
        + (f"  max_seconds={int(max_seconds)}" if deadline else "")
        + (f"  stop_after_matched={effective_stop_after}" if effective_stop_after else ""),
        file=sys.stderr,
        flush=True,
    )
    _emit_progress(
        {
            "done": 0,
            "total": total,
            "hits": 0,
            "errors": 0,
            "elapsedSec": 0,
            "pincode": None,
            "place": "",
            "area": None,
            "status": "starting",
            "delivery": None,
            "channel": channel_label,
        }
    )

    results: list[dict[str, Any]] = []
    done = 0
    hits = 0
    errors = 0
    started = time.monotonic()
    complete = True
    early_exit = False
    sem = asyncio.Semaphore(concurrency)
    timeout = 12.0

    # Per-worker cookie jars for Flipkart sellers and Minutes (avoids shared-jar races).
    sessions = SessionPool(concurrency, gate, proxy, timeout)
    # Cap concurrent location/update so Flipkart does not drop binds.
    # Minutes stays tight (4). Banner probe can run much hotter (near worker count).
    if "minutes" in channels:
        bind_gate: asyncio.Semaphore | None = asyncio.Semaphore(4)
    elif "banner" in channels:
        bind_gate = asyncio.Semaphore(min(24, concurrency))
    else:
        bind_gate = None
    # page/fetch fallback only on metro/NCR pins within city lists. Skip deep
    # all-India sweeps — too slow when sellers is stubby everywhere.
    sellers_page_fallback = "flipkart" in channels and total <= 400
    if sellers_page_fallback:
        metro_n = sum(1 for place in places if place_allows_sellers_page_fallback(place))
        _trace(
            "flipkart sellers empty-stub → page/fetch buy-box fallback "
            f"on metro/NCR only ({metro_n}/{total} pins)"
        )
    in_flight = 0
    in_flight_lock = asyncio.Lock()
    stop_heartbeat = asyncio.Event()

    async def heartbeat() -> None:
        while not stop_heartbeat.is_set():
            try:
                await asyncio.wait_for(stop_heartbeat.wait(), timeout=10.0)
                return
            except asyncio.TimeoutError:
                async with in_flight_lock:
                    active = in_flight
                elapsed = time.monotonic() - started
                _trace(
                    f"… heartbeat {elapsed:5.1f}s  done={done}/{total}  "
                    f"in_flight={active}  hits={hits}  err={errors}  "
                    f"rate_trips={gate.trips}"
                )

    try:
        hb_task = asyncio.create_task(heartbeat())

        async def one(place: dict[str, Any]) -> dict[str, Any]:
            nonlocal in_flight
            async with sem:
                async with in_flight_lock:
                    in_flight += 1
                try:
                    return await fetch_pincode(
                        sessions=sessions,
                        pid=pid,
                        lid=lid,
                        place=place,
                        page_url=page_url,
                        channels=channels,
                        bind_gate=bind_gate,
                        sellers_page_fallback=sellers_page_fallback,
                    )
                finally:
                    async with in_flight_lock:
                        in_flight -= 1

        def accept(row: dict[str, Any]) -> None:
            nonlocal done, hits, errors
            # Seller lock during emit (deep stream) — same rule as final filter.
            row_channel = str(row.get("channel") or "")
            if not row_channel and channels == ("flipkart",):
                row_channel = "flipkart"
            if not row_channel and channels == ("banner",):
                row_channel = "banner"
            locked = apply_page_seller_to_row(row, page_seller, channel=row_channel)
            results.append(locked)
            done += 1
            status = str(locked.get("status") or "?")
            if status == "deliverable":
                hits += 1
                # Seller lock already demoted mismatches; only Flipkart matched hits.
                if should_record_pin_hit(
                    stats_enabled=stats_path is not None,
                    page_seller=page_seller,
                    channel=row_channel,
                    status=status,
                    pincode=locked.get("pincode"),
                ):
                    hit_events.append((str(locked["pincode"]), pid))
            elif status == "error":
                errors += 1
            _log_progress(done, total, hits, errors, started, locked)

        async def cancel_pending(reason: str) -> None:
            nonlocal complete
            complete = False
            elapsed = time.monotonic() - started
            _trace(
                f"⏹ {reason} after {elapsed:.1f}s — "
                f"returning {done}/{total} partial results (hits={hits})"
            )
            _emit_progress(
                {
                    "done": done,
                    "total": total,
                    "hits": hits,
                    "errors": errors,
                    "elapsedSec": round(elapsed, 1),
                    "pincode": None,
                    "place": "",
                    "area": None,
                    "status": reason,
                    "delivery": None,
                    "partial": True,
                }
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            pending.clear()

        # Fully parallel — NCR / metro pins are already first.
        tasks = [asyncio.create_task(one(place)) for place in places]
        pending = set(tasks)
        while pending:
            if deadline is not None and time.monotonic() >= deadline:
                await cancel_pending("deadline")
                break
            if effective_stop_after is not None and hits >= effective_stop_after:
                early_exit = True
                await cancel_pending("early_exit")
                break
            wait_timeout = None
            if deadline is not None:
                wait_timeout = max(0.05, deadline - time.monotonic())
            done_set, pending = await asyncio.wait(
                pending,
                timeout=wait_timeout,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done_set and deadline is not None and time.monotonic() >= deadline:
                continue
            for task in done_set:
                try:
                    row = task.result()
                except asyncio.CancelledError:
                    continue
                except Exception as error:  # noqa: BLE001 — keep scan alive
                    row = {
                        "pincode": "?",
                        "place": "",
                        "status": "error",
                        "serviceable": False,
                        "error": str(error),
                    }
                accept(row)
            if effective_stop_after is not None and hits >= effective_stop_after and pending:
                early_exit = True
                await cancel_pending("early_exit")
                break
        stop_heartbeat.set()
        await hb_task
    finally:
        stop_heartbeat.set()
        await sessions.aclose()
        if gate.trips:
            _trace(f"rate-limit pauses: {gate.trips}")
        if hit_events:
            append_pin_hit_events(hit_events, stats_path)

    results.sort(key=lambda item: str(item.get("pincode") or ""))
    return results, complete, early_exit


def check_places(
    pid: str,
    lid: str | None,
    places: list[dict[str, Any]],
    workers: int,
    page_url: str | None = None,
    channels: tuple[str, ...] = ("flipkart", "minutes"),
    max_seconds: float | None = None,
    page_seller: str | None = None,
    stop_after_matched: int | None = None,
    adaptive_order: bool = True,
    gate: RateGate | None = None,
) -> list[dict[str, Any]]:
    rows, _complete, _early_exit = asyncio.run(
        check_places_async(
            pid,
            lid,
            places,
            workers,
            page_url,
            channels,
            max_seconds,
            page_seller=page_seller,
            stop_after_matched=stop_after_matched,
            adaptive_order=adaptive_order,
            gate=gate,
        )
    )
    return rows


def summary(
    target: dict[str, str | None],
    results: list[dict[str, Any]],
    meta: dict[str, Any] | None = None,
    channel: str = "both",
    complete: bool = True,
    page_seller: str | None = None,
    has_banner: bool | None = None,
    early_exit: bool = False,
    stop_after_matched: int | None = None,
) -> dict[str, Any]:
    deliverable = [row for row in results if row.get("status") == "deliverable"]
    errors = [row for row in results if row.get("status") == "error"]
    sample = next((row for row in results if row.get("title")), None) or (meta or {})
    phase = "complete" if channel == "both" else channel
    if not complete:
        phase = f"{phase}-partial"
    report_seller = page_seller or sample.get("seller")
    return {
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "pid": target["pid"],
        "lid": target.get("lid"),
        "url": target.get("url"),
        "title": sample.get("title"),
        "seller": report_seller,
        "pageSeller": page_seller,
        "hasBanner": has_banner,
        "price": sample.get("price"),
        "mrp": sample.get("mrp"),
        "channel": channel,
        "phase": phase,
        "complete": complete,
        "earlyExit": early_exit,
        "pinsPartial": not complete,
        "stopAfterMatched": stop_after_matched,
        "checked": len(results),
        "deliverableCount": len(deliverable),
        "errorCount": len(errors),
        "deliverable": [
            {
                "pincode": row["pincode"],
                "place": row.get("place") or "",
                "area": row.get("area"),
                "address": row.get("address"),
                "latitude": row.get("latitude"),
                "longitude": row.get("longitude"),
                "mapsUrl": row.get("mapsUrl")
                or (
                    maps_url(float(row["latitude"]), float(row["longitude"]), str(row.get("address") or ""))
                    if row.get("latitude") is not None and row.get("longitude") is not None
                    else None
                ),
                "coordSource": row.get("coordSource"),
                "delivery": row.get("delivery"),
                "channel": row.get("channel"),
                "availability": row.get("availability"),
                "shipment": row.get("shipment"),
                "seller": row.get("seller") or report_seller,
                "reasons": [
                    reason for reason in (row.get("reasons") or [])
                    if isinstance(reason, str) and reason.strip()
                ],
                # Flipkart sellers pricing is pincode-specific; do not copy a
                # sample city price onto another pin when the row has none.
                "price": (
                    row.get("price")
                    if row.get("price") is not None or channel == "flipkart"
                    else sample.get("price")
                ),
            }
            for row in deliverable
        ],
    }


def render(report: dict[str, Any]) -> str:
    lines = [
        report.get("title") or report["pid"],
        f"pid {report['pid']}  seller {report.get('seller') or '-'}  price {report.get('price') if report.get('price') is not None else '-'}",
        f"deliverable at {report['deliverableCount']} of {report['checked']} checked pincodes"
        + (f"  ({report['errorCount']} errors)" if report["errorCount"] else ""),
    ]
    if not report["deliverable"]:
        lines.append("No checked pincode can receive this listing right now.")
        return "\n".join(lines)
    lines.append("")
    for row in report["deliverable"]:
        place = f"  {row['place']}" if row.get("place") else ""
        area = f" / {row['area']}" if row.get("area") else ""
        address = f"  addr={row['address']}" if row.get("address") else ""
        maps = f"  maps={row['mapsUrl']}" if row.get("mapsUrl") else ""
        channel = f"  [{row['channel']}]" if row.get("channel") else ""
        price = f"  ₹{row['price']}" if isinstance(row.get("price"), int) else ""
        seller = f"  seller={row['seller']}" if row.get("seller") else ""
        reasons = row.get("reasons") if isinstance(row.get("reasons"), list) else []
        reason_bit = f"  reasons={','.join(str(item) for item in reasons if item)}" if reasons else ""
        delivery = f"  {row['delivery']}" if row.get("delivery") else ""
        lines.append(f"{row['pincode']}{place}{area}{address}{maps}{channel}{seller}{price}{reason_bit}{delivery}")
    return "\n".join(lines)


def expand_banner_probe_pins(
    cities_path: Path = DEFAULT_BANNER_PROBE_CITIES,
    all_india_path: Path = DEFAULT_ALL_INDIA_PINS,
) -> list[tuple[str, str]]:
    """All unique pins from india-all for metro + Tier C scan cities (3-digit prefix expand).

    Seed cities come from ``manual-supercoin-scan-city-pincodes.json`` (NCR/metros +
    Tier C allowlist). Each city's seed PIN(s) contribute their 3-digit prefix; every
    matching row in ``india-all-pincodes.csv`` is kept. Overlapping prefixes (e.g.
    Mumbai/Thane ``400``) dedupe to one pin.
    """
    raw = json.loads(cities_path.read_text(encoding="utf-8"))
    if not isinstance(raw, list):
        raise ValueError(f"banner probe cities must be a list: {cities_path}")
    by_place: dict[str, set[str]] = {}
    seed_owner: dict[str, str] = {}
    for item in raw:
        if not isinstance(item, dict):
            continue
        place = str(item.get("place") or "").strip()
        pin = str(item.get("pincode") or "").strip()
        if not place or len(pin) != 6 or not pin.isdigit():
            continue
        by_place.setdefault(place, set()).add(pin)
        seed_owner.setdefault(pin, place)
    if not by_place:
        raise ValueError(f"no banner probe cities in {cities_path}")

    prefixes_by_place = {place: {pin[:3] for pin in pins} for place, pins in by_place.items()}
    wanted_prefixes = set().union(*prefixes_by_place.values())
    by_pref: dict[str, list[str]] = {}
    with all_india_path.open(newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            pin = str(row.get("pincode") or "").strip()
            if len(pin) != 6 or not pin.isdigit():
                continue
            pref = pin[:3]
            if pref in wanted_prefixes:
                by_pref.setdefault(pref, []).append(pin)

    selected: dict[str, str] = {}
    for place in sorted(by_place):
        for pref in sorted(prefixes_by_place[place]):
            for pin in by_pref.get(pref, []):
                if pin in selected:
                    continue
                owner = seed_owner.get(pin)
                if owner and owner != place:
                    continue
                selected[pin] = place
    for place, pins in by_place.items():
        for pin in pins:
            selected.setdefault(pin, place)
    return sorted(selected.items(), key=lambda item: (item[1], item[0]))


def write_banner_probe_pins_csv(
    path: Path = DEFAULT_BANNER_PROBE_PINS,
    cities_path: Path = DEFAULT_BANNER_PROBE_CITIES,
    all_india_path: Path = DEFAULT_ALL_INDIA_PINS,
) -> int:
    """Rewrite ``banner-probe-pincodes.csv`` from the scan-city allowlist + all-India list."""
    rows = expand_banner_probe_pins(cities_path, all_india_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["pincode", "place"])
        writer.writerows(rows)
    return len(rows)


def build_places(args: argparse.Namespace) -> list[dict[str, Any]]:
    places: list[dict[str, Any]] = []
    known = {row["pincode"]: row for row in load_places(Path(args.cities_file))}
    if args.pincode:
        for pin in args.pincode:
            places.append(dict(known.get(pin) or {"pincode": pin, "place": ""}))
    if args.prefix:
        for prefix in args.prefix:
            places.extend(pins_for_prefix(prefix))
    if args.file:
        for line in Path(args.file).read_text(encoding="utf-8").splitlines():
            columns = [column.strip() for column in line.split(",")]
            pin = columns[0] if columns else ""
            if pin and not pin.lower().startswith("pincode"):
                base = dict(known.get(pin) or {"pincode": pin, "place": columns[1] if len(columns) > 1 else ""})
                if len(columns) > 1 and not base.get("place"):
                    base["place"] = columns[1]
                places.append(base)
    if not places or args.cities:
        places.extend(load_places(Path(args.cities_file)))
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for place in places:
        pin = str(place["pincode"]).strip()
        if len(pin) != 6 or not pin.isdigit() or pin in seen:
            continue
        seen.add(pin)
        row = dict(known.get(pin) or {})
        row.update({key: value for key, value in place.items() if value not in (None, "")})
        row["pincode"] = pin
        row.setdefault("place", "")
        unique.append(row)
    if not unique:
        raise ValueError("no pincodes to check")
    return attach_city_centroids(unique)


def main() -> None:
    parser = argparse.ArgumentParser(description="List pincodes where a Flipkart product is deliverable")
    parser.add_argument("url", help="Flipkart product URL or 16-character pid")
    parser.add_argument("--pincode", action="append", default=[], help="extra 6-digit pincode; repeatable")
    parser.add_argument("--prefix", action="append", default=[], help="check all 1,000 pincodes under a 3-digit prefix")
    parser.add_argument("--file", help="text or csv file whose first column is a pincode")
    parser.add_argument("--cities", action="store_true", help="also check the built-in city list")
    parser.add_argument("--cities-file", default=str(DEFAULT_PLACES))
    parser.add_argument(
        "--workers",
        type=int,
        default=6,
        help="bounded concurrent sessions (default 6)",
    )
    parser.add_argument(
        "--channel",
        choices=("flipkart", "minutes", "both", "banner"),
        default="both",
        help="flipkart sellers, Minutes, both, or banner (all-India SuperCoins page/fetch probe)",
    )
    parser.add_argument(
        "--banner-probe",
        action="store_true",
        help=(
            "Shortcut: channel=banner + banner-probe-pincodes.csv "
            "(metro + Tier C cities, all pins from india-all ~3k). "
            "Finds PINs where the yellow SuperCoins cashback banner is present."
        ),
    )
    parser.add_argument("--output", default=str(DEFAULT_OUTPUT))
    parser.add_argument(
        "--no-cache",
        action="store_true",
        help="ignored; caching is permanently disabled",
    )
    parser.add_argument(
        "--cache-ttl",
        type=int,
        default=None,
        help="ignored; caching is permanently disabled",
    )
    parser.add_argument(
        "--max-seconds",
        type=float,
        default=None,
        help="stop after N seconds and write partial results (UI Minutes budget)",
    )
    parser.add_argument(
        "--stop-after-matched",
        type=int,
        default=None,
        help=(
            "stop after N seller-matched deliverable pins (Manual SuperCoins scan). "
            "Requires PDP seller lock; ignored without it. View locations should omit this."
        ),
    )
    parser.add_argument(
        "--no-adaptive-order",
        action="store_true",
        help="keep static NCR-first pin order; skip pin-hit stats (also FLIPKART_PIN_STATS=0)",
    )
    parser.add_argument(
        "--seller",
        default=None,
        help=(
            "Lock Flipkart deliverable pins to this seller name (case-insensitive). "
            "product-sellers API has no seller filter — lock is applied after each pin response. "
            "Overrides PDP Fulfilled-by lock when set."
        ),
    )
    parser.add_argument(
        "--no-page-seller",
        action="store_true",
        help=(
            "Do not probe the PDP for Fulfilled-by / SuperCoins seller lock. "
            "Deep scan uses this: every pin hits sellers API; optional --seller filters after."
        ),
    )
    args = parser.parse_args()
    if args.banner_probe:
        args.channel = "banner"
        if not args.file:
            pins_path = DEFAULT_BANNER_PROBE_PINS
            if not pins_path.is_file():
                write_banner_probe_pins_csv(pins_path)
            args.file = str(pins_path)

    try:
        target = parse_flipkart_target(args.url)
        if not target["pid"]:
            target["pid"] = resolve_product_pid(str(target["url"]))
        places = build_places(args)
    except ValueError as error:
        print(error, file=sys.stderr)
        raise SystemExit(2) from error
    channels: tuple[str, ...]
    if args.channel == "flipkart":
        channels = ("flipkart",)
    elif args.channel == "minutes":
        channels = ("minutes",)
    elif args.channel == "banner":
        channels = ("banner",)
    else:
        channels = ("flipkart", "minutes")

    # Seller lock: CLI --seller only when --no-page-seller (deep scan).
    # Else Flipkart channel may still probe PDP Fulfilled-by (144-city / View locations).
    # product-sellers request never includes seller name — filter after each pin.
    page_seller: str | None = None
    has_banner: bool | None = None
    cli_seller = clean_product_page_seller(str(args.seller).strip()) if args.seller else None
    if cli_seller and args.channel in {"flipkart", "banner"}:
        page_seller = cli_seller
        _trace(f"page seller lock: {page_seller} (--seller override)")
        print(f"Seller lock: {page_seller}", file=sys.stderr, flush=True)
    elif args.no_page_seller:
        _trace("page seller lock off: --no-page-seller (stream all deliverable sellers)")
    elif args.channel == "flipkart":
        page_url = product_page_url_for_seller_lock(target)
        if page_url:
            try:
                cookie = flipkart_cookie_header()
                html = fetch_product_page_html(str(page_url), cookie=cookie)
                has_banner = has_supercoin_banner(html)
                seller = read_product_page_seller(html)
                if has_banner and seller:
                    page_seller = seller
                    _trace(f"page seller lock: {page_seller} (SuperCoins eligible, pid-only PDP)")
                    print(f"PDP seller: {page_seller}", file=sys.stderr, flush=True)
                elif not has_banner:
                    _trace(
                        "page seller lock off: not SuperCoins eligible "
                        f"(show all sellers; cookie={'yes' if cookie else 'no'})"
                    )
                else:
                    _trace(
                        "page seller lock skipped: banner present but no Fulfilled-by "
                        f"(cookie={'yes' if cookie else 'no'}, url={page_url})"
                    )
            except Exception as error:  # noqa: BLE001 — keep scan going without seller lock
                _trace(f"page seller fetch skipped: {error}")
        else:
            _trace("page seller lock skipped: no product URL/pid")

    stop_after_matched = (
        args.stop_after_matched
        if args.stop_after_matched is not None and args.stop_after_matched > 0
        else None
    )

    # Omit lid on sellers API — sticky OOS lids hide the live buy-box listing.
    stock_lid: str | None = None

    async def _run() -> tuple[dict[str, Any], list[dict[str, Any]], bool, bool]:
        proxy = optional_proxy_url()
        # One RateGate for metadata + pin scan so a 429 in either pauses both.
        gate = RateGate()
        client = httpx.AsyncClient(**_client_kwargs(proxy, 15.0, max_connections=4))
        session = FlipkartSession(client, gate)
        try:
            meta_row = (
                await fetch_product_metadata(session, str(target["pid"]), stock_lid)
                if args.channel != "minutes"
                else {}
            )
        finally:
            await client.aclose()
        rows, complete, early_exit = await check_places_async(
            str(target["pid"]),
            stock_lid,
            places,
            args.workers,
            page_url=target.get("url"),
            channels=channels,
            max_seconds=args.max_seconds,
            page_seller=page_seller,
            stop_after_matched=stop_after_matched,
            adaptive_order=not args.no_adaptive_order,
            gate=gate,
        )
        return meta_row, rows, complete, early_exit

    meta, results, complete, early_exit = asyncio.run(_run())
    # Idempotent if accept() already locked; keeps CLI/non-async paths safe.
    results = filter_results_by_page_seller(results, page_seller, channel=args.channel)
    report = summary(
        target,
        results,
        meta,
        channel=args.channel,
        complete=complete,
        page_seller=page_seller,
        has_banner=has_banner,
        early_exit=early_exit,
        stop_after_matched=stop_after_matched,
    )
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(render(report))
    print(f"\nWrote {output}")


if __name__ == "__main__":
    main()
