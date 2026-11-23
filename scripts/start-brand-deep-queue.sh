#!/usr/bin/env bash
# Detach Timex→Fossil→Casio queue from Cursor/terminal so it cannot be reaped.
# Usage: bash scripts/start-brand-deep-queue.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
SESSION=dealradar-tfc
OUT=.tmp/flipkart-brand-queue-tfc.out
WRAPPER=.tmp/brand-deep-queue-screen-run.sh

mkdir -p .tmp
chmod +x scripts/brand-deep-queue.sh

# Kill prior queue (screen session + leftover workers)
if screen -list 2>/dev/null | grep -q "[.]${SESSION}[[:space:]]"; then
  screen -S "$SESSION" -X quit 2>/dev/null || true
  sleep 1
fi
pkill -f 'scripts/brand-deep-queue.sh|run-timex-fossil-casio-queue.sh' 2>/dev/null || true
pkill -f 'flipkart-brand-deep-discover.sh|flipkart-supercoin-watches.py --discover-only|flipkart-catalog-supercoin-probe|flipkart-expand-variants' 2>/dev/null || true
sleep 1

# Wrapper file avoids screen/login eating quotes (root cause of weird process trees).
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
cd "$ROOT"
exec /usr/bin/caffeinate -dims "$ROOT/scripts/brand-deep-queue.sh"
EOF
chmod +x "$WRAPPER"

: > "$OUT"
# screen argv is just the wrapper path — no nested quoting.
screen -dmS "$SESSION" "$WRAPPER"
sleep 2

if ! screen -list 2>/dev/null | grep -q "[.]${SESSION}[[:space:]]"; then
  echo "failed to start screen session $SESSION" >&2
  exit 1
fi

echo "{\"event\":\"queue_detached\",\"session\":\"$SESSION\",\"out\":\"$OUT\",\"log\":\".tmp/flipkart-brand-queue-tfc.log\",\"at\":\"$(date -Iseconds)\"}"
screen -list | grep "$SESSION" || true
ps -eo pid,ppid,etime,command | grep -E "brand-deep-queue|caffeinate -dims|$SESSION|supercoin-watches|brand-deep-discover" | grep -v grep | head -15
