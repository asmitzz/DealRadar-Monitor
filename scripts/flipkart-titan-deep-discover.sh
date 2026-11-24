#!/usr/bin/env bash
# Back-compat wrapper — prefer: bash scripts/flipkart-brand-deep-discover.sh Titan
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec bash "$ROOT/scripts/flipkart-brand-deep-discover.sh" Titan
