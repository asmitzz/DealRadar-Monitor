#!/usr/bin/env python3
"""Pre-seed lat/lng for QuickCommerceMap Minutes areas (ArcGIS primary).

Writes object areas into data/flipkart-minutes-qcm-places.json so the UI scan
does not block on Nominatim. Safe to re-run; keeps existing coords.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PLACES = ROOT / "data" / "flipkart-minutes-qcm-places.json"


def load_checker():
    path = ROOT / "scripts" / "flipkart-pincode-stock.py"
    spec = importlib.util.spec_from_file_location("fk_pin", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def area_name(area: Any) -> str:
    if isinstance(area, dict):
        return str(area.get("name") or "").strip()
    return str(area or "").strip()


def area_coords(area: Any) -> tuple[float, float] | None:
    if not isinstance(area, dict):
        return None
    try:
        lat = float(area["latitude"])
        lng = float(area["longitude"])
    except (KeyError, TypeError, ValueError):
        return None
    return lat, lng


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed QCM area coordinates")
    parser.add_argument("--places", default=str(DEFAULT_PLACES))
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--limit", type=int, default=0, help="max areas to resolve (0=all)")
    parser.add_argument("--city", default="", help="optional city filter (substring)")
    args = parser.parse_args()

    fk = load_checker()
    path = Path(args.places)
    places: list[dict[str, Any]] = json.loads(path.read_text(encoding="utf-8"))
    city_filter = args.city.strip().casefold()

    jobs: list[tuple[int, int, str, str, str, str, float | None, float | None]] = []
    for pi, place in enumerate(places):
        city = str(place.get("place") or "")
        if city_filter and city_filter not in city.casefold():
            continue
        pin = str(place.get("pincode") or "")
        state = str(place.get("state") or "")
        bias_lat = place.get("latitude")
        bias_lng = place.get("longitude")
        try:
            bias_lat_f = float(bias_lat) if bias_lat is not None else None
            bias_lng_f = float(bias_lng) if bias_lng is not None else None
        except (TypeError, ValueError):
            bias_lat_f = bias_lng_f = None
        areas = list(place.get("areas") or [])
        for ai, area in enumerate(areas):
            name = area_name(area)
            if not name or not fk.usable_area_name(name):
                continue
            if area_coords(area) is not None:
                continue
            jobs.append((pi, ai, name, pin, city, state, bias_lat_f, bias_lng_f))
            if args.limit and len(jobs) >= args.limit:
                break
        if args.limit and len(jobs) >= args.limit:
            break

    print(f"Resolving {len(jobs)} areas with {args.workers} workers…", flush=True)
    started = time.monotonic()
    done = 0
    hits = 0

    def resolve(job):
        pi, ai, name, pin, city, state, bias_lat, bias_lng = job
        geo = fk.geocode_area(
            name,
            pin,
            city,
            state,
            bias_lat=bias_lat,
            bias_lng=bias_lng,
        )
        return pi, ai, name, geo

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(resolve, job) for job in jobs]
        for future in as_completed(futures):
            pi, ai, name, geo = future.result()
            done += 1
            areas = list(places[pi].get("areas") or [])
            while len(areas) <= ai:
                areas.append("")
            current = areas[ai]
            base_name = area_name(current) or name
            if geo:
                hits += 1
                areas[ai] = {
                    "name": base_name,
                    "latitude": geo[0],
                    "longitude": geo[1],
                }
            else:
                areas[ai] = {"name": base_name}
            places[pi]["areas"] = areas
            if done % 25 == 0 or done == len(jobs):
                elapsed = time.monotonic() - started
                print(
                    f"[{done}/{len(jobs)} hits={hits} {elapsed:5.1f}s] {places[pi].get('pincode')} {name}",
                    flush=True,
                )

    # Normalize remaining string areas to objects without coords for a stable schema.
    for place in places:
        normalized: list[dict[str, Any]] = []
        for area in place.get("areas") or []:
            name = area_name(area)
            if not name:
                continue
            if isinstance(area, dict):
                row = {"name": name}
                coords = area_coords(area)
                if coords:
                    row["latitude"] = coords[0]
                    row["longitude"] = coords[1]
                normalized.append(row)
            else:
                normalized.append({"name": name})
        place["areas"] = normalized

    path.write_text(json.dumps(places, indent=2) + "\n", encoding="utf-8")
    seeded = sum(
        1
        for place in places
        for area in place.get("areas") or []
        if isinstance(area, dict) and area_coords(area)
    )
    total = sum(len(place.get("areas") or []) for place in places)
    print(f"Wrote {path}  areas_with_coords={seeded}/{total}", flush=True)


if __name__ == "__main__":
    main()
