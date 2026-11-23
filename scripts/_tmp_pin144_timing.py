#!/usr/bin/env python3
"""Bench: 144 city pins, one product, all in flight at once (Flipkart sellers API)."""

from __future__ import annotations

import asyncio
import importlib.util
import time
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PID = "WATGX34AKJRNTZYB"
URL = (
    "https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm91171ec923db5"
    "?pid=WATGX34AKJRNTZYB"
)


def load_checker():
    spec = importlib.util.spec_from_file_location("fk", ROOT / "scripts" / "flipkart-pincode-stock.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("could not load flipkart-pincode-stock.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def main() -> None:
    fk = load_checker()
    places = fk.load_places(ROOT / "data" / "india-city-pincodes.json")
    print(f"product {PID}", flush=True)
    print(f"url {URL}", flush=True)
    print(f"pins {len(places)}  concurrency {len(places)}  channel=flipkart", flush=True)
    gate = fk.RateGate()
    started = time.perf_counter()
    rows, complete, early = await fk.check_places_async(
        PID,
        None,
        places,
        len(places),
        page_url=URL,
        channels=("flipkart",),
        page_seller=None,
        adaptive_order=False,
        gate=gate,
    )
    elapsed = time.perf_counter() - started
    statuses = Counter(str(row.get("status") or "?") for row in rows)
    errors = [str(row.get("error") or "") for row in rows if row.get("status") == "error"]
    print("---", flush=True)
    print(f"wall {elapsed:.2f}s  rows {len(rows)}  complete {complete}  early_exit {early}", flush=True)
    print(f"statuses {dict(statuses)}", flush=True)
    print(f"429_pauses {gate.trips}", flush=True)
    if errors:
        print(f"error_sample {Counter(errors).most_common(5)}", flush=True)
    if elapsed > 0:
        print(f"throughput {len(rows) / elapsed:.2f} pins/s", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
