#!/usr/bin/env python3
"""List pincodes where a Flipkart product can actually be delivered.

Flipkart does not return a catalogue of in-stock pincodes. The product page
answers one pincode per call on the same sellers endpoint the site uses when a
shopper checks delivery. "In stock" here means the listing is available and at
least one forward-delivery option is serviceable for that pincode.

Cookies, request headers and raw upstream bodies are never written to disk.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PLACES = ROOT / "data" / "india-city-pincodes.json"
DEFAULT_OUTPUT = ROOT / ".dealradar" / "flipkart-pincode-stock.json"
SELLERS_URL = "https://www.flipkart.com/api/3/page/dynamic/product-sellers"
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _valid_pid(value: str | None) -> str | None:
    if not value:
        return None
    pid = value.strip().upper()
    if len(pid) == 16 and pid.isalnum():
        return pid
    raise ValueError(f"pid {value!r} is not a 16-character Flipkart product id")


def _product_page_url(parsed) -> str | None:
    host = (parsed.hostname or "").lower().removeprefix("www.")
    if host != "flipkart.com" or not re.search(r"/p/itm[a-z0-9]+", parsed.path or "", re.I):
        return None
    return f"https://www.flipkart.com{parsed.path}"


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


def resolve_product_pid(page_url: str, timeout: float = 25) -> str:
    request = urllib.request.Request(page_url, headers={"Accept": "text/html", "User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            html = response.read().decode("utf-8", "replace")
    except (urllib.error.URLError, TimeoutError) as error:
        raise ValueError("Flipkart did not open this product link") from error
    pid = pid_from_product_html(html)
    if not pid:
        raise ValueError("This product link has no pid, and Flipkart did not show one on the page")
    return pid


def load_places(path: Path) -> list[dict[str, str]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    places: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in payload:
        pincode = str(item["pincode"]).strip()
        if len(pincode) != 6 or not pincode.isdigit() or pincode in seen:
            continue
        seen.add(pincode)
        places.append({"pincode": pincode, "place": str(item.get("place") or "").strip()})
    return places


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

    price = final_price.get("value")
    if not isinstance(price, int):
        price = pricing.get("fsp") if isinstance(pricing.get("fsp"), int) else None
    mrp = pricing.get("mrp") if isinstance(pricing.get("mrp"), int) else None
    return {
        "pincode": pincode,
        "place": place,
        "status": "deliverable" if serviceable else "not_deliverable",
        "serviceable": serviceable,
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


def fetch_pincode(pid: str, lid: str | None, pincode: str, place: str = "", timeout: float = 25, attempts: int = 3) -> dict[str, Any]:
    context: dict[str, str] = {"productId": pid}
    if lid:
        context["listingId"] = lid
    body = json.dumps({"requestContext": context, "locationContext": {"pincode": pincode}}).encode()
    headers = {
        "Accept": "*/*",
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        "X-User-Agent": USER_AGENT + " FKUA/website/42/website/Desktop",
        "Origin": "https://www.flipkart.com",
        "Referer": "https://www.flipkart.com/",
    }
    last_error = "request failed"
    for attempt in range(attempts):
        request = urllib.request.Request(SELLERS_URL, data=body, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                payload = json.loads(response.read().decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("sellers payload was not an object")
            return interpret_sellers_payload(payload, pincode, place)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as error:
            last_error = str(error)
            if attempt + 1 < attempts:
                time.sleep(0.4 * (attempt + 1))
    return {
        "pincode": pincode,
        "place": place,
        "status": "error",
        "serviceable": False,
        "error": last_error,
    }


def check_places(pid: str, lid: str | None, places: list[dict[str, str]], workers: int) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = [
            pool.submit(fetch_pincode, pid, lid, place["pincode"], place.get("place") or "")
            for place in places
        ]
        for future in as_completed(futures):
            results.append(future.result())
    results.sort(key=lambda item: item["pincode"])
    return results


def summary(target: dict[str, str | None], results: list[dict[str, Any]]) -> dict[str, Any]:
    deliverable = [row for row in results if row.get("status") == "deliverable"]
    errors = [row for row in results if row.get("status") == "error"]
    sample = next((row for row in results if row.get("title")), None)
    return {
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "pid": target["pid"],
        "lid": target.get("lid"),
        "url": target.get("url"),
        "title": sample.get("title") if sample else None,
        "seller": sample.get("seller") if sample else None,
        "price": sample.get("price") if sample else None,
        "mrp": sample.get("mrp") if sample else None,
        "checked": len(results),
        "deliverableCount": len(deliverable),
        "errorCount": len(errors),
        "deliverable": [
            {
                "pincode": row["pincode"],
                "place": row.get("place") or "",
                "delivery": row.get("delivery"),
                "availability": row.get("availability"),
                "shipment": row.get("shipment"),
                "seller": row.get("seller"),
                "price": row.get("price"),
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
        delivery = f"  {row['delivery']}" if row.get("delivery") else ""
        lines.append(f"{row['pincode']}{place}{delivery}")
    return "\n".join(lines)


def build_places(args: argparse.Namespace) -> list[dict[str, str]]:
    places: list[dict[str, str]] = []
    if args.pincode:
        places.extend({"pincode": pin, "place": ""} for pin in args.pincode)
    if args.prefix:
        for prefix in args.prefix:
            places.extend(pins_for_prefix(prefix))
    if args.file:
        for line in Path(args.file).read_text(encoding="utf-8").splitlines():
            columns = [column.strip() for column in line.split(",")]
            pin = columns[0] if columns else ""
            if pin and not pin.lower().startswith("pincode"):
                places.append({"pincode": pin, "place": columns[1] if len(columns) > 1 else ""})
    if not places or args.cities:
        places.extend(load_places(Path(args.cities_file)))
    seen: set[str] = set()
    unique: list[dict[str, str]] = []
    for place in places:
        pin = place["pincode"].strip()
        if len(pin) != 6 or not pin.isdigit() or pin in seen:
            continue
        seen.add(pin)
        unique.append({"pincode": pin, "place": place.get("place") or ""})
    if not unique:
        raise ValueError("no pincodes to check")
    return unique


def main() -> None:
    parser = argparse.ArgumentParser(description="List pincodes where a Flipkart product is deliverable")
    parser.add_argument("url", help="Flipkart product URL or 16-character pid")
    parser.add_argument("--pincode", action="append", default=[], help="extra 6-digit pincode; repeatable")
    parser.add_argument("--prefix", action="append", default=[], help="check all 1,000 pincodes under a 3-digit prefix")
    parser.add_argument("--file", help="text or csv file whose first column is a pincode")
    parser.add_argument("--cities", action="store_true", help="also check the built-in city list")
    parser.add_argument("--cities-file", default=str(DEFAULT_PLACES))
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--output", default=str(DEFAULT_OUTPUT))
    args = parser.parse_args()

    try:
        target = parse_flipkart_target(args.url)
        if not target["pid"]:
            target["pid"] = resolve_product_pid(str(target["url"]))
        places = build_places(args)
    except ValueError as error:
        print(error, file=sys.stderr)
        raise SystemExit(2) from error
    results = check_places(str(target["pid"]), target.get("lid"), places, args.workers)
    report = summary(target, results)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(render(report))
    print(f"\nWrote {output}")


if __name__ == "__main__":
    main()
