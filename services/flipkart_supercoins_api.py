"""Local API boundary for the Scrapling Flipkart watch collector.

The Next.js server is the only intended consumer. This service never returns
browser cookies, request headers, or raw Flipkart responses.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import psycopg
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from psycopg.rows import dict_row

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = Path(os.getenv("FLIPKART_SCRAPLING_OUTPUT", ROOT / ".dealradar/flipkart-supercoin-watches.json")).resolve()
SCANNER = ROOT / "scripts/flipkart-supercoin-watches.py"
INTERVAL_SECONDS = max(300, int(os.getenv("FLIPKART_SCRAPLING_INTERVAL_SECONDS", "1800")))
AUTOSTART = os.getenv("FLIPKART_SCRAPLING_AUTOSTART", "true").lower() == "true"

scan_lock = asyncio.Lock()
last_started_at: str | None = None
last_finished_at: str | None = None
last_error: str | None = None
background_task: asyncio.Task[None] | None = None


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def read_snapshot() -> dict[str, Any] | None:
    try:
        payload = json.loads(OUTPUT.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("snapshot root is not an object")
        return payload
    except FileNotFoundError:
        return None
    except (json.JSONDecodeError, ValueError) as error:
        raise HTTPException(status_code=503, detail=f"Collector snapshot is invalid: {error}") from error


def database_catalog(
    *, supercoin_only: bool = False, min_supercoin_percentage: float | None = None,
    brand: str | None = None, availability: str | None = None, query: str | None = None,
    offer: str | None = None,
    limit: int = 100, offset: int = 0,
) -> dict[str, Any] | None:
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        return None
    conditions = ["TRUE"]
    values: list[Any] = []
    if supercoin_only:
        conditions.append("supercoin_applicable")
    if min_supercoin_percentage is not None:
        values.append(min_supercoin_percentage)
        conditions.append("supercoin_percentage > %s")
    if brand:
        values.append(brand)
        conditions.append("brand = %s")
    if availability:
        values.append(availability)
        conditions.append("availability = %s")
    if query:
        values.extend([f"%{query}%", f"%{query}%"])
        conditions.append("(title ILIKE %s OR brand ILIKE %s)")
    if offer:
        values.append(offer)
        conditions.append("to_tsvector('simple', offer_signals::text) @@ plainto_tsquery('simple', %s)")
    where = " AND ".join(conditions)
    count_values = list(values)
    values.extend([limit, offset])
    sql = f"""
      SELECT product_id AS id,title,canonical_url AS url,
        CASE WHEN jsonb_array_length(image_urls)>0 THEN image_urls->>0 ELSE NULL END AS "imageUrl",
        brand,category,price,mrp,currency,availability,seller,rating,review_count AS "reviewCount",
        supercoin_amount AS "coinAmount",supercoin_percentage AS "supercoinPercentage",
        supercoin_applicable AS "supercoinApplicable",offer_signals AS "offerSignals",attributes,evidence,
        last_scanned_at AS "observedAt"
      FROM flipkart_catalog_products WHERE {where}
      ORDER BY supercoin_percentage DESC NULLS LAST,last_scanned_at DESC LIMIT %s OFFSET %s
    """
    with psycopg.connect(database_url, row_factory=dict_row) as connection:
        rows = connection.execute(sql, values).fetchall()
        total = connection.execute(f"SELECT count(*) AS total FROM flipkart_catalog_products WHERE {where}", count_values).fetchone()["total"]
    for row in rows:
        for key in ("price", "mrp", "rating", "supercoinPercentage"):
            if row.get(key) is not None:
                row[key] = float(row[key])
        if row.get("observedAt"):
            row["observedAt"] = row["observedAt"].isoformat()
    return {"total": total, "limit": limit, "offset": offset, "items": rows}


async def scan_once() -> int:
    global last_started_at, last_finished_at, last_error
    if scan_lock.locked():
        return 0
    async with scan_lock:
        last_started_at = now()
        last_error = None
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            str(SCANNER),
            cwd=str(ROOT),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        assert process.stdout is not None
        async for line in process.stdout:
            print(line.decode("utf-8", errors="replace").rstrip(), flush=True)
        code = await process.wait()
        last_finished_at = now()
        if code != 0:
            last_error = f"Collector exited with code {code}."
        return code


async def scan_loop() -> None:
    while True:
        try:
            await scan_once()
        except asyncio.CancelledError:
            raise
        except Exception as error:
            global last_error
            last_error = str(error)
        await asyncio.sleep(INTERVAL_SECONDS)


@asynccontextmanager
async def lifespan(_: FastAPI):
    global background_task
    if AUTOSTART:
        background_task = asyncio.create_task(scan_loop())
    yield
    if background_task:
        background_task.cancel()
        with suppress(asyncio.CancelledError):
            await background_task


app = FastAPI(title="DealRadar Flipkart SuperCoins", version="1.0.0", lifespan=lifespan)
# Browsers should use Next.js, not this service. No permissive CORS is enabled.
app.add_middleware(CORSMiddleware, allow_origins=[], allow_methods=[], allow_headers=[])


@app.get("/health")
async def health() -> dict[str, Any]:
    snapshot = read_snapshot()
    return {
        "ok": True,
        "scanRunning": scan_lock.locked(),
        "lastStartedAt": last_started_at,
        "lastFinishedAt": last_finished_at,
        "lastError": last_error,
        "snapshotAvailable": snapshot is not None,
        "autostart": AUTOSTART,
    }


@app.get("/v1/deals/watches")
async def watch_deals() -> dict[str, Any]:
    catalog = database_catalog(supercoin_only=True, min_supercoin_percentage=50, limit=500)
    if catalog is not None:
        all_products = database_catalog(limit=1)
        items = []
        for row in catalog["items"]:
            evidence = row.get("evidence") or {}
            items.append({
                "id": row["id"], "title": row["title"], "url": row["url"], "imageUrl": row["imageUrl"],
                "price": row["price"], "coinAmount": row["coinAmount"], "supercoinPercentage": row["supercoinPercentage"],
                "bannerText": evidence.get("bannerText") or f'{row["coinAmount"]} SuperCoins cashback on this product',
                "source": {"type": evidence.get("type") or "rendered_dom", "endpoint": evidence.get("endpoint"), "jsonPath": evidence.get("jsonPath")},
                "observedAt": row["observedAt"],
            })
        return {
            "status": "complete", "query": "watches", "thresholdPercentage": 50, "items": items,
            "coverage": {"candidatesDiscovered": all_products["total"] if all_products else 0, "candidatesChecked": all_products["total"] if all_products else 0, "candidatesFailed": 0},
        }
    snapshot = read_snapshot()
    if snapshot is None:
        return {
            "status": "not_started",
            "query": "watches",
            "thresholdPercentage": 50,
            "items": [],
            "message": "The first authenticated Scrapling scan is still pending.",
        }
    return snapshot


@app.get("/v1/catalog/products")
async def catalog_products(
    supercoin_only: bool = False, min_supercoin_percentage: float | None = None,
    brand: str | None = None, availability: str | None = None, q: str | None = None,
    offer: str | None = None,
    limit: int = 100, offset: int = 0,
) -> dict[str, Any]:
    result = database_catalog(
        supercoin_only=supercoin_only, min_supercoin_percentage=min_supercoin_percentage,
        brand=brand, availability=availability, query=q, offer=offer,
        limit=max(1, min(limit, 500)), offset=max(0, offset),
    )
    if result is None:
        raise HTTPException(status_code=503, detail="DATABASE_URL is not configured.")
    return result


@app.post("/v1/scans/watches", status_code=202)
async def refresh_watch_deals() -> dict[str, Any]:
    if scan_lock.locked():
        return {"accepted": False, "reason": "scan_already_running"}
    asyncio.create_task(scan_once())
    return {"accepted": True}
