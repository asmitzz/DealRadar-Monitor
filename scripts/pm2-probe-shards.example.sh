#!/usr/bin/env bash
# Availability-probe shards on the VM (after git pull + db:migrate).
# Hot: dealradar-probe-1..15 (1 SKU each, concurrency 1)
# Rest: dealradar-probe-16..19 (remaining catalogue, concurrency 8 each)
#
# Shard id is CLI-only (--worker=). Do NOT put AVAILABILITY_PROBE_WORKER in shared .env.
#
#   bash scripts/pm2-probe-shards.example.sh
set -euo pipefail
cd "$(dirname "$0")/.."

pm2 delete dealradar-probe 2>/dev/null || true
for i in $(seq 1 19); do
  pm2 delete "dealradar-probe-$i" 2>/dev/null || true
done

rm -f .dealradar/manual-supercoin-availability-probe.json
rm -f .dealradar/manual-supercoin-availability-probe.pid

start_probe() {
  local i="$1" conc="$2"
  AVAILABILITY_PROBE_SHARD_CONCURRENCY="$conc" pm2 start ./node_modules/.bin/tsx \
    --name "dealradar-probe-$i" \
    --cwd "$PWD" \
    --output "/tmp/availability-probe-worker-$i.log" \
    --error "/tmp/availability-probe-worker-$i.log" \
    -- --env-file=.env scripts/flipkart-manual-supercoin-availability-probe.ts --worker="worker-$i"
}

for i in $(seq 1 15); do
  start_probe "$i" 1
done
for i in $(seq 16 19); do
  start_probe "$i" 8
done

pm2 save
echo "Started probe-1..15 (hot c=1) + probe-16..19 (rest c=8)."
echo "Logs: /tmp/availability-probe-worker-{1..19}.log"
