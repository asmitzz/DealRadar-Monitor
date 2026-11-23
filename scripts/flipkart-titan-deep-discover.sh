#!/usr/bin/env bash
# Back-compat wrapper — prefer: npm run discover:brand-deep -- Titan
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec bash "$ROOT/scripts/flipkart-brand-deep-discover.sh" Titan
