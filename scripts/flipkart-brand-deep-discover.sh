#!/usr/bin/env bash
# Deep brand discovery: exhaust Flipkart search pages (~25 soft-cap) × sorts,
# then expand listing variants. Cookie truncate is repaired inside the Python script.
#
#   BRAND=Timex bash scripts/flipkart-brand-deep-discover.sh
#   bash scripts/flipkart-brand-deep-discover.sh Timex
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BRAND="${1:-${BRAND:-}}"
if [[ -z "$BRAND" ]]; then
  echo "Usage: BRAND=Timex $0   OR   $0 Timex" >&2
  exit 2
fi
BRAND_SLUG="$(printf '%s' "$BRAND" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' | sed 's/^-//;s/-$//')"

# Avoid truncated shell FLIPKART_COOKIE=T=… winning over .env
unset FLIPKART_COOKIE FLIPKART_COOKIE_HEADER || true

PIDS_FILE="${FLIPKART_SCRAPLING_PIDS_FILE:-.tmp/flipkart-${BRAND_SLUG}-deep-pids.jsonl}"
VARIANT_FILE="${FLIPKART_BRAND_VARIANT_FILE:-.tmp/flipkart-${BRAND_SLUG}-deep-variant-pids.jsonl}"
SEED_URL="${FLIPKART_BRAND_SEED_URL:-}"

# Default query matrix mirrors Titan deep run, with brand name substituted.
# Extra Timex lines (Unltd) help catch Group/Unltd SKUs that sit beside Timex.
DEFAULT_QUERIES="watches,${BRAND} watch,${BRAND} watch for men,${BRAND} watch for women,${BRAND} unisex watch,${BRAND} couple watches,${BRAND} analog watch for men,${BRAND} analog watch for women,${BRAND} digital watch,${BRAND} smart watch,${BRAND} automatic watch,${BRAND} chronograph watch"
BRAND_LC="$(printf '%s' "$BRAND" | tr '[:upper:]' '[:lower:]')"
if [[ "$BRAND_LC" == "timex" ]]; then
  DEFAULT_QUERIES="${DEFAULT_QUERIES},Unltd Timex watch,Unltd by Timex,Unltd by TIMEX Group,Timex Expedition watch,Timex Waterbury watch,Timex Fairfield watch,Timex Round watch"
elif [[ "$BRAND_LC" == "titan" ]]; then
  DEFAULT_QUERIES="${DEFAULT_QUERIES},Titan Raga watch,Titan Karishma watch,Titan Neo watch,Titan Edge watch,Titan Workwear watch"
elif [[ "$BRAND_LC" == "tommy hilfiger" || "$BRAND_LC" == "tommy" ]]; then
  BRAND="Tommy Hilfiger"
  BRAND_SLUG="tommy-hilfiger"
  DEFAULT_QUERIES="watches,Tommy Hilfiger watch,Tommy Hilfiger watch for men,Tommy Hilfiger watch for women,Tommy Hilfiger unisex watch,Tommy Hilfiger couple watches,Tommy Hilfiger analog watch for men,Tommy Hilfiger analog watch for women,Tommy Hilfiger digital watch,Tommy Hilfiger smart watch,Tommy Hilfiger automatic watch,Tommy Hilfiger chronograph watch,Tommy Hilfiger Lidia watch,TH watch for men,TH watch for women"
  PIDS_FILE="${FLIPKART_SCRAPLING_PIDS_FILE:-.tmp/flipkart-${BRAND_SLUG}-deep-pids.jsonl}"
  VARIANT_FILE="${FLIPKART_BRAND_VARIANT_FILE:-.tmp/flipkart-${BRAND_SLUG}-deep-variant-pids.jsonl}"
elif [[ "$BRAND_LC" == "fossil" ]]; then
  DEFAULT_QUERIES="${DEFAULT_QUERIES},Fossil Laney watch,Fossil Fenmore watch,Fossil Grant watch,Fossil Jacqueline watch,Fossil Neutra watch,Fossil Hybrid watch,Fossil Smartwatch"
elif [[ "$BRAND_LC" == "casio" ]]; then
  DEFAULT_QUERIES="${DEFAULT_QUERIES},Casio G-Shock watch,Casio Edifice watch,Casio Sheen watch,Casio Youth watch,Casio Enticer watch,Casio Vintage watch,Casio digital watch"
fi

QUERIES="${FLIPKART_SCRAPLING_SEARCH_QUERIES:-$DEFAULT_QUERIES}"

export FLIPKART_SCRAPLING_QUERY_LABEL="${FLIPKART_SCRAPLING_QUERY_LABEL:-${BRAND_SLUG}-deep}"
export FLIPKART_SCRAPLING_SEARCH_QUERIES="$QUERIES"
export FLIPKART_SCRAPLING_BRAND_FACET="${FLIPKART_SCRAPLING_BRAND_FACET:-$BRAND}"
export FLIPKART_SCRAPLING_SORTS="${FLIPKART_SCRAPLING_SORTS:-price_asc,price_desc,recency_desc}"
export FLIPKART_SCRAPLING_PAGES="${FLIPKART_SCRAPLING_PAGES:-0}"
# Hard deep ceiling: every search×sort job paginates through page 25.
export FLIPKART_SCRAPLING_MAX_PAGES="${FLIPKART_SCRAPLING_MAX_PAGES:-25}"
export FLIPKART_SCRAPLING_PAGINATE_FULL="${FLIPKART_SCRAPLING_PAGINATE_FULL:-1}"
export FLIPKART_SCRAPLING_DISCOVERY_WORKERS="${FLIPKART_SCRAPLING_DISCOVERY_WORKERS:-24}"
export FLIPKART_SCRAPLING_PIDS_FILE="$PIDS_FILE"
export FLIPKART_SCRAPLING_DISCOVERY_ONLY=true
# Discover-only only needs the pids jsonl (Python also honors this — .env would
# otherwise re-inject DATABASE_URL via load_dotenv(override=True)).
export FLIPKART_SCRAPLING_SKIP_DB="${FLIPKART_SCRAPLING_SKIP_DB:-1}"
if [[ "${FLIPKART_SCRAPLING_KEEP_DB:-}" == "1" ]]; then
  export FLIPKART_SCRAPLING_SKIP_DB=0
  export DATABASE_URL="${DATABASE_URL_LOCAL:-${DATABASE_URL:-}}"
fi

mkdir -p .tmp
echo "{\"event\":\"brand_deep_discover_start\",\"brand\":\"$BRAND\",\"pidsFile\":\"$PIDS_FILE\",\"variantFile\":\"$VARIANT_FILE\",\"queries\":\"$QUERIES\"}"

.venv/bin/python scripts/flipkart-supercoin-watches.py --discover-only

python3 - <<PY
import json
from pathlib import Path
from urllib.parse import urlparse, parse_qs
path = Path("$PIDS_FILE")
seed_url = """$SEED_URL""".strip()
rows = []
seen = set()
if path.exists():
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        key = row.get("productId")
        if key and key not in seen:
            seen.add(key)
            rows.append(row)
if seed_url:
    parsed = urlparse(seed_url)
    pid = (parse_qs(parsed.query).get("pid") or [None])[0]
    lid = (parse_qs(parsed.query).get("lid") or [None])[0]
    if not pid:
        raise SystemExit("seed url missing pid")
    if pid not in seen:
        rows.append({
            "productId": pid,
            "listingId": lid,
            "url": seed_url,
            "queries": ["manual_seed"],
        })
        print(json.dumps({"event": "brand_deep_seed_added", "productId": pid, "listingId": lid}))
    else:
        print(json.dumps({"event": "brand_deep_seed_already_present", "productId": pid}))
path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
print(json.dumps({"event": "brand_deep_pids_ready", "brand": "$BRAND", "count": len(rows), "path": str(path)}))
PY

npx tsx --env-file=.env scripts/flipkart-expand-variants.ts \
  --pids-file "$PIDS_FILE" \
  --out "$VARIANT_FILE" \
  --concurrency "${FLIPKART_EXPAND_CONCURRENCY:-48}"

echo "{\"event\":\"brand_deep_discover_done\",\"brand\":\"$BRAND\",\"pidsFile\":\"$PIDS_FILE\",\"variantFile\":\"$VARIANT_FILE\",\"next\":\"npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --pids-file $VARIANT_FILE\"}"
