#!/usr/bin/env bash
# When Flipkart cookie fails on the VM: run this on your Mac.
# Exports cookies from the local Chrome profile → updates VM .env → restarts probe shards.
#
#   ./scripts/sync-flipkart-cookie-to-vm.sh
#   VM_HOST=ubuntu@1.2.3.4 SSH_KEY=~/.ssh/id_ed25519 ./scripts/sync-flipkart-cookie-to-vm.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

VM_HOST="${VM_HOST:-ubuntu@130.210.34.20}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/DealRadar-Monitor}"
COOKIE_TMP="$(mktemp /tmp/flipkart_cookie.XXXXXX)"

cleanup() { rm -f "$COOKIE_TMP"; }
trap cleanup EXIT

echo "→ Exporting Flipkart cookie from local profile..."
./node_modules/.bin/tsx --env-file=.env scripts/export-flipkart-cookie.ts > "$COOKIE_TMP"
COOKIE_LEN="$(wc -c < "$COOKIE_TMP" | tr -d ' ')"
if [[ "$COOKIE_LEN" -lt 50 ]]; then
  echo "Cookie export failed or too short ($COOKIE_LEN bytes)."
  echo "Log into Flipkart in the local Chrome profile, then retry."
  exit 1
fi
echo "  cookie length: $COOKIE_LEN"

echo "→ Uploading cookie + updating FLIPKART_COOKIE on ${VM_HOST}..."
scp -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new \
  "$COOKIE_TMP" "${VM_HOST}:/tmp/flipkart_cookie_raw.txt"

ssh -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new "${VM_HOST}" \
  REMOTE_DIR="$REMOTE_DIR" bash -s <<'REMOTE'
set -euo pipefail
python3 - <<'PY'
from pathlib import Path
import re
import os
cookie = Path("/tmp/flipkart_cookie_raw.txt").read_text().strip()
if len(cookie) < 50:
    raise SystemExit("remote cookie file too short")
escaped = cookie.replace("\\", "\\\\").replace('"', '\\"')
path = Path(os.environ["REMOTE_DIR"]) / ".env"
text = path.read_text()
line = f'FLIPKART_COOKIE="{escaped}"'
text2, n = re.subn(r"^FLIPKART_COOKIE=.*$", line, text, count=1, flags=re.M)
if n != 1:
    text2 = text.rstrip() + "\n" + line + "\n"
path.write_text(text2)
Path("/tmp/flipkart_cookie_raw.txt").unlink(missing_ok=True)
print("remote_cookie_updated", len(cookie))
PY

echo "→ Stopping leftover MSC scan (if any); restarting probe shards..."
cd "$REMOTE_DIR"
ps aux | grep -E '[m]anual-supercoin-scan-loop|[f]lipkart-manual-supercoin-scan' | awk '{print $2}' | xargs -r kill || true
pm2 delete dealradar-scan 2>/dev/null || true
pm2 restart $(pm2 jlist | python3 -c 'import json,sys; print(" ".join(a["name"] for a in json.load(sys.stdin) if str(a.get("name","")).startswith("dealradar-probe")))') --update-env
pm2 list | grep -E 'dealradar-probe|dealradar-scan' || true
REMOTE

echo "✓ Cookie synced + probe shards restarted on ${VM_HOST}"
