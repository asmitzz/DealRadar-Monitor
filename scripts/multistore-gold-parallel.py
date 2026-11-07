#!/usr/bin/env python3
"""Run independent marketplace scans concurrently and safely rebuild the aggregate."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCANNER = ROOT / "scripts" / "multistore-24k-gold.py"
OUTPUT = ROOT / ".dealradar" / "multistore-24k-gold.json"
SITES = ("instamart", "zepto", "blinkit", "flipkart")


def checkpoint_path(site: str) -> Path:
    return OUTPUT.with_name(f"{OUTPUT.stem}.{site}{OUTPUT.suffix}")


def write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


def rebuild_aggregate(started_at: datetime) -> dict:
    results: dict[str, dict] = {}
    query = os.getenv("MULTISTORE_GOLD_QUERY", "24 kt gold")
    pincode = os.getenv("MULTISTORE_GOLD_PINCODE", "412207")
    for site in SITES:
        path = checkpoint_path(site)
        if not path.exists():
            results[site] = {"label": site, "status": "failed", "items": [], "errors": ["Scan did not write a checkpoint."]}
            continue
        payload = json.loads(path.read_text(encoding="utf-8"))
        checked_at = payload.get("checkedAt")
        try:
            fresh = datetime.fromisoformat(checked_at) >= started_at
        except (TypeError, ValueError):
            fresh = False
        if not fresh:
            results[site] = {"label": site, "status": "failed", "items": [], "errors": ["Checkpoint predates this run."]}
            continue
        results[site] = {
            key: value
            for key, value in payload.items()
            if key not in {"schemaVersion", "site", "query", "pincode", "checkedAt"}
        }
    fresh_items = [item for result in results.values() if result.get("status") == "success" for item in result.get("items", [])]
    succeeded = sum(result.get("status") == "success" for result in results.values())
    aggregate = {
        "schemaVersion": 1,
        "status": "complete" if succeeded == len(SITES) else "partial",
        "query": query,
        "pincode": pincode,
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "summary": {
            "sitesAttempted": len(SITES),
            "sitesSucceeded": succeeded,
            "products": len(fresh_items),
            "likelyPhysicalGold": sum(bool(item.get("likelyPhysicalGold")) for item in fresh_items),
        },
        "sites": results,
    }
    write_json(OUTPUT, aggregate)
    return aggregate


def main() -> int:
    processes: dict[str, subprocess.Popen] = {}
    started_at = datetime.now(timezone.utc)
    print(json.dumps({"event": "multistore_parallel_scan_started", "sites": list(SITES)}), flush=True)
    try:
        for site in SITES:
            processes[site] = subprocess.Popen(
                [sys.executable, str(SCANNER), "--sites", site, "--checkpoints-only"],
                cwd=ROOT,
            )
        exit_codes = {site: process.wait() for site, process in processes.items()}
    except KeyboardInterrupt:
        for process in processes.values():
            if process.poll() is None:
                process.send_signal(signal.SIGINT)
        for process in processes.values():
            process.wait()
        print(json.dumps({"event": "multistore_parallel_scan_interrupted"}), flush=True)
        return 130

    aggregate = rebuild_aggregate(started_at)
    failed = [site for site, code in exit_codes.items() if code != 0 or aggregate["sites"].get(site, {}).get("status") != "success"]
    print(json.dumps({
        "event": "multistore_parallel_scan_complete",
        "failedSites": failed,
        "output": str(OUTPUT),
        **aggregate["summary"],
    }), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
