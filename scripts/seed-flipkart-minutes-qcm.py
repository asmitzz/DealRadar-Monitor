#!/usr/bin/env python3
"""Seed Flipkart Minutes store area + pincode lists from QuickCommerceMap city pages.

Public HTML only (no /api/). Source: https://quickcommercemap.com/platforms/flipkart-minutes/<city>

Writes:
  data/flipkart-minutes-qcm-stores.json   — raw stores
  data/flipkart-minutes-qcm-places.json   — pincode → areas for Minutes scans
"""

from __future__ import annotations

import argparse
import html as html_lib
import json
import re
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_STORES = ROOT / "data" / "flipkart-minutes-qcm-stores.json"
DEFAULT_PLACES = ROOT / "data" / "flipkart-minutes-qcm-places.json"
DEFAULT_CENTROIDS = ROOT / "data" / "india-city-centroids.json"
SITEMAP = "https://quickcommercemap.com/sitemap-0.xml"
PLATFORM = "https://quickcommercemap.com/platforms/flipkart-minutes"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 DealRadarMonitor/1.0"
)
# QCM city labels → india-city-centroids.json keys
PLACE_ALIASES = {
    "Gurgaon": "Gurugram",
    "Bangalore": "Bengaluru",
    "Bombay": "Mumbai",
    "Calcutta": "Kolkata",
    "Madras": "Chennai",
    "Trivandrum": "Thiruvananthapuram",
    "Pondicherry": "Puducherry",
    "Vasai-Virar": "Mumbai",
    "Chhatrapati Sambhajinagar": "Aurangabad",
}

CITY_RE = re.compile(r"https://quickcommercemap\.com/platforms/flipkart-minutes/([a-z0-9-]+)")
STORE_BLOCK_RE = re.compile(
    r"Flipkart Minutes\s*·\s*(?P<name>[^<]{2,160})</a>\s*</h3>\s*"
    r"<p[^>]*>\s*<span>\s*(?P<addr>[^<]+?)\s*</span>",
    re.I | re.S,
)
ADDR_RE = re.compile(
    r"^(?P<area>.+?),\s*(?P<city>.+?),\s*(?P<state>.+?)\s*-\s*(?P<pin>\d{6})\s*$"
)


def fetch(url: str, timeout: float = 30) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode("utf-8", "replace")


def discover_cities() -> list[str]:
    found: set[str] = set()
    for url in (SITEMAP, PLATFORM):
        try:
            text = fetch(url)
        except (urllib.error.URLError, TimeoutError) as error:
            print(f"warn: could not load {url}: {error}", file=sys.stderr)
            continue
        for match in CITY_RE.finditer(text):
            slug = match.group(1).strip().lower()
            if slug and slug not in {"", "india"}:
                found.add(slug)
    return sorted(found)


def parse_stores(city_slug: str, page_html: str) -> list[dict[str, Any]]:
    stores: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    for match in STORE_BLOCK_RE.finditer(page_html):
        name = html_lib.unescape(match.group("name")).strip()
        addr = html_lib.unescape(match.group("addr")).strip()
        parsed = ADDR_RE.match(addr)
        if not parsed:
            continue
        area = parsed.group("area").strip()
        city = parsed.group("city").strip()
        state = parsed.group("state").strip()
        pin = parsed.group("pin")
        key = (pin, area.lower(), name.lower())
        if key in seen:
            continue
        seen.add(key)
        stores.append(
            {
                "name": name,
                "area": area,
                "place": city,
                "state": state,
                "pincode": pin,
                "citySlug": city_slug,
                "source": f"https://quickcommercemap.com/platforms/flipkart-minutes/{city_slug}",
            }
        )
    return stores


def load_centroids() -> dict[str, tuple[float, float]]:
    if not DEFAULT_CENTROIDS.exists():
        return {}
    payload = json.loads(DEFAULT_CENTROIDS.read_text(encoding="utf-8"))
    out: dict[str, tuple[float, float]] = {}
    for place, pair in payload.items():
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            try:
                out[str(place)] = (float(pair[0]), float(pair[1]))
            except (TypeError, ValueError):
                continue
    return out


def centroid_for_city(city: str, centroids: dict[str, tuple[float, float]]) -> tuple[float, float] | None:
    if not city:
        return None
    if city in centroids:
        return centroids[city]
    alias = PLACE_ALIASES.get(city)
    if alias and alias in centroids:
        return centroids[alias]
    lowered = {key.casefold(): value for key, value in centroids.items()}
    hit = lowered.get(city.casefold())
    if hit:
        return hit
    if alias:
        return lowered.get(alias.casefold())
    return None


def places_from_stores(stores: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per store pincode; areas = QCM neighbourhood names only (no India Post walk)."""
    centroids = load_centroids()
    by_pin: dict[str, dict[str, Any]] = {}
    areas_by_pin: dict[str, list[str]] = defaultdict(list)
    seen_area: dict[str, set[str]] = defaultdict(set)

    for store in stores:
        pin = store["pincode"]
        if pin not in by_pin:
            row: dict[str, Any] = {
                "pincode": pin,
                "place": store["place"],
                "state": store["state"],
                "areas": [],
                "source": "quickcommercemap",
            }
            pair = centroid_for_city(store["place"], centroids)
            if pair:
                row["latitude"] = pair[0]
                row["longitude"] = pair[1]
            by_pin[pin] = row
        area = store["area"]
        key = area.casefold()
        if key in seen_area[pin]:
            continue
        seen_area[pin].add(key)
        areas_by_pin[pin].append(area)

    places: list[dict[str, Any]] = []
    for pin in sorted(by_pin):
        row = by_pin[pin]
        row["areas"] = areas_by_pin[pin]
        places.append(row)
    return places


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed Flipkart Minutes stores from QuickCommerceMap")
    parser.add_argument("--sleep", type=float, default=0.35, help="delay between city page fetches")
    parser.add_argument("--limit", type=int, default=0, help="max cities (0 = all)")
    parser.add_argument("--stores-out", default=str(DEFAULT_STORES))
    parser.add_argument("--places-out", default=str(DEFAULT_PLACES))
    args = parser.parse_args()

    cities = discover_cities()
    if args.limit > 0:
        cities = cities[: args.limit]
    if not cities:
        print("No QuickCommerceMap Flipkart Minutes city pages found.", file=sys.stderr)
        raise SystemExit(2)

    print(f"Fetching {len(cities)} city pages…", file=sys.stderr, flush=True)
    all_stores: list[dict[str, Any]] = []
    for index, slug in enumerate(cities, start=1):
        url = f"{PLATFORM}/{slug}"
        try:
            page = fetch(url)
            stores = parse_stores(slug, page)
        except (urllib.error.URLError, TimeoutError) as error:
            print(f"[{index}/{len(cities)}] {slug} ERROR {error}", file=sys.stderr, flush=True)
            time.sleep(args.sleep)
            continue
        all_stores.extend(stores)
        print(
            f"[{index}/{len(cities)}] {slug}  stores={len(stores)}  total={len(all_stores)}",
            file=sys.stderr,
            flush=True,
        )
        time.sleep(args.sleep)

    # De-dupe globally by pin+area+name
    unique: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    for store in all_stores:
        key = (store["pincode"], store["area"].casefold(), store["name"].casefold())
        if key in seen:
            continue
        seen.add(key)
        unique.append(store)

    places = places_from_stores(unique)
    stores_path = Path(args.stores_out)
    places_path = Path(args.places_out)
    stores_path.parent.mkdir(parents=True, exist_ok=True)
    places_path.parent.mkdir(parents=True, exist_ok=True)
    payload_stores = {
        "source": "quickcommercemap",
        "platform": "flipkart-minutes",
        "fetchedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "cityCount": len(cities),
        "storeCount": len(unique),
        "stores": unique,
    }
    stores_path.write_text(json.dumps(payload_stores, indent=2) + "\n", encoding="utf-8")
    places_path.write_text(json.dumps(places, indent=2) + "\n", encoding="utf-8")
    print(
        f"Wrote {len(unique)} stores → {stores_path}\n"
        f"Wrote {len(places)} pincodes / {sum(len(p['areas']) for p in places)} areas → {places_path}",
        flush=True,
    )


if __name__ == "__main__":
    main()
