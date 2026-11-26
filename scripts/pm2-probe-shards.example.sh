#!/usr/bin/env bash
# Availability-probe shards on the VM (after git pull + db:migrate).
# Stops legacy dealradar-probe, starts dealradar-probe-1 / -2 / -3 / -4.
#
# Shard id is CLI-only (--worker=). Do NOT put AVAILABILITY_PROBE_WORKER in shared .env
# (that would filter a legacy single probe to half the catalogue).
# Each shard defaults to half of AVAILABILITY_PROBE_CONCURRENCY (override with
# AVAILABILITY_PROBE_SHARD_CONCURRENCY if needed).
#
#   bash scripts/pm2-probe-shards.example.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

pm2 delete dealradar-probe 2>/dev/null || true
pm2 delete dealradar-probe-1 2>/dev/null || true
pm2 delete dealradar-probe-2 2>/dev/null || true
pm2 delete dealradar-probe-3 2>/dev/null || true
pm2 delete dealradar-probe-4 2>/dev/null || true

# Drop stale legacy report so UI merge does not show old monolithic rows.
rm -f .dealradar/manual-supercoin-availability-probe.json
rm -f .dealradar/manual-supercoin-availability-probe.pid

pm2 start node_modules/.bin/tsx \
  --name dealradar-probe-1 \
  --cwd "$ROOT" \
  --output /tmp/availability-probe-worker-1.log \
  --error /tmp/availability-probe-worker-1.log \
  -- \
  --env-file=.env scripts/flipkart-manual-supercoin-availability-probe.ts --worker=worker-1

pm2 start node_modules/.bin/tsx \
  --name dealradar-probe-2 \
  --cwd "$ROOT" \
  --output /tmp/availability-probe-worker-2.log \
  --error /tmp/availability-probe-worker-2.log \
  -- \
  --env-file=.env scripts/flipkart-manual-supercoin-availability-probe.ts --worker=worker-2

pm2 start node_modules/.bin/tsx \
  --name dealradar-probe-3 \
  --cwd "$ROOT" \
  --output /tmp/availability-probe-worker-3.log \
  --error /tmp/availability-probe-worker-3.log \
  -- \
  --env-file=.env scripts/flipkart-manual-supercoin-availability-probe.ts --worker=worker-3

pm2 start node_modules/.bin/tsx \
  --name dealradar-probe-4 \
  --cwd "$ROOT" \
  --output /tmp/availability-probe-worker-4.log \
  --error /tmp/availability-probe-worker-4.log \
  -- \
  --env-file=.env scripts/flipkart-manual-supercoin-availability-probe.ts --worker=worker-4

pm2 save
pm2 ls
echo "Logs: /tmp/availability-probe-worker-{1,2,3,4}.log"
echo "Per-shard concurrency defaults to ceil(AVAILABILITY_PROBE_CONCURRENCY/2)."
