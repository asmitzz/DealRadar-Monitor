#!/usr/bin/env python3
"""Seed exact coordinates for QCM Minutes areas (Google Geocoding preferred).

Flipkart's public address-suggestion APIs are gone (410). For long-term accuracy we
resolve each QCM store area to a precise lat/lng and attach a Google Maps URL the
user can open manually.

Order:
  1. GOOGLE_MAPS_API_KEY / GOOGLE_GEOCODING_API_KEY → Google Geocoding API
  2. else ArcGIS World Geocoder (no key)

Writes into data/flipkart-minutes-qcm-places.json (area objects gain latitude,
longitude, formattedAddress, mapsUrl, coordSource). Safe to re-run; keeps
existing coords unless --force.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PLACES = ROOT / "data" / "flipkart-minutes-qcm-places.json"
GOOGLE_URL = "https://maps.googleapis.com/maps/api/geocode/json"
ARCGIS_URL = (
    "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/"
    "findAddressCandidates"
)
USER_AGENT = "DealRadarMonitor/1.0 (QCM area coordinate seeder)"


def maps_url(lat: float, lng: float, address: str = "") -> str:
    """Exact coordinate pin — never an area-name search."""
    del address
    return f"https://www.google.com/maps?q={lat:.6f},{lng:.6f}"


def http_json(url: str, timeout: float = 12) -> Any | None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8", "replace"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def google_geocode(query: str, api_key: str) -> dict[str, Any] | None:
    url = GOOGLE_URL + "?" + urllib.parse.urlencode(
        {"address": query, "region": "in", "key": api_key}
    )
    payload = http_json(url)
    if not isinstance(payload, dict) or payload.get("status") != "OK":
        return None
    results = payload.get("results") or []
    if not results or not isinstance(results[0], dict):
        return None
    row = results[0]
    loc = ((row.get("geometry") or {}).get("location")) or {}
    try:
        lat = float(loc["lat"])
        lng = float(loc["lng"])
    except (KeyError, TypeError, ValueError):
        return None
    formatted = str(row.get("formatted_address") or query)
    return {
        "latitude": lat,
        "longitude": lng,
        "formattedAddress": formatted,
        "mapsUrl": maps_url(lat, lng, formatted),
        "coordSource": "google",
        "placeId": row.get("place_id"),
    }


def arcgis_geocode(query: str) -> dict[str, Any] | None:
    url = ARCGIS_URL + "?" + urllib.parse.urlencode(
        {
            "SingleLine": query,
            "f": "json",
            "maxLocations": 1,
            "countryCode": "IND",
            "outFields": "none",
        }
    )
    payload = http_json(url)
    if not isinstance(payload, dict):
        return None
    cands = payload.get("candidates") or []
    if not cands or not isinstance(cands[0], dict):
        return None
    loc = cands[0].get("location") or {}
    try:
        lat = float(loc["y"])
        lng = float(loc["x"])
    except (KeyError, TypeError, ValueError):
        return None
    address = str(cands[0].get("address") or query)
    return {
        "latitude": lat,
        "longitude": lng,
        "formattedAddress": address,
        "mapsUrl": maps_url(lat, lng, address),
        "coordSource": "arcgis",
    }


def area_name(area: Any) -> str:
    if isinstance(area, dict):
        return str(area.get("name") or "").strip()
    return str(area or "").strip()


def has_coords(area: Any) -> bool:
    if not isinstance(area, dict):
        return False
    return area.get("latitude") is not None and area.get("longitude") is not None


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed QCM area coords via Google/ArcGIS")
    parser.add_argument("--places", default=str(DEFAULT_PLACES))
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--force", action="store_true", help="re-resolve areas that already have coords")
    parser.add_argument("--city", default="", help="optional city substring filter")
    args = parser.parse_args()

    api_key = (
        os.environ.get("GOOGLE_MAPS_API_KEY")
        or os.environ.get("GOOGLE_GEOCODING_API_KEY")
        or ""
    ).strip()
    provider = "google" if api_key else "arcgis"
    print(f"Provider: {provider}", flush=True)

    path = Path(args.places)
    places: list[dict[str, Any]] = json.loads(path.read_text(encoding="utf-8"))
    city_filter = args.city.strip().casefold()

    # Attach Maps URLs to areas that already have lat/lng without re-geocoding
    # (preserves QCM / Flipkart-verified pins). Only missing-coord areas resolve.
    attached = 0
    jobs: list[tuple[int, int, str, str, str, str]] = []
    for pi, place in enumerate(places):
        city = str(place.get("place") or "")
        if city_filter and city_filter not in city.casefold():
            continue
        pin = str(place.get("pincode") or "")
        state = str(place.get("state") or "")
        areas = list(place.get("areas") or [])
        changed = False
        for ai, area in enumerate(areas):
            name = area_name(area)
            if len(name) < 3:
                continue
            if isinstance(area, dict) and has_coords(area) and not args.force:
                row = dict(area)
                try:
                    lat = float(row["latitude"])
                    lng = float(row["longitude"])
                except (KeyError, TypeError, ValueError):
                    jobs.append((pi, ai, name, pin, city, state))
                    continue
                formatted = str(row.get("formattedAddress") or f"{name}, {city}, {state} {pin}, India")
                if not row.get("mapsUrl"):
                    row["mapsUrl"] = maps_url(lat, lng, formatted)
                    attached += 1
                    changed = True
                if not row.get("formattedAddress"):
                    row["formattedAddress"] = formatted
                    changed = True
                if not row.get("coordSource"):
                    row["coordSource"] = "qcm-seed"
                    changed = True
                areas[ai] = row
                continue
            if (
                not args.force
                and has_coords(area)
                and isinstance(area, dict)
                and area.get("mapsUrl")
                and area.get("coordSource") in {"google", "arcgis", "flipkart-verified", "qcm-seed"}
            ):
                continue
            jobs.append((pi, ai, name, pin, city, state))
            if args.limit and len(jobs) >= args.limit:
                break
        if changed:
            places[pi]["areas"] = areas
        if args.limit and len(jobs) >= args.limit:
            break

    print(f"Attached mapsUrl to {attached} existing-coord areas", flush=True)
    print(f"Resolving {len(jobs)} areas…", flush=True)
    started = time.monotonic()
    done = hits = 0

    def resolve(job: tuple[int, int, str, str, str, str]):
        pi, ai, name, pin, city, state = job
        query = f"{name}, {city}, {state} {pin}, India".replace("  ", " ").strip(", ")
        geo = google_geocode(query, api_key) if api_key else None
        if geo is None:
            geo = arcgis_geocode(query)
        return pi, ai, name, geo

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(resolve, job) for job in jobs]
        for future in as_completed(futures):
            pi, ai, name, geo = future.result()
            done += 1
            areas = list(places[pi].get("areas") or [])
            while len(areas) <= ai:
                areas.append({"name": ""})
            current = areas[ai]
            base = area_name(current) or name
            if isinstance(current, dict):
                row = dict(current)
            else:
                row = {"name": base}
            row["name"] = base
            if geo:
                hits += 1
                row.update(geo)
            areas[ai] = row
            places[pi]["areas"] = areas
            if done % 25 == 0 or done == len(jobs):
                elapsed = time.monotonic() - started
                print(
                    f"[{done}/{len(jobs)} hits={hits} {elapsed:5.1f}s] "
                    f"{places[pi].get('pincode')} {name}",
                    flush=True,
                )
            if provider == "google":
                time.sleep(0.05)

    # Normalize leftover string areas.
    for place in places:
        normalized: list[dict[str, Any]] = []
        for area in place.get("areas") or []:
            name = area_name(area)
            if not name:
                continue
            if isinstance(area, dict):
                normalized.append(area)
            else:
                normalized.append({"name": name})
        place["areas"] = normalized

    path.write_text(json.dumps(places, indent=2) + "\n", encoding="utf-8")
    with_maps = sum(
        1
        for place in places
        for area in place.get("areas") or []
        if isinstance(area, dict) and area.get("mapsUrl")
    )
    print(f"Wrote {path}  areas_with_mapsUrl={with_maps}", flush=True)


if __name__ == "__main__":
    main()
