#!/usr/bin/env python3
"""Seed locality/area names into data/india-city-pincodes.json.

Source: India Post lookup via api.postalpincode.in (post-office names under each pin).
These are postal localities — not Flipkart Minutes store catchments — but a usable seed
list for per-area Minutes checks (Flipkart's picker only returns ~5 suggestions).

Usage:
  python3 scripts/seed-pincode-areas.py
  python3 scripts/seed-pincode-areas.py --dry-run
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PLACES = ROOT / "data" / "india-city-pincodes.json"
POSTAL_URL = "https://api.postalpincode.in/pincode/{pincode}"
USER_AGENT = "DealRadar-Monitor/1.0 (+pincode area seed)"


def fetch_post_offices(pincode: str, attempts: int = 3) -> list[dict]:
    url = POSTAL_URL.format(pincode=pincode)
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    last_error = "request failed"
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                payload = json.loads(response.read().decode("utf-8", "replace"))
            if not isinstance(payload, list) or not payload:
                return []
            row = payload[0]
            if not isinstance(row, dict) or row.get("Status") != "Success":
                return []
            offices = row.get("PostOffice") or []
            return [office for office in offices if isinstance(office, dict)]
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
            last_error = str(error)
            time.sleep(0.4 * (attempt + 1))
    raise RuntimeError(f"{pincode}: {last_error}")


def areas_from_offices(offices: list[dict]) -> list[str]:
    # Prefer delivery offices, then fill with the rest — unique, stable order.
    delivery: list[str] = []
    other: list[str] = []
    seen: set[str] = set()
    for office in offices:
        name = str(office.get("Name") or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        if str(office.get("DeliveryStatus") or "").lower() == "delivery":
            delivery.append(name)
        else:
            other.append(name)
    return delivery + other


def state_from_offices(offices: list[dict]) -> str | None:
    for office in offices:
        state = str(office.get("State") or "").strip()
        if state:
            return state
    return None


def seed(path: Path, dry_run: bool = False, sleep_s: float = 0.15) -> dict[str, int]:
    rows = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(rows, list):
        raise ValueError("pincode file must be a JSON array")

    updated = 0
    empty = 0
    errors = 0
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        pincode = str(row.get("pincode") or "").strip()
        if len(pincode) != 6 or not pincode.isdigit():
            continue
        try:
            offices = fetch_post_offices(pincode)
            areas = areas_from_offices(offices)
            state = state_from_offices(offices)
        except RuntimeError as error:
            errors += 1
            print(error, file=sys.stderr)
            time.sleep(sleep_s)
            continue

        if areas:
            row["areas"] = areas
            updated += 1
        else:
            row.pop("areas", None)
            empty += 1
        if state and not row.get("state"):
            row["state"] = state
        rows[index] = row
        print(f"{pincode}  {row.get('place') or '-'}  areas={len(areas)}  {', '.join(areas[:4])}{'…' if len(areas) > 4 else ''}")
        time.sleep(sleep_s)

    if not dry_run:
        path.write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return {"updated": updated, "empty": empty, "errors": errors, "total": len(rows)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed postal areas into the city pincode list")
    parser.add_argument("--file", default=str(DEFAULT_PLACES))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--sleep", type=float, default=0.15)
    args = parser.parse_args()
    stats = seed(Path(args.file), dry_run=args.dry_run, sleep_s=args.sleep)
    print(
        f"\n{'Dry run — ' if args.dry_run else ''}seeded areas for {stats['updated']}/{stats['total']} pins"
        f"  (empty={stats['empty']} errors={stats['errors']})"
    )


if __name__ == "__main__":
    main()
